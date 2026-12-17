"""Private administrator invitations over the existing account authority."""
from __future__ import annotations

import secrets
from datetime import datetime
from typing import TYPE_CHECKING
from uuid import UUID

from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from .admin_access import is_owner, level_of, require_access
from .legal_documents import (DocumentConfirmation, LegalAcceptanceService,
                              LegalDocumentError, LegalDocumentRegistry,
                              LegalDocumentVersion)
from .models import AdminInvitation, User
from .passwords import PasswordService
from .repositories import (RegistrationSettingsRepository, ReservedUsernameRepository,
                           UserRepository, lock_username_namespace, normalize_email,
                           normalize_username)
from .tokens import ADMIN_INVITATION_LIFETIME, TokenService, utc_now
from .totp import InvalidTotp, finish_invite_totp, start_invite_totp

if TYPE_CHECKING:
    from ..dependencies import AuthenticatedUser


class InvitationError(Exception):
    def __init__(self, code: str, status_code: int = 400) -> None:
        self.code = code
        self.status_code = status_code
        super().__init__(code)


def invitation_status(row: AdminInvitation, now: datetime) -> str:
    if row.used_at is not None:
        return 'accepted'
    if row.revoked_at is not None:
        return 'revoked'
    if row.expires_at <= now:
        return 'expired'
    return 'pending'


class PrivateInvitationService:
    def __init__(self, tokens: TokenService, passwords: PasswordService | None = None,
                 now_provider=utc_now, legal_registry: LegalDocumentRegistry | None = None) -> None:
        self._tokens = tokens
        self._passwords = passwords or PasswordService()
        self._now = now_provider
        self._legal = LegalAcceptanceService(legal_registry) if legal_registry else LegalAcceptanceService()

    @staticmethod
    def _available(session: Session, username: str, user_id: UUID | None, *, lock: bool = False) -> str:
        name = normalize_username(username)
        if not name or len(name) > 128 or not username.isprintable():
            raise InvitationError('username_invalid', 422)
        if lock:
            lock_username_namespace(session, name)
        if ReservedUsernameRepository().is_reserved(session, name):
            raise InvitationError('username_reserved', 409)
        other = session.scalar(select(User.id).where(
            User.id != user_id,
            (User.username_normalized == name) | (User.email_normalized == name),
        ).limit(1))
        if other is not None:
            raise InvitationError('username_unavailable', 409)
        return name

    def issue(self, session: Session, *, admin: AuthenticatedUser, username: str | None,
              email: str, admin_level: int | None = None) -> tuple[AdminInvitation, str]:
        now = self._now()
        token_id, raw, token_hash = self._tokens.issue_admin_invitation_token()
        # A pending record reserves the email but its opaque handle is never
        # exposed as a login. Existing, named invitations keep their names.
        handle = username or f'invite-{secrets.token_hex(24)}'
        unusable_hash = self._passwords.hash(secrets.token_urlsafe(48))
        session.commit()
        try:
            with session.begin():
                actor = require_access(session, admin, owner_only=admin_level is not None, lock=True)
                settings = RegistrationSettingsRepository().get(session, lock=True)
                if settings is None:
                    raise InvitationError('registration_unavailable', 503)
                # Registration, issuing and activation hold the same policy lock.
                # Do not lock an unrelated account just because its email was supplied.
                normalized_email = normalize_email(email)
                user = session.scalar(select(User).where(User.email_normalized == normalized_email))
                if user is None and session.scalar(select(User.id).where(
                        User.username_normalized == normalized_email)) is not None:
                    raise InvitationError('account_conflict', 409)
                if user is not None:
                    if (user.role != 'user' or user.status != 'pending'
                            or user.registration_mode_at_signup is not None
                            or (username and user.username_normalized != normalize_username(username))
                            or not session.scalar(select(AdminInvitation.id).where(
                                AdminInvitation.user_id == user.id).limit(1))):
                        raise InvitationError('account_conflict', 409)
                    active = session.scalar(select(AdminInvitation.id).where(
                        AdminInvitation.user_id == user.id, AdminInvitation.used_at.is_(None),
                        AdminInvitation.revoked_at.is_(None), AdminInvitation.expires_at > now).limit(1))
                    if active is not None:
                        raise InvitationError('invitation_pending', 409)
                if username:
                    self._available(session, username, user.id if user else None, lock=True)
                if user is None:
                    user = UserRepository().create(session, username=handle, email=email,
                        password_hash=unusable_hash, role='user', status='pending')
                    session.flush()
                row = AdminInvitation(id=token_id, user_id=user.id, created_by_id=actor.id,
                    token_hash=token_hash, created_at=now, choose_username=username is None,
                    admin_level=admin_level, expires_at=now + ADMIN_INVITATION_LIFETIME)
                session.add(row)
            return row, raw
        except IntegrityError:
            raise InvitationError('account_conflict', 409) from None

    @staticmethod
    def visible(actor: User):
        query = select(AdminInvitation, User).join(User, User.id == AdminInvitation.user_id)
        if not is_owner(actor.id):
            query = query.where(AdminInvitation.admin_level.is_(None), User.role != 'admin')
            if level_of(actor) == 1:
                query = query.where(AdminInvitation.created_by_id == actor.id)
        return query

    def revoke(self, session: Session, invitation_id: UUID,
               *, admin: AuthenticatedUser | None = None) -> AdminInvitation:
        # A failed email delivery revokes the just-created token unconditionally.
        session.commit()
        with session.begin():
            query = select(AdminInvitation)
            if admin is not None:
                actor = require_access(session, admin, lock=True)
                query = self.visible(actor)
            row = session.scalar(query.where(AdminInvitation.id == invitation_id)
                                 .with_for_update(of=AdminInvitation))
            if row is None:
                raise InvitationError('invitation_not_found', 404)
            if row.used_at is not None:
                raise InvitationError('invitation_already_used', 409)
            if row.revoked_at is None:
                row.revoked_at = self._now()
            return row

    def inspect(self, session: Session, *, raw_token: str, lock: bool = False) -> AdminInvitation:
        parsed = self._tokens.parse_opaque_token(raw_token, 'iv1')
        if parsed is None:
            raise InvitationError('invalid_or_expired_invitation')
        token_id, secret = parsed
        row = session.get(AdminInvitation, token_id, with_for_update=lock, populate_existing=lock)
        if (row is None or invitation_status(row, self._now()) != 'pending'
                or not self._tokens.verify_refresh_secret(secret, row.token_hash)
                or (row.admin_level is not None and not is_owner(row.created_by_id))):
            raise InvitationError('invalid_or_expired_invitation')
        return row

    @staticmethod
    def _pending_user(session: Session, row: AdminInvitation) -> User:
        user = session.get(User, row.user_id, with_for_update=True, populate_existing=True)
        if (user is None or user.role != 'user' or user.status != 'pending'
                or user.registration_mode_at_signup is not None or is_owner(user.id)):
            raise InvitationError('invalid_or_expired_invitation')
        return user

    def details(self, session: Session, raw_token: str) -> dict:
        row = self.inspect(session, raw_token=raw_token, lock=True)
        user = self._pending_user(session, row)
        totp = None
        if row.admin_level is not None:
            try:
                totp = start_invite_totp(session, user, self._tokens, row.id)
            except InvalidTotp as error:
                raise InvitationError(error.code, 429) from None
        result = dict(username=None if row.choose_username else user.username,
                      email=user.email, admin_level=row.admin_level, totp=totp)
        session.commit()
        return result

    def available(self, session: Session, raw_token: str, username: str) -> bool:
        row = self.inspect(session, raw_token=raw_token)
        if not row.choose_username:
            raise InvitationError('username_assigned', 409)
        try:
            self._available(session, username, row.user_id)
        except InvitationError:
            return False
        return True

    def documents(self, language: str) -> tuple[LegalDocumentVersion, ...]:
        documents = self._legal.registry.current(language)
        if not any(item.mandatory for item in documents):
            raise LegalDocumentError('legal_documents_unavailable', 503)
        return documents

    def accept(self, session: Session, *, raw_token: str, password: str,
               language: str, documents: list[DocumentConfirmation], username: str | None = None,
               challenge: str | None = None, code: str | None = None) -> User:
        self.inspect(session, raw_token=raw_token)
        self._legal.registry.verify(documents, language)
        password_hash = self._passwords.hash(password)
        session.commit()
        try:
            with session.begin():
                settings = RegistrationSettingsRepository().get(session, lock=True)
                if settings is None:
                    raise InvitationError('registration_unavailable', 503)
                row = self.inspect(session, raw_token=raw_token, lock=True)
                user = self._pending_user(session, row)
                if row.choose_username:
                    if username is None:
                        raise InvitationError('username_required', 422)
                    normalized = self._available(session, username, user.id, lock=True)
                elif username is not None and username != user.username:
                    raise InvitationError('username_assigned', 409)
                active_count = session.scalar(select(func.count()).select_from(User).where(
                    User.status == 'active')) or 0
                if settings.max_users is not None and active_count >= settings.max_users:
                    raise InvitationError('capacity_reached', 409)
                if row.admin_level is not None:
                    # Only failure accounting may commit before activation.
                    try:
                        finish_invite_totp(session, user, self._tokens, row.id, challenge, code)
                    except InvalidTotp as error:
                        raise InvitationError(error.code, 429 if error.code == 'totp_limited' else 422) from None
                    user.role, user.admin_level = 'admin', row.admin_level
                if row.choose_username and username is not None:
                    user.username, user.username_normalized = username.strip(), normalized
                self._legal.record(session, user_id=user.id, confirmations=documents,
                                   preferred_language=language, method='invitation')
                user.password_hash = password_hash
                user.email_verified = True
                user.status = 'active'
                row.used_at = self._now()
                return user
        except IntegrityError:
            raise InvitationError('account_conflict', 409) from None
