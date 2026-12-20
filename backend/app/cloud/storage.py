"""Account storage in bytes, independent of the number of enabled projects."""
from __future__ import annotations

from uuid import UUID

from sqlalchemy import func, select, union_all
from sqlalchemy.orm import Session

from nfprogress.core.errors import ConflictError, DomainError

from .models import (EncryptedBlob, EncryptedObject, GlobalLimits, SyncEvent, User,
                     UserLimitOverrides, WorkPosition)
from .schemas import AdminUserStorageResponse


def _storage_rows(user_ids: list[UUID] | None = None):
    # Sum separately so neither a join nor a retry multiplies the stored versions.
    # octet_length works on the binary payload without returning ciphertext to Python.
    parts = []
    for model, size in (
        (EncryptedObject, func.octet_length(EncryptedObject.ciphertext)),
        (EncryptedBlob, EncryptedBlob.ciphertext_size),
        (WorkPosition, func.octet_length(WorkPosition.ciphertext)),
    ):
        part = select(model.user_id, func.sum(size + func.octet_length(model.nonce)).label('size'))
        if user_ids is not None:
            part = part.where(model.user_id.in_(user_ids))
        parts.append(part.group_by(model.user_id))
    sizes = union_all(*parts).subquery()
    totals = select(sizes.c.user_id, func.sum(sizes.c.size).label('used')).group_by(sizes.c.user_id).subquery()
    override = UserLimitOverrides.storage_quota_bytes_override
    statement = (select(User.id, func.coalesce(totals.c.used, 0).label('used_bytes'),
                        func.coalesce(override, GlobalLimits.storage_quota_bytes).label('quota_bytes'),
                        override.label('override_bytes'))
                 .select_from(User).join(GlobalLimits, GlobalLimits.id == 1)
                 .outerjoin(UserLimitOverrides, UserLimitOverrides.user_id == User.id)
                 .outerjoin(totals, totals.c.user_id == User.id))
    if user_ids is not None:
        statement = statement.where(User.id.in_(user_ids))
    return statement


def storage_warning_users():
    rows = _storage_rows().subquery()
    return select(rows.c.id).where(rows.c.used_bytes * 5 >= rows.c.quota_bytes * 4)


def account_storage(session: Session, user_ids: list[UUID]) -> dict[UUID, AdminUserStorageResponse]:
    result = {}
    for user_id, used, quota, override in session.execute(_storage_rows(user_ids)):
        used = int(used)
        result[user_id] = AdminUserStorageResponse(used_bytes=used, quota_bytes=quota,
                                                  free_bytes=max(0, quota - used), override_bytes=override)
    if len(result) != len(set(user_ids)):
        raise DomainError('limits_unavailable', 'Storage limits are unavailable.', 503)
    return result


class StorageBudget:
    """One allowance per write transaction. Exact retries never call charge."""

    def __init__(self, session: Session, user_id: UUID) -> None:
        # Match the lock order of bootstrap and admin changes. FOR NO KEY UPDATE
        # serializes writers without blocking foreign-key checks on the owner.
        owner = session.scalar(select(User.id).where(User.id == user_id).with_for_update(key_share=True))
        if owner is None:
            raise DomainError('invalid_token', 'Account unavailable.', 401)
        self._session = session
        self._user_id = user_id
        self._remaining: int | None = None

    def charge(self, size: int, *, event=None) -> None:
        if self._remaining is None:
            # At READ COMMITTED this is a fresh snapshot after the owner lock
            # wait. Keep the default stable until the whole batch commits.
            query = _storage_rows([self._user_id]).with_for_update(read=True, of=GlobalLimits)
            row = self._session.execute(query).one_or_none()
            if row is None:
                raise DomainError('limits_unavailable', 'Storage limits are unavailable.', 503)
            self._remaining = row.quota_bytes - int(row.used_bytes)
        if size > self._remaining and (
            event is None or not _is_bounded_deletion(self._session, self._user_id, event, size)
        ):
            raise ConflictError('cloud_storage_quota_exceeded', 'Insufficient cloud storage.')
        self._remaining -= size


def _is_bounded_deletion(session: Session, user_id: UUID, event, size: int) -> bool:
    """Allow one small tombstone per live encrypted head, never unlimited delete uploads."""
    if event.operation != 'delete' or size > 8192:
        return False
    # Plain metadata-only events must not manufacture a right to store bytes.
    prior = session.execute(select(SyncEvent.operation, SyncEvent.revision)
        .join(EncryptedObject).where(SyncEvent.user_id == user_id, SyncEvent.project_id == event.project_id,
            SyncEvent.entity_type == event.entity_type, SyncEvent.entity_id == event.entity_id)
        .order_by(SyncEvent.server_sequence.desc()).limit(1)).one_or_none()
    return prior is not None and prior.operation != 'delete' and event.revision == prior.revision + 1
