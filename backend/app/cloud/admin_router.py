from __future__ import annotations

from typing import Literal
from urllib.parse import quote
from uuid import UUID

from sqlalchemy import func, select
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from sqlalchemy.orm import Session

from ..dependencies import AuthenticatedUser, get_cloud_session, get_current_admin, get_email_sender
from .admin_access import assign_role, delete_account, is_owner, level_of, require_access
from .contact_mail import router as contact_mail_router
from .email import EmailDeliveryError, EmailSender, NullEmailSender, OutgoingEmail
from .invitations import InvitationError, PrivateInvitationService, invitation_status
from .models import AdminInvitation, AdminTotp, GlobalLimits, RegistrationSettings, User, UserLimitOverrides
from .repositories import ReservedUsernameRepository, UserRepository
from .schemas import (AdminAccessResponse, AdminDeleteRequest, AdminInvitationCreateRequest,
                      AdminInvitationResponse, AdminRolePatch,
                      AdminLimitsPatch, AdminLimitsResponse, AdminRegistrationPatch,
                      AdminRegistrationResponse, AdminUserLimitPatch, AdminUserLimitResponse,
                      AdminStorageQuota, AdminUserStorageQuota, AdminUserStorageResponse,
                      AdminUserResponse, AdminUsersResponse, ReservedUsernameRequest,
                      ReservedUsernameResponse)
from .services import AdminOperationError, AdminService, _UNSET
from .storage import account_storage
from .tokens import TokenService, utc_now

router = APIRouter(prefix='/api/v1/admin', tags=['cloud administration'])


def _error(error: AdminOperationError) -> HTTPException:
    return HTTPException(error.status_code, detail={'code': error.code, 'message': error.message})


@router.post('/activity', status_code=204)
def activity(admin: AuthenticatedUser = Depends(get_current_admin),
             session: Session = Depends(get_cloud_session)) -> None:
    """Only explicit panel interaction can extend the idle deadline."""
    require_access(session, admin, lock=True)
    admin.session.last_used_at = utc_now()
    session.commit()


@router.get('/access', response_model=AdminAccessResponse)
def access(admin: AuthenticatedUser = Depends(get_current_admin),
           session: Session = Depends(get_cloud_session)) -> AdminAccessResponse:
    actor = require_access(session, admin)
    pending = PrivateInvitationService.visible(actor).where(
        AdminInvitation.used_at.is_(None), AdminInvitation.revoked_at.is_(None),
        AdminInvitation.expires_at > utc_now())
    count = session.scalar(select(func.count()).select_from(pending.subquery()))
    return AdminAccessResponse(user_id=actor.id, admin_level=level_of(actor),
                               is_owner=is_owner(actor.id), pending_invitations=count or 0)


def _user_responses(session: Session, users: list[User]) -> list[AdminUserResponse]:
    if not users:
        return []
    ids = [user.id for user in users]
    limits = session.get(GlobalLimits, 1)
    if limits is None:
        raise HTTPException(503, detail={'code': 'limits_unavailable'})
    overrides = dict(session.execute(select(UserLimitOverrides.user_id,
        UserLimitOverrides.max_cloud_projects_override).where(UserLimitOverrides.user_id.in_(ids))).all())
    storage = account_storage(session, ids)
    enrolled = set(session.scalars(select(AdminTotp.user_id).where(
        AdminTotp.user_id.in_(ids), AdminTotp.confirmed_at.is_not(None))))
    invitations = dict(session.execute(select(AdminInvitation.user_id, AdminInvitation.choose_username)
        .where(AdminInvitation.user_id.in_(ids), AdminInvitation.used_at.is_(None))
        .order_by(AdminInvitation.created_at)).all())
    result = []
    for user in users:
        pending = user.status == 'pending' and user.id in invitations
        override = overrides.get(user.id)
        result.append(AdminUserResponse(id=user.id,
            username='' if pending and invitations[user.id] else user.username, email=user.email,
            email_verified=user.email_verified, role=user.role, status=user.status,
            registration_mode_at_signup=user.registration_mode_at_signup, created_at=user.created_at,
            max_cloud_projects_override=override, invitation_pending=pending,
            effective_max_cloud_projects=limits.max_cloud_projects if override is None else override,
            admin_level=level_of(user) or None, is_owner=is_owner(user.id),
            totp_enabled=user.id in enrolled, storage=storage[user.id]))
    return result


def _invitation_response(row: AdminInvitation, user: User) -> AdminInvitationResponse:
    return AdminInvitationResponse(id=row.id, email=user.email, admin_level=row.admin_level,
        username=None if row.choose_username and row.used_at is None else user.username,
        status=invitation_status(row, utc_now()), created_at=row.created_at,
        expires_at=row.expires_at)


@router.post('/invitations', response_model=AdminInvitationResponse, status_code=201)
def create_invitation(payload: AdminInvitationCreateRequest,
        request: Request, admin: AuthenticatedUser = Depends(get_current_admin),
        session: Session = Depends(get_cloud_session),
        sender: EmailSender = Depends(get_email_sender)) -> AdminInvitationResponse:
    require_access(session, admin, owner_only=payload.admin_level is not None)
    base = request.app.state.runtime_config.public_web_url
    if base is None or isinstance(sender, NullEmailSender):
        raise HTTPException(503, detail={'code': 'invitation_delivery_unavailable'})
    service = PrivateInvitationService(TokenService(request.app.state.runtime_config.require_auth_secret()))
    try:
        row, raw = service.issue(session, admin=admin, admin_level=payload.admin_level,
            username=payload.username, email=payload.email)
    except InvitationError as error:
        raise HTTPException(error.status_code, detail={'code': error.code}) from None
    link = f"{base.rstrip('/')}/invite#token={quote(raw, safe='')}"
    try:
        instruction = ('Вас пригласили в worta.\nВыберите логин и создайте пароль'
                       if payload.username is None else
                       'Вас пригласили в worta.\nСоздайте свой пароль')
        second_factor = ('Для входа в панель управления понадобится приложение для двухфакторной аутентификации.\n'
                         if payload.admin_level is not None else '')
        sender.send(OutgoingEmail(payload.email, 'Приглашение в worta',
            f'{instruction} по ссылке из этого письма.\n{second_factor}{link}\n'
            'Ссылка действует 72 часа и используется один раз.\n'
            f'Условия и обработка данных — {base.rstrip("/")}/legal/index.html\n'
            'Если вы не запрашивали приглашение, не открывайте ссылку активации.'))
    except EmailDeliveryError:
        service.revoke(session, row.id)
        raise HTTPException(503, detail={'code': 'invitation_delivery_unavailable'}) from None
    user = session.get(User, row.user_id)
    return _invitation_response(row, user)


@router.get('/invitations', response_model=list[AdminInvitationResponse])
def list_invitations(limit: int = Query(100, ge=1, le=100), offset: int = Query(0, ge=0, le=2_147_483_647),
        _admin: AuthenticatedUser = Depends(get_current_admin),
        session: Session = Depends(get_cloud_session)) -> list[AdminInvitationResponse]:
    actor = require_access(session, _admin)
    invitations = PrivateInvitationService.visible(actor).order_by(
        AdminInvitation.created_at.desc(), AdminInvitation.id.desc()).limit(limit).offset(offset)
    return [_invitation_response(row, user) for row, user in session.execute(invitations)]


@router.post('/invitations/{invitation_id}/revoke', response_model=AdminInvitationResponse)
def revoke_invitation(invitation_id: UUID, request: Request,
        _admin: AuthenticatedUser = Depends(get_current_admin),
        session: Session = Depends(get_cloud_session)) -> AdminInvitationResponse:
    service = PrivateInvitationService(TokenService(request.app.state.runtime_config.require_auth_secret()))
    try:
        row = service.revoke(session, invitation_id, admin=_admin)
    except InvitationError as error:
        raise HTTPException(error.status_code, detail={'code': error.code}) from None
    return _invitation_response(row, session.get(User, row.user_id))


@router.get('/users', response_model=AdminUsersResponse)
def users(limit: int = Query(50, ge=1, le=100), offset: int = Query(0, ge=0, le=2_147_483_647),
          status_filter: Literal['active', 'pending', 'blocked', 'rejected'] | None = Query(None, alias='status'),
          role: Literal['user', 'admin'] | None = None, storage_warning: bool = False,
          search: str | None = Query(None, max_length=320, pattern=r'^[^\x00]*$'), order: Literal['asc', 'desc'] = 'asc',
          _admin: AuthenticatedUser = Depends(get_current_admin), session: Session = Depends(get_cloud_session)) -> AdminUsersResponse:
    require_access(session, _admin, level=2)
    rows, total = UserRepository().list_admin(session, limit=limit, offset=offset,
        status=status_filter, role=role, search=search, descending=order == 'desc',
        storage_warning=storage_warning)
    counts = dict.fromkeys(('active', 'pending', 'blocked', 'rejected'), 0)
    counts.update(session.execute(select(User.status, func.count()).group_by(User.status)).all())
    return AdminUsersResponse(users=_user_responses(session, rows), counts=counts, total=total,
                              limit=limit, offset=offset)


@router.patch('/users/{user_id}/role', response_model=AdminUserResponse)
def change_role(user_id: UUID, payload: AdminRolePatch, admin: AuthenticatedUser = Depends(get_current_admin),
                session: Session = Depends(get_cloud_session)) -> AdminUserResponse:
    return _user_responses(session, [assign_role(session, admin, user_id, payload.admin_level)])[0]


@router.delete('/users/{user_id}')
def remove_account(user_id: UUID, payload: AdminDeleteRequest,
                   admin: AuthenticatedUser = Depends(get_current_admin),
                   session: Session = Depends(get_cloud_session)) -> dict[str, str]:
    delete_account(session, admin, user_id, payload.confirm_username)
    return {'code': 'user_deleted'}


def _lifecycle(method: str):
    def endpoint(user_id: UUID, _admin: AuthenticatedUser = Depends(get_current_admin), session: Session = Depends(get_cloud_session)) -> AdminUserResponse:
        try:
            return _user_responses(session, [getattr(AdminService(admin=_admin), method)(session, user_id)])[0]
        except AdminOperationError as error:
            raise _error(error) from None
    return endpoint


router.post('/users/{user_id}/approve', response_model=AdminUserResponse)(_lifecycle('approve'))
router.post('/users/{user_id}/reject', response_model=AdminUserResponse)(_lifecycle('reject'))
router.post('/users/{user_id}/block', response_model=AdminUserResponse)(_lifecycle('block'))
router.post('/users/{user_id}/unblock', response_model=AdminUserResponse)(_lifecycle('unblock'))


@router.post('/users/{user_id}/sessions/revoke')
def revoke_sessions(user_id: UUID, _admin: AuthenticatedUser = Depends(get_current_admin), session: Session = Depends(get_cloud_session)) -> dict[str, int | str]:
    try:
        sessions, tokens = AdminService(admin=_admin).revoke_sessions(session, user_id)
    except AdminOperationError as error:
        raise _error(error) from None
    return {'code': 'sessions_revoked', 'sessions': sessions, 'refresh_tokens': tokens}


@router.get('/registration', response_model=AdminRegistrationResponse)
def registration(_admin: AuthenticatedUser = Depends(get_current_admin), session: Session = Depends(get_cloud_session)) -> AdminRegistrationResponse:
    require_access(session, _admin, level=2)
    settings = session.get(RegistrationSettings, 1)
    if settings is None:
        raise HTTPException(503, detail={'code': 'registration_unavailable', 'message': 'Registration settings are unavailable.'})
    active = session.scalar(select(func.count()).select_from(User).where(User.status == 'active')) or 0
    return AdminRegistrationResponse(mode=settings.mode, max_users=settings.max_users, active_users=active)


@router.patch('/registration', response_model=AdminRegistrationResponse)
def patch_registration(payload: AdminRegistrationPatch, request: Request, _admin: AuthenticatedUser = Depends(get_current_admin), session: Session = Depends(get_cloud_session)) -> AdminRegistrationResponse:
    actor = require_access(session, _admin, level=2, owner_only=payload.mode is not None)
    if payload.mode in ('open', 'approval') and not request.app.state.legal_document_registry.public_registration_ready:
        raise HTTPException(409, detail={'code': 'registration_documents_unavailable'})
    try:
        settings = AdminService(admin=_admin).update_registration(session, mode=payload.mode,
            owner_authorized=is_owner(actor.id),
            max_users=payload.max_users if 'max_users' in payload.model_fields_set else _UNSET)
    except AdminOperationError as error:
        raise _error(error) from None
    active = session.scalar(select(func.count()).select_from(User).where(User.status == 'active')) or 0
    return AdminRegistrationResponse(mode=settings.mode, max_users=settings.max_users, active_users=active)


@router.get('/limits', response_model=AdminLimitsResponse)
def limits(_admin: AuthenticatedUser = Depends(get_current_admin), session: Session = Depends(get_cloud_session)) -> AdminLimitsResponse:
    require_access(session, _admin, level=2)
    row = session.get(GlobalLimits, 1)
    if row is None:
        raise HTTPException(503, detail={'code': 'limits_unavailable', 'message': 'Limits are unavailable.'})
    return AdminLimitsResponse(max_cloud_projects=row.max_cloud_projects)


@router.patch('/limits', response_model=AdminLimitsResponse)
def patch_limits(payload: AdminLimitsPatch, _admin: AuthenticatedUser = Depends(get_current_admin), session: Session = Depends(get_cloud_session)) -> AdminLimitsResponse:
    try:
        row = AdminService(admin=_admin).update_global_limits(session, payload.max_cloud_projects)
    except AdminOperationError as error:
        raise _error(error) from None
    return AdminLimitsResponse(max_cloud_projects=row.max_cloud_projects)


@router.patch('/users/{user_id}/limits', response_model=AdminUserLimitResponse)
def patch_user_limits(user_id: UUID, payload: AdminUserLimitPatch, _admin: AuthenticatedUser = Depends(get_current_admin), session: Session = Depends(get_cloud_session)) -> AdminUserLimitResponse:
    try:
        override, effective = AdminService(admin=_admin).update_override(session, user_id, payload.max_cloud_projects_override)
    except AdminOperationError as error:
        raise _error(error) from None
    return AdminUserLimitResponse(max_cloud_projects_override=override, effective_max_cloud_projects=effective)


@router.get('/storage', response_model=AdminStorageQuota)
def storage(_admin: AuthenticatedUser = Depends(get_current_admin),
            session: Session = Depends(get_cloud_session)) -> AdminStorageQuota:
    require_access(session, _admin, level=2)
    quota = session.scalar(select(GlobalLimits.storage_quota_bytes).where(GlobalLimits.id == 1))
    if quota is None:
        raise HTTPException(503, detail={'code': 'limits_unavailable', 'message': 'Limits are unavailable.'})
    return AdminStorageQuota(quota_bytes=quota)


@router.put('/storage', response_model=AdminStorageQuota)
def update_storage(payload: AdminStorageQuota, _admin: AuthenticatedUser = Depends(get_current_admin),
                   session: Session = Depends(get_cloud_session)) -> AdminStorageQuota:
    try:
        AdminService(admin=_admin).update_storage_quota(session, payload.quota_bytes)
    except AdminOperationError as error:
        raise _error(error) from None
    return payload


@router.put('/users/{user_id}/storage', response_model=AdminUserStorageResponse)
def update_user_storage(user_id: UUID, payload: AdminUserStorageQuota,
                        _admin: AuthenticatedUser = Depends(get_current_admin),
                        session: Session = Depends(get_cloud_session)) -> AdminUserStorageResponse:
    try:
        return AdminService(admin=_admin).update_storage_override(session, user_id, payload.quota_bytes)
    except AdminOperationError as error:
        raise _error(error) from None


@router.get('/reserved-usernames', response_model=list[ReservedUsernameResponse])
def reserved(_admin: AuthenticatedUser = Depends(get_current_admin), session: Session = Depends(get_cloud_session)) -> list[ReservedUsernameResponse]:
    require_access(session, _admin, owner_only=True)
    return [ReservedUsernameResponse(username_normalized=row.username_normalized, created_at=row.created_at)
            for row in ReservedUsernameRepository().list(session)]


@router.post('/reserved-usernames', response_model=ReservedUsernameResponse)
def add_reserved(payload: ReservedUsernameRequest, _admin: AuthenticatedUser = Depends(get_current_admin), session: Session = Depends(get_cloud_session)) -> ReservedUsernameResponse:
    try:
        row = AdminService(admin=_admin).add_reserved_username(session, payload.username)
    except AdminOperationError as error:
        raise _error(error) from None
    return ReservedUsernameResponse(username_normalized=row.username_normalized, created_at=row.created_at)


@router.delete('/reserved-usernames')
def delete_reserved(username: str = Query(min_length=1, max_length=128), _admin: AuthenticatedUser = Depends(get_current_admin), session: Session = Depends(get_cloud_session)) -> dict[str, str]:
    try:
        AdminService(admin=_admin).remove_reserved_username(session, username)
    except AdminOperationError as error:
        raise _error(error) from None
    return {'code': 'reserved_username_removed'}


router.include_router(contact_mail_router)
