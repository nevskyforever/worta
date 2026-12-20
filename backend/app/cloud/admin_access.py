"""Deployment-pinned owner and transaction-scoped grant checks for the admin API."""
from __future__ import annotations

import os
from datetime import datetime, timedelta
from typing import TYPE_CHECKING
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import select, update
from sqlalchemy.orm import Session

from .models import AdminInvitation, AuthSession, PasswordResetToken, User
from .repositories import AuthRepository
from .tokens import utc_now
from .totp import invalidate_challenge

if TYPE_CHECKING:
    from ..dependencies import AuthenticatedUser


ADMIN_IDLE_TIMEOUT = timedelta(hours=1)


def session_is_active(user: User, auth_session: AuthSession, now: datetime) -> bool:
    """Apply the same session checks to bearer access, refresh and locked admin operations."""
    return (auth_session.user_id == user.id and user.status == 'active'
            and auth_session.revoked_at is None and auth_session.expires_at > now
            and (not auth_session.admin_mode or (
                user.role == 'admin' and auth_session.totp_verified
                and auth_session.last_used_at > now - ADMIN_IDLE_TIMEOUT
            )))


def is_owner(user_id: UUID | None) -> bool:
    """Never infer ownership from a login, email, creation order, level or request."""
    try:
        return UUID(os.environ.get('WORTA_OWNER_USER_ID', '')) == user_id
    except ValueError:
        return False


def level_of(user: User) -> int:
    if user.role != 'admin':
        return 0
    return 3 if is_owner(user.id) else user.admin_level or 1


def require_access(session: Session, admin: AuthenticatedUser, level: int = 1, *,
                   owner_only: bool = False, lock: bool = False) -> User:
    """Revalidate grants and session inside the transaction performing the action."""
    query = select(User).where(User.id == admin.user.id, User.role == 'admin',
        User.status == 'active').execution_options(populate_existing=True)
    # Use the same lock order as promotion, password reset and revocation.
    # A joined FOR UPDATE is free to lock the session before the account.
    if lock:
        query = query.with_for_update()
    user = session.scalar(query)
    if user is None or level_of(user) < level or (owner_only and not is_owner(user.id)):
        raise HTTPException(403, detail={'code': 'insufficient_admin_permissions'})
    verified = select(AuthSession).where(AuthSession.id == admin.session.id).execution_options(populate_existing=True)
    current = session.scalar(verified.with_for_update() if lock else verified)
    # Check the cutoff after any lock wait, before an activity request can renew it.
    if current is None or not current.admin_mode or not session_is_active(user, current, utc_now()):
        raise HTTPException(403, detail={'code': 'insufficient_admin_permissions'})
    return user


def locked_target(session: Session, actor: User, user_id: UUID, *, limit_only: bool = False) -> User:
    # Never lock another administrator on a delegated request. In particular,
    # a deputy cannot deadlock the owner who is revoking the deputy's access.
    owner = is_owner(actor.id)
    if is_owner(user_id) and (not owner or not limit_only):
        raise HTTPException(403, detail={'code': 'admin_account_protected'})
    query = select(User).where(User.id == user_id)
    if not owner:
        query = query.where(User.role != 'admin')
    target = session.scalar(query.with_for_update().execution_options(populate_existing=True))
    if target is None:
        if not owner and session.scalar(select(User.id).where(User.id == user_id)) is not None:
            raise HTTPException(403, detail={'code': 'admin_account_protected'})
        raise HTTPException(404, detail={'code': 'user_not_found'})
    if target.status == 'pending' and target.registration_mode_at_signup is None:
        if session.scalar(select(AdminInvitation.id).where(
                AdminInvitation.user_id == target.id).limit(1)) is not None:
            raise HTTPException(409, detail={'code': 'invitation_pending'})
    return target


def invalidate_access(session: Session, target: User, *, revoke_invites: bool = False) -> tuple[int, int]:
    now = utc_now()
    invalidate_challenge(session, target.id)
    session.execute(update(PasswordResetToken).where(
        PasswordResetToken.user_id == target.id, PasswordResetToken.used_at.is_(None),
        PasswordResetToken.revoked_at.is_(None),
    ).values(revoked_at=now))
    if revoke_invites:
        session.execute(update(AdminInvitation).where(
            AdminInvitation.created_by_id == target.id, AdminInvitation.revoked_at.is_(None),
            AdminInvitation.used_at.is_(None), AdminInvitation.expires_at > now,
        ).values(revoked_at=now))
    return AuthRepository().revoke_user_sessions(session, target.id, now)


def assign_role(session: Session, admin: AuthenticatedUser, user_id: UUID, level: int | None) -> User:
    session.commit()
    with session.begin():
        actor = require_access(session, admin, owner_only=True, lock=True)
        target = locked_target(session, actor, user_id)
        if level is not None and (target.status != 'active' or not target.email_verified):
            raise HTTPException(409, detail={'code': 'invalid_user_status'})
        if level is None and target.role != 'admin':
            raise HTTPException(409, detail={'code': 'invalid_user_status'})
        if level_of(target) != (level or 0):
            invalidate_access(session, target, revoke_invites=level is None)
            target.role = 'user' if level is None else 'admin'
            target.admin_level = level
        return target


def delete_account(session: Session, admin: AuthenticatedUser, user_id: UUID, confirmation: str) -> None:
    session.commit()
    with session.begin():
        actor = require_access(session, admin, level=3, lock=True)
        target = locked_target(session, actor, user_id)
        if target.username != confirmation:
            raise HTTPException(409, detail={'code': 'deletion_confirmation_mismatch'})
        # User-owned data is covered by the existing user FK cascades. Invitations
        # sent to other accounts retain their history without a live issuer.
        invalidate_access(session, target, revoke_invites=True)
        session.delete(target)
