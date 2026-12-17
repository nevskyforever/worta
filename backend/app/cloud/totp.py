"""Administrator MFA. Lock the user first, then their single live challenge."""
from __future__ import annotations

import base64
import hashlib
import hmac
import re
import secrets
from datetime import datetime, timedelta
from urllib.parse import quote
from uuid import UUID

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from sqlalchemy import select
from sqlalchemy.orm import Session

from .models import AdminTotp, User
from .tokens import TokenService, utc_now


_CHALLENGE_TTL = timedelta(minutes=5)
_LOCKOUT = timedelta(minutes=10)
_MAX_FAILURES = 5


class InvalidTotp(ValueError):
    def __init__(self, code: str = 'totp_expired'):
        self.code = code
        super().__init__(code)


class TotpRequired(Exception):
    def __init__(self, challenge: dict[str, str]):
        super().__init__('totp_required')
        self.challenge = challenge


def _digest(challenge: str) -> str:
    return hashlib.sha256(challenge.encode()).hexdigest()


def _totp(seed: bytes, step: int) -> str:
    # RFC 6238, Google Authenticator defaults: SHA-1, six digits, 30 seconds.
    digest = hmac.digest(seed, step.to_bytes(8, 'big'), 'sha1')
    offset = digest[-1] & 15
    value = int.from_bytes(digest[offset:offset + 4], 'big') & 0x7fff_ffff
    return f'{value % 1_000_000:06d}'


def _clear(row: AdminTotp) -> None:
    row.challenge_hash = row.purpose = row.expires_at = None


def invalidate_challenge(session: Session, user_id: UUID) -> None:
    row = session.get(AdminTotp, user_id, with_for_update=True)
    if row is not None:
        _clear(row)


def _require_unlocked(row: AdminTotp, now: datetime) -> None:
    if row.retry_at is not None:
        if now < row.retry_at:
            raise InvalidTotp('totp_limited')
        row.retry_at = None
        row.failures = 0


def _start(session: Session, user: User, tokens: TokenService, purpose: str) -> dict[str, str]:
    now = utc_now()
    row = session.get(AdminTotp, user.id, with_for_update=True)
    if row is None:
        row = AdminTotp(user_id=user.id)
        session.add(row)
    _require_unlocked(row, now)
    raw = secrets.token_urlsafe(32)
    result = {'challenge': raw}
    if row.confirmed_at is None:
        # Never disclose a previously issued seed during (re-)enrollment.
        seed, nonce = secrets.token_bytes(20), secrets.token_bytes(12)
        cipher = AESGCM(tokens.totp_encryption_key())
        row.encrypted_seed = nonce + cipher.encrypt(nonce, seed, user.id.bytes)
        secret = base64.b32encode(seed).decode('ascii')
        label = quote(user.email.replace(':', '-'), safe='')
        result['uri'] = f'otpauth://totp/worta:{label}?secret={secret}&issuer=worta'
    row.challenge_hash = _digest(raw)
    row.purpose = purpose
    row.expires_at = now + _CHALLENGE_TTL
    return result


def _verify(session: Session, row: AdminTotp, tokens: TokenService, challenge: str,
            code: str, purpose: str) -> None:
    now = utc_now()
    _require_unlocked(row, now)
    if (row.purpose != purpose or not row.challenge_hash or not row.expires_at
            or now >= row.expires_at or not hmac.compare_digest(row.challenge_hash, _digest(challenge))):
        raise InvalidTotp()
    blob = row.encrypted_seed
    try:
        seed = AESGCM(tokens.totp_encryption_key()).decrypt(blob[:12], blob[12:], row.user_id.bytes)
    except (InvalidTag, ValueError):
        # A damaged or unreadable credential must never trigger automatic re-enrollment.
        raise InvalidTotp('totp_unavailable') from None
    step = int(now.timestamp()) // 30
    matched = None
    if re.fullmatch('[0-9]{6}', code):
        for candidate in (step - 1, step, step + 1):
            if hmac.compare_digest(_totp(seed, candidate), code):
                matched = candidate
    if matched is None or (row.last_step is not None and matched <= row.last_step):
        # The caller has locked and checked the user but made no business changes.
        # Save failures even if the request handler subsequently rolls back.
        row.failures += 1
        throttled = row.failures >= _MAX_FAILURES
        if throttled:
            row.retry_at = now + _LOCKOUT
            _clear(row)
        session.commit()
        raise InvalidTotp('totp_limited' if throttled else 'totp_invalid')
    row.last_step = matched
    row.confirmed_at = row.confirmed_at or now
    row.failures = 0
    _clear(row)


def start_login_totp(session: Session, user: User, tokens: TokenService, *,
                     admin_mode: bool, browser: bool) -> None:
    purpose = 'browser' if browser else 'admin' if admin_mode else 'workspace'
    challenge = _start(session, user, tokens, purpose)
    session.commit()
    raise TotpRequired(challenge)


def verify_login_totp(session: Session, tokens: TokenService, challenge: str,
                      code: str, *, browser: bool) -> tuple[User, bool]:
    user = session.scalar(select(User).join(AdminTotp).where(
        AdminTotp.challenge_hash == _digest(challenge)).with_for_update(of=User))
    if user is None or user.status != 'active' or user.role != 'admin':
        raise InvalidTotp()
    row = session.get(AdminTotp, user.id, with_for_update=True)
    if row is None or row.purpose not in (('browser',) if browser else ('admin', 'workspace')):
        raise InvalidTotp()
    purpose = row.purpose
    _verify(session, row, tokens, challenge, code, purpose)
    return user, purpose == 'admin'


def start_invite_totp(session: Session, user: User, tokens: TokenService, invitation_id: UUID) -> dict[str, str]:
    if user.status != 'pending':
        raise InvalidTotp()
    return _start(session, user, tokens, f'invite:{invitation_id}')


def finish_invite_totp(session: Session, user: User, tokens: TokenService, invitation_id: UUID,
                       challenge: str | None, code: str | None) -> None:
    row = session.get(AdminTotp, user.id, with_for_update=True)
    if row is None or user.status != 'pending' or not challenge or not code:
        raise InvalidTotp()
    _verify(session, row, tokens, challenge, code, f'invite:{invitation_id}')
