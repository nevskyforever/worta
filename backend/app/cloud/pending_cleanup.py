"""Bounded maintenance of never-activated accounts. No HTTP entry point."""
from __future__ import annotations

import os
from datetime import datetime, timedelta, timezone
from uuid import UUID

from sqlalchemy import and_, column, delete, func, or_, select, table, text
from sqlalchemy.engine import Connection, Engine

from .models import (AdminInvitation, AdminTotp, AuthSession, CloudProject,
                     EmailVerificationToken, EncryptedBlob, PasswordResetToken,
                     RegistrationSettings, SyncDevice, SyncEvent, SyncUserState,
                     User, UserActivity, UserCrypto, UserDocumentAcceptance,
                     UserLimitOverrides)


RETENTION = timedelta(days=21)
MAX_BATCH = 500
# Any reference except unused signup links protects the account. In particular,
# sync_events owns encrypted objects, read receipts and work positions.
_PROTECTED = (
    AdminTotp.user_id, AuthSession.user_id, CloudProject.user_id, EncryptedBlob.user_id,
    PasswordResetToken.user_id, SyncDevice.user_id, SyncEvent.user_id, SyncUserState.user_id,
    UserActivity.user_id, UserCrypto.user_id, UserDocumentAcceptance.user_id,
    UserLimitOverrides.user_id, AdminInvitation.created_by_id,
    table('web_preferences', column('user_id')).c.user_id,
)


def _check_dependencies(connection: Connection) -> None:
    # Refuse unknown cascades, including tables added by a newer deployment.
    expected = {(field.table.name, field.name, 'users') for field in _PROTECTED}
    expected.update({('admin_invitations', 'user_id', 'users'),
                     ('email_verification_tokens', 'user_id', 'users')})
    actual = connection.execute(text("""
        SELECT fk.conrelid::regclass::text, col.attname, fk.confrelid::regclass::text
        FROM pg_catalog.pg_constraint AS fk
        JOIN pg_catalog.pg_attribute AS col
          ON col.attrelid = fk.conrelid AND col.attnum = ANY(fk.conkey)
        WHERE fk.contype = 'f' AND fk.confrelid IN
            ('users'::regclass, 'admin_invitations'::regclass, 'email_verification_tokens'::regclass)
    """))
    if set(actual) != expected:
        raise RuntimeError('Unexpected account dependencies.')


def _eligible(cutoff: datetime):
    invites = select(AdminInvitation.id).where(AdminInvitation.user_id == User.id)
    emails = select(EmailVerificationToken.id).where(EmailVerificationToken.user_id == User.id)

    def protected_link(link):
        # PostgreSQL LEAST ignores NULL. Revocation can shorten validity, never extend it.
        ended = func.least(link.revoked_at, link.expires_at)
        return or_(link.used_at.is_not(None), link.created_at > cutoff,
                   ended < link.created_at, ended > cutoff)

    criteria = [
        User.role == 'user', User.admin_level.is_(None), User.status == 'pending',
        User.email_verified.is_(False), User.created_at <= cutoff,
        User.updated_at == User.created_at,
        or_(and_(User.registration_mode_at_signup.is_(None), invites.exists(), ~emails.exists()),
            and_(User.registration_mode_at_signup == 'open', emails.exists(), ~invites.exists())),
        ~invites.where(or_(AdminInvitation.admin_level.is_not(None),
                          protected_link(AdminInvitation))).exists(),
        ~emails.where(or_(EmailVerificationToken.email_normalized != User.email_normalized,
                         protected_link(EmailVerificationToken))).exists(),
        *(~select(field).where(field == User.id).exists() for field in _PROTECTED),
    ]
    owner = os.environ.get('WORTA_OWNER_USER_ID')
    if owner:
        criteria.append(User.id != UUID(owner))
    return and_(*criteria)


def cleanup_pending(engine: Engine, *, apply: bool = False, limit: int = 100) -> int:
    """Return preview size or number actually removed in one committed batch."""
    if not 1 <= limit <= MAX_BATCH:
        raise ValueError('Invalid batch size.')
    with engine.connect().execution_options(isolation_level='READ COMMITTED') as db, db.begin():
        if not apply:
            db.execute(text('SET TRANSACTION READ ONLY'))
        # Fail on partial visibility rather than mistaking hidden records for missing ones.
        db.execute(text('SET LOCAL row_security = off'))
        db.execute(text("SET LOCAL lock_timeout = '2s'"))
        db.execute(text("SET LOCAL statement_timeout = '30s'"))
        _check_dependencies(db)
        now = db.scalar(select(func.now())).astimezone(timezone.utc)
        eligible = _eligible(now - RETENTION)
        candidates = db.scalars(select(User.id).where(eligible)
                                .order_by(User.created_at, User.id).limit(limit)).all()
        if not apply or not candidates:
            return len(candidates)

        # Issue/reissue and activation also take this singleton lock. Avoid
        # waiting for requests which already hold the account or token lock.
        db.execute(select(RegistrationSettings.id).where(RegistrationSettings.id == 1)
                   .with_for_update(nowait=True)).scalar_one()
        locked = db.scalars(select(User.id).where(User.id.in_(candidates))
                            .order_by(User.id).with_for_update(skip_locked=True)).all()
        if not locked:
            return 0
        for link in (AdminInvitation, EmailVerificationToken):
            db.execute(select(link.id).where(link.user_id.in_(locked))
                       .with_for_update(nowait=True)).close()
        # A new READ COMMITTED snapshot includes any reissue or FK insert that
        # committed before we obtained the account locks. No linked data is edited.
        return db.execute(delete(User).where(User.id.in_(locked), eligible)).rowcount
