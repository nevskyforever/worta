from __future__ import annotations

from collections.abc import Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import TYPE_CHECKING

from sqlalchemy import func, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from .admin_access import invalidate_access, locked_target, require_access, session_is_active
from .models import (AuthRefreshToken, AuthSession, CloudProject, EmailVerificationToken, EncryptedObject, SyncDevice, SyncEvent,
                     GlobalLimits, PasswordResetToken, RegistrationSettings, SyncUserState,
                     ReservedUsername, User, UserLimitOverrides)
from .passwords import PasswordService
from .sync_profiles import BASELINE_PROFILE
from .repositories import (AuthRepository, CloudProjectRepository, GlobalLimitsRepository,
                           RegistrationSettingsRepository,
                           ReservedUsernameRepository,
                           SyncRepository, UserLimitOverridesRepository, UserRepository,
                           lock_username_namespace, normalize_email,
                           normalize_username)
from .schemas import (ENCRYPTED_SYNC_VERSION, MAX_ENCRYPTED_SYNC_BATCH_CIPHERTEXT_BYTES,
                      MAX_ENCRYPTED_SYNC_CIPHERTEXT_BYTES, SYNC_MAX_WIRE_INTEGER, SYNC_PROTOCOL_VERSION,
                      AdminUserStorageResponse, DocumentDeltaReaderCapability, MaterialWriterRequest,
                      EncryptedSyncPushItem, SyncEventEnvelope, V2EncryptedSyncPushItem,
                      V2SyncEventEnvelope, decode_canonical_base64url, is_map_entity_id, is_project_game_entity_id)
from .storage import StorageBudget, account_storage
from .tokens import (ACCESS_TOKEN_LIFETIME, EMAIL_VERIFICATION_TOKEN_LIFETIME,
                     PASSWORD_RESET_TOKEN_LIFETIME, SESSION_LIFETIME,
                     TokenService, utc_now)
from .totp import invalidate_challenge, start_login_totp, verify_login_totp

if TYPE_CHECKING:
    from ..dependencies import AuthenticatedUser


_DEFAULT_PASSWORDS = PasswordService()


class AuthenticationError(Exception):
    """A deliberately generic public authentication failure."""


class AccountBlockedError(AuthenticationError):
    """Only raised for a password verified against the current account."""


class RecoveryTokenError(Exception):
    """A deliberately generic token failure."""


class RegistrationUnavailableError(Exception):
    """Public registration cannot safely create a verifiable account."""


class LimitsUnavailableError(Exception):
    """The authoritative global limits singleton is missing or unavailable."""


class AdminOperationError(Exception):
    def __init__(self, code: str, message: str, status_code: int = 409) -> None:
        super().__init__(message)
        self.code, self.message, self.status_code = code, message, status_code


@dataclass(frozen=True, slots=True)
class RegistrationResult:
    code: str
    email: str | None = None
    verification_token: str | None = None


@dataclass(frozen=True, slots=True)
class EmailVerificationResult:
    account_status: str
    activation: str


@dataclass(frozen=True, slots=True)
class IssuedTokens:
    access_token: str
    refresh_token: str
    access_expires_in: int = int(ACCESS_TOKEN_LIFETIME.total_seconds())


@dataclass(frozen=True, slots=True)
class EffectiveLimits:
    max_cloud_projects: int


class LimitsService:
    """Compute effective limits without exposing their global or override source."""

    def __init__(self) -> None:
        self._global_limits = GlobalLimitsRepository()
        self._overrides = UserLimitOverridesRepository()

    def effective_for_user(self, session: Session, user_id: object) -> EffectiveLimits:
        global_limits = self._global_limits.get(session)
        if global_limits is None:
            raise LimitsUnavailableError()
        override = self._overrides.get(session, user_id)
        if override is not None and override.max_cloud_projects_override is not None:
            return EffectiveLimits(max_cloud_projects=override.max_cloud_projects_override)
        return EffectiveLimits(max_cloud_projects=global_limits.max_cloud_projects)


class CloudProjectLimitError(Exception):
    """A new cloud slot cannot be allocated under the effective C5 limit."""


class CloudProjectBootstrapError(Exception):
    def __init__(self, code: str, message: str, status_code: int = 409) -> None:
        super().__init__(message)
        self.code, self.message, self.status_code = code, message, status_code


class SyncProtocolError(Exception):
    def __init__(self, code: str, message: str, status_code: int = 409) -> None:
        super().__init__(message)
        self.code, self.message, self.status_code = code, message, status_code


# A format profile describes the complete set of 6.2 semantics, not an app
# release. Structural changes and catalogue membership affect every stream.
# Never suppress only one parent, tombstone or reward from a stream.
SYNC_GROUPS = {
    'note': 'note', 'map': 'map', 'document': 'document',
    'project_game': 'activity', 'account_game': 'activity', 'progress': 'activity',
}


def blocked_sync_groups(session: Session, user_id: object) -> list[str]:
    # Old rows deliberately have no producer/profile. Their existing reader,
    # proof and cryptographic checks remain mandatory. Use the partial index.
    kinds = session.scalars(select(SyncEvent.entity_type).where(
        SyncEvent.user_id == user_id, SyncEvent.format_profile != BASELINE_PROFILE).distinct())
    return sorted({SYNC_GROUPS.get(kind, 'structure') for kind in kinds})


def require_readable_groups(blocked: list[str], selective: bool) -> None:
    if blocked and (not selective or 'structure' in blocked):
        raise SyncProtocolError('sync_format_unsupported', 'This history needs a newer reader.')


def require_compatible_write(blocked: list[str], kind: str, profile: int | None) -> None:
    require_readable_groups(blocked, profile == BASELINE_PROFILE)
    if not blocked:
        return
    group = SYNC_GROUPS.get(kind)
    # Structural edits can remove unresolved children. Maps reference notes,
    # and activity may originate from a document. Fail closed on dependencies.
    if (group is None or group in blocked or
            group in ('note', 'map') and ('note' in blocked or 'map' in blocked) or
            group == 'activity' and 'document' in blocked):
        raise SyncProtocolError('sync_group_unsupported', 'Required sync data is unavailable.')


@dataclass(frozen=True, slots=True)
class CloudProjectState:
    project_ids: list[str]
    count: int
    max_cloud_projects: int


@dataclass(frozen=True, slots=True)
class CloudProjectBootstrapState:
    projects: list[CloudProject]
    current_cursor: int


class CloudProjectService:
    """C8's metadata-only cloud project registry.

    The owner row lock serializes allocation and removal with encrypted writes.
    Administrators may lower a limit without rewriting existing registry rows.
    """

    def __init__(self) -> None:
        self._projects = CloudProjectRepository()
        self._limits = LimitsService()
        self._sync = SyncRepository()

    @staticmethod
    def _require_compatible_registry(session: Session, user_id: object) -> None:
        # A registry mutation changes the scope of every dependent material.
        # The owner or sync state is locked by the caller through commit.
        if blocked_sync_groups(session, user_id):
            raise CloudProjectBootstrapError('sync_format_unsupported', 'This history needs a newer reader.')

    def list(self, session: Session, user_id: object) -> CloudProjectState:
        limits = self._limits.effective_for_user(session, user_id)
        ids = self._projects.list_ids(session, user_id)
        return CloudProjectState(ids, len(ids), limits.max_cloud_projects)

    def enable(self, session: Session, user_id: object, project_id: str) -> CloudProjectState:
        try:
            # Authentication has already read through this request session.
            # Finish that read transaction before opening the allocation one.
            session.commit()
            with session.begin():
                # Locking the owner, rather than the project rows, also works
                # when the user has no rows yet and gives each user an
                # independent PostgreSQL transaction-scoped allocation lane.
                owner = session.scalar(select(User).where(User.id == user_id).with_for_update())
                if owner is None:
                    raise RuntimeError('Authenticated user disappeared.')
                existing = self._projects.get(session, user_id, project_id)
                if existing is None:
                    self._require_compatible_registry(session, user_id)
                    limits = self._limits.effective_for_user(session, user_id)
                    if self._projects.count(session, user_id) >= limits.max_cloud_projects:
                        raise CloudProjectLimitError()
                    self._projects.add(session, user_id, project_id)
                    session.flush()
            return self.list(session, user_id)
        except (CloudProjectLimitError, LimitsUnavailableError, CloudProjectBootstrapError):
            session.rollback()
            raise

    def disable(self, session: Session, user_id: object, project_id: str) -> None:
        try:
            session.commit()
            with session.begin():
                session.scalar(select(User.id).where(User.id == user_id).with_for_update(key_share=True))
                project = self._projects.get(session, user_id, project_id, lock=True)
                if project is None:
                    return
                if project.bootstrap_state != 'legacy':
                    raise CloudProjectBootstrapError(
                        'cloud_project_bootstrap_managed',
                        'Bootstrap-managed cloud projects cannot be deleted by the legacy endpoint.',
                    )
                self._require_compatible_registry(session, user_id)
                self._projects.remove(session, user_id, project_id)
        except Exception:
            session.rollback()
            raise

    def list_bootstrap(self, session: Session, user_id: object) -> CloudProjectBootstrapState:
        state = self._sync.ensure_user_state(session, user_id)
        return CloudProjectBootstrapState(self._projects.list(session, user_id), state.current_sequence)

    def list_bootstrap_with_mode(self, session: Session, user_id: object,
                                 session_id: object) -> tuple[CloudProjectBootstrapState, int, int]:
        # A single SELECT gives the registry, cursor and transport the same PostgreSQL snapshot.
        # Anchor it on the active session so an empty account still has a row without an INSERT.
        rows = session.execute(
            select(SyncUserState, CloudProject)
            .select_from(AuthSession)
            .join(User, User.id == AuthSession.user_id)
            .outerjoin(SyncUserState, SyncUserState.user_id == User.id)
            .outerjoin(CloudProject, CloudProject.user_id == User.id)
            .where(User.id == user_id, User.status == 'active', AuthSession.id == session_id,
                   AuthSession.admin_mode.is_(False), AuthSession.revoked_at.is_(None),
                   AuthSession.expires_at > utc_now())
            .order_by(CloudProject.created_at, CloudProject.project_id)
            # Recovery may compare two reads within one session, including
            # changes to a bootstrap that do not advance the event cursor.
            .execution_options(populate_existing=True)
        ).all()
        if not rows:
            raise CloudProjectBootstrapError('invalid_token', 'Invalid authentication token.', 401)
        projects = [project for _, project in rows if project is not None]
        state = rows[0][0]
        if state is None:
            return CloudProjectBootstrapState(projects, 0), 1, 0
        registry = CloudProjectBootstrapState(projects, state.current_sequence)
        return registry, state.writer_transport_version, state.cutover_epoch

    def register_bootstrap(self, session: Session, user_id: object, project_id: str,
                           bootstrap_id: object, device_id: object) -> CloudProjectBootstrapState:
        try:
            session.commit()
            with session.begin():
                owner = session.scalar(select(User).where(User.id == user_id).with_for_update())
                if owner is None:
                    raise RuntimeError('Authenticated user disappeared.')
                if self._sync.get_device(session, user_id, device_id) is None:
                    raise CloudProjectBootstrapError(
                        'sync_device_not_registered', 'Bootstrap origin device is not registered.',
                    )
                state = self._sync.ensure_user_state(session, user_id, lock=True)
                project = self._projects.get(session, user_id, project_id, lock=True)
                if project is None:
                    self._require_compatible_registry(session, user_id)
                    history_count, _ = self._sync.project_event_stats(session, user_id, project_id)
                    if history_count != 0:
                        raise CloudProjectBootstrapError(
                            'cloud_project_orphaned_remote_history',
                            'Remote project history exists without a compatible bootstrap registration.',
                        )
                    limits = self._limits.effective_for_user(session, user_id)
                    if self._projects.count(session, user_id) >= limits.max_cloud_projects:
                        raise CloudProjectLimitError()
                    project = self._projects.add(session, user_id, project_id)
                    project.bootstrap_id = bootstrap_id
                    project.bootstrap_device_id = device_id
                    project.bootstrap_state = 'initializing'
                    session.flush()
                elif project.bootstrap_state == 'legacy':
                    raise CloudProjectBootstrapError(
                        'cloud_project_legacy_reservation',
                        'The existing cloud project reservation has no bootstrap lineage.',
                    )
                elif project.bootstrap_id != bootstrap_id or project.bootstrap_device_id != device_id:
                    raise CloudProjectBootstrapError(
                        'cloud_project_bootstrap_conflict',
                        'Cloud project bootstrap lineage does not match.',
                    )
                current_cursor = state.current_sequence
            return CloudProjectBootstrapState([project], current_cursor)
        except Exception:
            session.rollback()
            raise

    def complete_bootstrap(self, session: Session, user_id: object, project_id: str,
                           bootstrap_id: object, device_id: object, initial_event_count: int,
                           initial_max_server_sequence: int) -> CloudProjectBootstrapState:
        try:
            session.commit()
            with session.begin():
                if self._sync.get_device(session, user_id, device_id) is None:
                    raise CloudProjectBootstrapError(
                        'sync_device_not_registered', 'Bootstrap origin device is not registered.',
                    )
                state = self._sync.ensure_user_state(session, user_id, lock=True)
                project = self._projects.get(session, user_id, project_id, lock=True)
                if project is None:
                    raise CloudProjectBootstrapError(
                        'cloud_project_bootstrap_missing', 'Cloud project bootstrap registration is missing.', 404,
                    )
                if project.bootstrap_state == 'legacy':
                    raise CloudProjectBootstrapError(
                        'cloud_project_legacy_reservation',
                        'The existing cloud project reservation has no bootstrap lineage.',
                    )
                if project.bootstrap_id != bootstrap_id or project.bootstrap_device_id != device_id:
                    raise CloudProjectBootstrapError(
                        'cloud_project_bootstrap_conflict',
                        'Cloud project bootstrap lineage does not match.',
                    )
                if project.bootstrap_state == 'active':
                    if (project.initial_event_count != initial_event_count
                            or project.initial_max_server_sequence != initial_max_server_sequence):
                        raise CloudProjectBootstrapError(
                            'cloud_project_bootstrap_conflict',
                            'Completed cloud project bootstrap metadata is immutable.',
                        )
                    current_cursor = state.current_sequence
                else:
                    self._require_compatible_registry(session, user_id)
                    event_count, max_sequence = self._sync.project_event_stats(
                        session, user_id, project_id, device_id=device_id,
                    )
                    if event_count < initial_event_count or max_sequence < initial_max_server_sequence:
                        raise CloudProjectBootstrapError(
                            'cloud_project_initial_upload_incomplete',
                            'Server has not accepted the declared initial event cohort.',
                        )
                    project.bootstrap_state = 'active'
                    project.initial_event_count = initial_event_count
                    project.initial_max_server_sequence = initial_max_server_sequence
                    project.bootstrap_completed_at = utc_now()
                    session.flush()
                    current_cursor = state.current_sequence
            return CloudProjectBootstrapState([project], current_cursor)
        except Exception:
            session.rollback()
            raise


@dataclass(frozen=True, slots=True)
class SyncPushResult:
    event_id: object
    server_sequence: int
    duplicate: bool


@dataclass(frozen=True, slots=True)
class EncryptedPullDescriptor:
    user_id: object
    event_id: object
    device_id: object
    project_id: str | None
    entity_id: str
    entity_type: str
    operation: str
    revision: int
    updated_at: datetime
    deleted_at: datetime | None
    server_sequence: int
    format_profile: int | None
    producer_app_version: str | None
    object_event_id: object | None
    crypto_version: int | None
    aad_version: int | None
    nonce: bytes | None
    ciphertext_size: int | None
    object_row_version: str | None

    @classmethod
    def from_row(cls, row) -> 'EncryptedPullDescriptor':
        event = row[0]
        return cls(
            user_id=event.user_id, event_id=event.event_id, device_id=event.device_id,
            project_id=event.project_id, entity_id=event.entity_id, entity_type=event.entity_type,
            operation=event.operation, revision=event.revision, updated_at=event.updated_at,
            deleted_at=event.deleted_at, server_sequence=event.server_sequence,
            format_profile=event.format_profile, producer_app_version=event.producer_app_version,
            object_event_id=row.object_event_id, crypto_version=row.crypto_version,
            aad_version=row.aad_version, nonce=row.nonce, ciphertext_size=row.ciphertext_size,
            object_row_version=row.object_row_version,
        )


@dataclass(frozen=True, slots=True)
class GameReadiness:
    ready: bool
    missing_devices: int
    requires_activity: bool = False


class SyncService:
    """C9 metadata-only transport; server order is not conflict resolution."""

    def __init__(self) -> None:
        self._sync = SyncRepository()
        self._projects = CloudProjectRepository()

    @staticmethod
    def _project_limit(session: Session, user_id: object) -> int:
        try:
            return LimitsService().effective_for_user(session, user_id).max_cloud_projects
        except LimitsUnavailableError:
            raise SyncProtocolError('limits_unavailable', 'Limits are temporarily unavailable.', 503) from None

    @staticmethod
    def require_protocol(version: int) -> None:
        if version != SYNC_PROTOCOL_VERSION:
            raise SyncProtocolError('sync_protocol_version_unsupported', 'Unsupported sync protocol version.', 422)

    @staticmethod
    def require_encrypted_protocol(version: int) -> None:
        if version != ENCRYPTED_SYNC_VERSION:
            raise SyncProtocolError('encrypted_sync_version_unsupported', 'Unsupported encrypted sync version.', 422)

    def register_device(self, session: Session, user_id: object, device_id: object, *, initial_web_setup: bool = False):
        try:
            session.commit()
            with session.begin():
                state = self._sync.ensure_user_state(session, user_id, lock=True)
                if initial_web_setup:
                    self._require_transport_mode(state, 2)
                    self._require_initial_web_setup(session, user_id, state, device_id)
                device = self._sync.register_device(session, user_id, device_id)
                device.last_seen_at = utc_now()
                session.flush()
                return device.device_id, device.last_ack_sequence, state.current_sequence
        except Exception:
            session.rollback()
            raise

    def _registered_device(self, session: Session, user_id: object, device_id: object):
        device = self._sync.get_device(session, user_id, device_id, lock=True)
        if device is None:
            raise SyncProtocolError('sync_device_not_registered', 'Sync device is not registered.')
        return device

    @staticmethod
    def _same_event(row, event: SyncEventEnvelope | V2SyncEventEnvelope, device_id: object) -> bool:
        return (row.device_id == device_id and row.project_id == event.project_id
                and row.entity_id == event.entity_id and row.entity_type == event.entity_type
                and row.operation == event.operation and row.revision == event.revision
                and row.updated_at == event.updated_at and row.deleted_at == event.deleted_at)

    @staticmethod
    def _require_transport_mode(state, expected_version: int) -> None:
        if state.writer_transport_version != expected_version:
            raise SyncProtocolError(
                'sync_transport_mode_incompatible',
                'The account requires a different encrypted sync transport version.',
                409,
            )

    def capabilities(self, session: Session, user_id: object) -> tuple[int, int]:
        state = self._sync.user_state(session, user_id)
        if state is None:
            return 1, 0
        return state.writer_transport_version, state.cutover_epoch

    def _require_initial_web_setup(self, session: Session, user_id: object,
                                   state: SyncUserState, device_id: object) -> None:
        # Called under the account-state lock shared by registration and sync.
        other_device = session.scalar(select(SyncDevice.device_id).where(
            SyncDevice.user_id == user_id, SyncDevice.device_id != device_id,
        ).limit(1))
        if (state.current_sequence != 0 or state.compression_id1_required
                or self._projects.count(session, user_id) != 0 or other_device is not None):
            raise SyncProtocolError(
                'initial_web_sync_requires_empty_account',
                'Initial Web sync requires an empty account and no other registered devices.', 409,
            )

    def cutover_to_v2(self, session: Session, user_id: object, expected_cutover_epoch: int, *,
                      initial_web_device_id: object | None = None) -> tuple[int, int]:
        try:
            session.commit()
            with session.begin():
                # Push and bootstrap writers use this same row lock. Nothing can append
                # an event between the complete-history check and the mode change.
                state = self._sync.ensure_user_state(session, user_id, lock=True)
                if initial_web_device_id is not None:
                    self._require_initial_web_setup(session, user_id, state, initial_web_device_id)
                if state.writer_transport_version == 2:
                    return 2, state.cutover_epoch
                if state.writer_transport_version != 1:
                    raise SyncProtocolError(
                        'sync_transport_mode_incompatible',
                        'The account requires a different encrypted sync transport version.', 409,
                    )
                if state.cutover_epoch != expected_cutover_epoch:
                    raise SyncProtocolError('sync_transport_cutover_stale', 'Transport cutover epoch is stale.', 409)
                if state.cutover_epoch >= SYNC_MAX_WIRE_INTEGER:
                    raise SyncProtocolError('sync_transport_cutover_epoch_exhausted', 'Transport cutover epoch limit reached.', 409)
                if self._sync.has_v2_incompatible_history(session, user_id):
                    raise SyncProtocolError('sync_transport_cutover_blocked', 'Sync history is incompatible with transport v2.', 409)
                state.writer_transport_version = 2
                state.cutover_epoch += 1
                session.flush()
                return 2, state.cutover_epoch
        except Exception:
            session.rollback()
            raise

    def compression_gate(self, session: Session, user_id: object) -> tuple[bool, int]:
        devices = session.scalars(select(SyncDevice).where(SyncDevice.user_id == user_id)).all()
        missing = sum(not device.compression_id1 for device in devices)
        mode, _ = self.capabilities(session, user_id)
        return bool(devices) and missing == 0 and mode == 3, missing

    def declare_compression_reader(self, session: Session, user_id: object, request) -> None:
        try:
            session.commit()
            with session.begin():
                self._sync.ensure_user_state(session, user_id, lock=True)
                device = self._registered_device(session, user_id, request.device_id)
                device.compression_id1 = request.compression_id1
                device.last_seen_at = utc_now()
        except Exception:
            session.rollback()
            raise

    def authorize_compressed_seal(self, session: Session, user_id: object, device_id: object) -> tuple[bool, int]:
        # Same account lock as device registration/capability changes. This
        # conservative sticky read barrier precedes encryption/publication, so a
        # late legacy registration cannot consume already sealed ID1 history.
        try:
            session.commit()
            with session.begin():
                state = self._sync.ensure_user_state(session, user_id, lock=True)
                self._registered_device(session, user_id, device_id)
                ready, missing = self.compression_gate(session, user_id)
                if ready:
                    state.compression_id1_required = True
                return ready, missing
        except Exception:
            session.rollback()
            raise

    @staticmethod
    def require_compression_reader(state, device) -> None:
        if state.compression_id1_required and not device.compression_id1:
            raise SyncProtocolError('compression_reader_required', 'Explicit ID1 reader support is required for retained account history.', 409)

    def declare_v3_reader_ready(self, session: Session, user_id: object, device_id: object, *,
                                initial_web_setup: bool = False) -> None:
        try:
            session.commit()
            with session.begin():
                state = self._sync.ensure_user_state(session, user_id, lock=True)
                if initial_web_setup:
                    self._require_initial_web_setup(session, user_id, state, device_id)
                if state.writer_transport_version not in (2, 3):
                    raise SyncProtocolError('sync_transport_mode_incompatible', 'Mode 2 is required before reader readiness.', 409)
                device = self._registered_device(session, user_id, device_id)
                device.reader_transport_version = 3
                device.last_seen_at = utc_now()
        except Exception:
            session.rollback()
            raise

    def cover_gate(self, session: Session, user_id: object) -> tuple[bool, int]:
        devices = session.scalars(select(SyncDevice).where(SyncDevice.user_id == user_id)).all()
        missing = sum(device.reader_transport_version != 3 or device.metadata_cover_reader_version != 2 for device in devices)
        mode, _ = self.capabilities(session, user_id)
        return bool(devices) and missing == 0 and mode == 3, missing

    def declare_cover_reader(self, session: Session, user_id: object, request) -> None:
        try:
            session.commit()
            with session.begin():
                self._sync.ensure_user_state(session, user_id, lock=True)
                device = self._registered_device(session, user_id, request.device_id)
                if device.reader_transport_version != 3:
                    raise SyncProtocolError('cover_readers_not_ready', 'Mode 3 reader is required.', 409)
                device.metadata_cover_reader_version = request.reader_version
                device.last_seen_at = utc_now()
        except Exception:
            session.rollback()
            raise

    @staticmethod
    def content_note_reader_ready(device) -> bool:
        return (device.reader_transport_version == 3 and device.note_frame_version == 1
                and device.note_codec_version == 1 and device.note_compression_zero
                and device.note_ordinary_reader_version == 1 and device.note_resolution_reader_version == 2)

    def content_note_gate(self, session: Session, user_id: object) -> tuple[bool, int]:
        devices = session.scalars(select(SyncDevice).where(SyncDevice.user_id == user_id)).all()
        missing = sum(not self.content_note_reader_ready(device) for device in devices)
        mode, _ = self.capabilities(session, user_id)
        return bool(devices) and missing == 0 and mode == 3, missing

    def declare_content_note_reader(self, session: Session, user_id: object, request) -> None:
        try:
            session.commit()
            with session.begin():
                self._sync.ensure_user_state(session, user_id, lock=True)
                device = self._registered_device(session, user_id, request.device_id)
                device.reader_transport_version = request.reader_transport_version
                device.note_frame_version = request.frame_version
                device.note_codec_version = request.codec8_version
                device.note_compression_zero = request.compression_zero
                device.note_ordinary_reader_version = request.ordinary_reader_version
                device.note_resolution_reader_version = request.resolution_reader_version
                device.last_seen_at = utc_now()
        except Exception:
            session.rollback()
            raise

    @classmethod
    def map_reader_ready(cls, device) -> bool:
        return (cls.content_note_reader_ready(device) and device.map_frame_version == 1
                and device.map_codec_version == 1 and device.map_reader_version == 1
                and device.map_compression_zero)

    def stage_write_ready(self, session: Session, user_id: object) -> bool:
        devices = session.scalars(select(SyncDevice).where(SyncDevice.user_id == user_id)).all()
        mode, _ = self.capabilities(session, user_id)
        return bool(devices) and mode == 3 and all(device.reader_transport_version == 3 for device in devices)

    def map_gate(self, session: Session, user_id: object) -> tuple[bool, int]:
        devices = session.scalars(select(SyncDevice).where(SyncDevice.user_id == user_id)).all()
        missing = sum(not self.map_reader_ready(device) for device in devices)
        mode, _ = self.capabilities(session, user_id)
        return bool(devices) and missing == 0 and mode == 3, missing

    def declare_map_reader(self, session: Session, user_id: object, request) -> None:
        try:
            session.commit()
            with session.begin():
                self._sync.ensure_user_state(session, user_id, lock=True)
                device = self._registered_device(session, user_id, request.device_id)
                device.map_frame_version = request.frame_version
                device.map_codec_version = request.codec_version
                device.map_reader_version = request.reader_version
                device.map_compression_zero = request.compression_zero
                device.last_seen_at = utc_now()
        except Exception:
            session.rollback()
            raise

    @classmethod
    def document_reader_ready(cls, device) -> bool:
        return (cls.content_note_reader_ready(device) and device.document_frame_version == 1
                and device.document_codec_version == 1 and device.document_reader_version == 1
                and device.document_compression_zero)

    def document_gate(self, session: Session, user_id: object) -> tuple[bool, int]:
        devices = session.scalars(select(SyncDevice).where(SyncDevice.user_id == user_id)).all()
        missing = sum(not self.document_reader_ready(device) for device in devices)
        mode, _ = self.capabilities(session, user_id)
        return bool(devices) and missing == 0 and mode == 3, missing

    def declare_document_reader(self, session: Session, user_id: object, request) -> None:
        try:
            session.commit()
            with session.begin():
                self._sync.ensure_user_state(session, user_id, lock=True)
                device = self._registered_device(session, user_id, request.device_id)
                device.document_frame_version = request.frame_version
                device.document_codec_version = request.codec_version
                device.document_reader_version = request.reader_version
                device.document_compression_zero = request.compression_zero
                device.last_seen_at = utc_now()
        except Exception:
            session.rollback()
            raise

    def declare_document_delta_reader(self, session: Session, user_id: object,
                                      request: DocumentDeltaReaderCapability) -> None:
        session.commit()
        with session.begin():
            self._sync.ensure_user_state(session, user_id, lock=True)
            device = self._registered_device(session, user_id, request.device_id)
            if request.document_delta_v1 and not (self.document_reader_ready(device) and device.compression_id1):
                raise SyncProtocolError('document_delta_prerequisites_required',
                                        'Declare the document and compression readers first.')
            device.document_delta_v1 = request.document_delta_v1
            device.last_seen_at = utc_now()

    @classmethod
    def _delta_reader_ready(cls, device: SyncDevice) -> bool:
        return device.document_delta_v1 and device.compression_id1 and cls.document_reader_ready(device)

    def authorize_material_seal(self, session: Session, user_id: object,
                                request: MaterialWriterRequest) -> tuple[bool, bool]:
        """Only grants a frame format. The actual upload still needs its usual write checks."""
        session.commit()
        with session.begin():
            # Registration and reader declarations take this same lock. Scoped Web
            # authors never create devices, advertise readers or acquire pull/ACK rights here.
            state = self._sync.user_state(session, user_id, lock=True)
            if not request.scoped_web:
                self._registered_device(session, user_id, request.device_id)
            if state is None or state.writer_transport_version != 3:
                return False, False
            ready, _ = self.compression_gate(session, user_id)
            if not ready:
                return False, False
            state.compression_id1_required = True
            if not request.document_delta_v1:
                return True, False
            devices = session.scalars(select(SyncDevice).where(SyncDevice.user_id == user_id)).all()
            delta = bool(devices) and all(self._delta_reader_ready(device) for device in devices)
            if delta:
                state.document_delta_v1_required = True
            return True, delta

    @staticmethod
    def _activity_reader(device: SyncDevice) -> bool:
        return device.account_game_streak_reward_events and device.account_game_activity_events

    @classmethod
    def _require_history_reader(cls, state: SyncUserState, device: SyncDevice, accepts_delta: bool, accepts_activity: bool) -> None:
        # A previous installation on the same device may have declared support.
        # Require evidence from the executable serving this request as well.
        if state.activity_required and not (accepts_activity and cls._activity_reader(device)):
            raise SyncProtocolError('game_reader_required', 'This history requires an activity reader.', 409)
        if state.document_delta_v1_required and not (accepts_delta and cls._delta_reader_ready(device)):
            raise SyncProtocolError('document_delta_reader_required',
                                    'This history requires a document delta reader.')

    @classmethod
    def progress_reader_ready(cls, device) -> bool:
        return (cls.document_reader_ready(device) and cls.map_reader_ready(device) and device.progress_frame_version == 1
                and device.progress_codec_version == 1 and device.progress_reader_version == 1
                and device.progress_compression_zero)

    def progress_gate(self, session: Session, user_id: object) -> tuple[bool, int]:
        devices = session.scalars(select(SyncDevice).where(SyncDevice.user_id == user_id)).all()
        missing = sum(not self.progress_reader_ready(device) for device in devices)
        mode, _ = self.capabilities(session, user_id)
        return bool(devices) and missing == 0 and mode == 3, missing

    def declare_progress_reader(self, session: Session, user_id: object, request) -> None:
        try:
            session.commit()
            with session.begin():
                self._sync.ensure_user_state(session, user_id, lock=True)
                device = self._registered_device(session, user_id, request.device_id)
                device.progress_frame_version = request.frame_version
                device.progress_codec_version = request.codec_version
                device.progress_reader_version = request.reader_version
                device.progress_compression_zero = request.compression_zero
                device.last_seen_at = utc_now()
        except Exception:
            session.rollback()
            raise

    @classmethod
    def game_reader_ready(cls, device) -> bool:
        return cls.progress_reader_ready(device) and all(
            getattr(device, f'{domain}_game_frame_version') == 1
            and getattr(device, f'{domain}_game_codec_version') == (2 if domain == 'account' else 1)
            and getattr(device, f'{domain}_game_reader_version') == (2 if domain == 'account' else 1)
            and getattr(device, f'{domain}_game_compression_zero')
            for domain in ('project', 'account')
        )

    @classmethod
    def _can_pin_activity(cls, session: Session, state: SyncUserState, devices: Sequence[SyncDevice]) -> bool:
        # Never infer a codec from an ACK. A declared reader must cover the
        # legacy prefix, and only the account-wide v24 fence can exclude an
        # older reader. Registration and ACKs themselves stay untouched.
        readers = [d for d in devices if cls._activity_reader(d)
                   and (not state.compression_id1_required or d.compression_id1)
                   and (not state.document_delta_v1_required or cls._delta_reader_ready(d))]
        if not readers:
            return False
        if state.activity_required:
            # Even registering again cannot grant the old executable access.
            return True
        covered = max(d.last_ack_sequence for d in readers)
        legacy = [d for d in devices if not cls._activity_reader(d)]
        if not legacy or not all(0 < d.last_ack_sequence < covered for d in legacy):
            return False
        # A recently connected old client may simply be between pages. Only
        # transition if a newer, confirmed event postdates its last contact.
        accepted = session.scalar(select(SyncEvent.accepted_at).where(
            SyncEvent.user_id == state.user_id, SyncEvent.server_sequence == covered,
        ))
        return accepted is not None and all(d.last_seen_at < accepted for d in legacy)

    def game_gate(self, session: Session, user_id: object, *, skills: bool = False, consumables: bool = False,
                  cabinet: bool = False, creative_surge: bool = False, awards: bool = False, quests: bool = False,
                  bank: bool = False, weekly: bool = False, sessions: bool = False, specialization: bool = False,
                  daily: bool = False, creative: bool = False, equipment: bool = False, item_effect: bool = False,
                  route_token: bool = False, legacy_buff: bool = False, savings: bool = False, merge: bool = False,
                  reconcile: bool = False, auto_freeze: bool = False, streak_reward: bool = False,
                  activity: bool = False, allow_activity_upgrade: bool = False) -> GameReadiness:
        devices = session.scalars(select(SyncDevice).where(SyncDevice.user_id == user_id)).all()
        unsupported = {device.device_id for device in devices if (
            not self.game_reader_ready(device)
            or (skills and not device.account_game_skill_events)
            or (consumables and not device.account_game_consumable_events)
            or (cabinet and not device.account_game_cabinet_events)
            or (creative_surge and not device.account_game_creative_surge_events)
            or (awards and not device.account_game_awards_events)
            or (quests and not device.account_game_quests_events)
            or (bank and not device.account_game_bank_events)
            or (weekly and not device.account_game_weekly_events)
            or (sessions and not device.account_game_sessions_events)
            or (specialization and not device.account_game_specialization_events)
            or (daily and not device.account_game_daily_events)
            or (creative and not device.account_game_creative_events)
            or (equipment and not device.account_game_equipment_events)
            or (item_effect and not device.account_game_item_effect_events)
            or (route_token and not device.account_game_route_token_events)
            or (legacy_buff and not device.account_game_legacy_buff_events)
            or (savings and not device.account_game_savings_events)
            or ((merge or reconcile) and not device.account_game_merge_events)
            or (reconcile and not device.account_game_reconcile_events)
            or (auto_freeze and not device.account_game_auto_freeze_events)
        )}
        missing = len(unsupported)
        if activity or streak_reward:
            missing += sum(
                device.device_id not in unsupported and (
                    not self._activity_reader(device) if activity else not device.account_game_streak_reward_events
                ) for device in devices
            )
        state = self._sync.user_state(session, user_id)
        if not devices or state is None or state.writer_transport_version != 3:
            return GameReadiness(False, missing)
        if missing and not unsupported and allow_activity_upgrade:
            # A queued v23 credit can precede the first v24 event. It can
            # resume only with the same protection as the newer format.
            if self._can_pin_activity(session, state, devices):
                return GameReadiness(True, 0, requires_activity=True)
        return GameReadiness(missing == 0, missing, requires_activity=activity)

    def declare_game_reader(self, session: Session, user_id: object, request) -> None:
        try:
            session.commit()
            with session.begin():
                self._sync.ensure_user_state(session, user_id, lock=True)
                device = self._registered_device(session, user_id, request.device_id)
                device.account_game_skill_events = request.account.skill_events
                device.account_game_consumable_events = request.account.consumable_events
                device.account_game_cabinet_events = request.account.cabinet_events
                device.account_game_creative_surge_events = request.account.creative_surge_events
                device.account_game_awards_events = request.account.awards_events
                device.account_game_quests_events = request.account.quests_events
                device.account_game_bank_events = request.account.bank_events
                device.account_game_weekly_events = request.account.weekly_events
                device.account_game_sessions_events = request.account.sessions_events
                device.account_game_specialization_events = request.account.specialization_events
                device.account_game_daily_events = request.account.daily_events
                device.account_game_creative_events = request.account.creative_events
                device.account_game_equipment_events = request.account.equipment_events
                device.account_game_item_effect_events = request.account.item_effect_events
                device.account_game_route_token_events = request.account.route_token_events
                device.account_game_legacy_buff_events = request.account.legacy_buff_events
                device.account_game_savings_events = request.account.savings_events
                device.account_game_merge_events = request.account.merge_events
                device.account_game_reconcile_events = request.account.reconcile_events
                device.account_game_auto_freeze_events = request.account.auto_freeze_events
                device.account_game_streak_reward_events = request.account.streak_reward_events
                device.account_game_activity_events = request.account.activity_events
                for domain in ('project', 'account'):
                    support = getattr(request, domain)
                    for field in ('frame_version', 'codec_version', 'reader_version', 'compression_zero'):
                        setattr(device, f'{domain}_game_{field}', getattr(support, field))
                device.last_seen_at = utc_now()
        except Exception:
            session.rollback()
            raise

    def cutover_to_v3(self, session: Session, user_id: object, expected_cutover_epoch: int, *,
                      initial_web_device_id: object | None = None) -> tuple[int, int]:
        try:
            session.commit()
            with session.begin():
                state = self._sync.ensure_user_state(session, user_id, lock=True)
                if initial_web_device_id is not None:
                    self._require_initial_web_setup(session, user_id, state, initial_web_device_id)
                if state.writer_transport_version == 3:
                    return 3, state.cutover_epoch
                self._require_transport_mode(state, 2)
                if initial_web_device_id is not None:
                    self._registered_device(session, user_id, initial_web_device_id)
                if state.cutover_epoch != expected_cutover_epoch:
                    raise SyncProtocolError('sync_transport_cutover_stale', 'Transport cutover epoch is stale.', 409)
                if state.cutover_epoch >= SYNC_MAX_WIRE_INTEGER:
                    raise SyncProtocolError('sync_transport_cutover_epoch_exhausted', 'Transport cutover epoch limit reached.', 409)
                not_ready = session.scalar(select(func.count()).select_from(SyncDevice).where(
                    SyncDevice.user_id == user_id, SyncDevice.reader_transport_version != 3,
                ))
                devices = session.scalar(select(func.count()).select_from(SyncDevice).where(SyncDevice.user_id == user_id))
                if not devices or not_ready:
                    raise SyncProtocolError('sync_transport_readers_not_ready', 'Registered devices must declare mode-3 reader support.', 409)
                if self._sync.has_v2_incompatible_history(session, user_id):
                    raise SyncProtocolError('sync_transport_cutover_blocked', 'Sync history is incompatible with mode 3.', 409)
                state.writer_transport_version = 3
                state.cutover_epoch += 1
                session.flush()
                return 3, state.cutover_epoch
        except Exception:
            session.rollback()
            raise

    def push(self, session: Session, user_id: object, device_id: object,
             events: list[SyncEventEnvelope], *, transport_version: int = 1,
             format_profile: int | None = None, producers: list[str | None] | None = None) -> tuple[list[SyncPushResult], int]:
        try:
            session.commit()
            with session.begin():
                # Match project reservation and encrypted writer lock order.
                session.scalar(select(User.id).where(User.id == user_id).with_for_update(key_share=True))
                state = self._sync.ensure_user_state(session, user_id, lock=True)
                device = self._registered_device(session, user_id, device_id)
                device.last_seen_at = utc_now()
                self._require_transport_mode(state, transport_version)
                results: list[SyncPushResult] = []
                if format_profile not in (None, BASELINE_PROFILE) or producers is not None and len(producers) != len(events):
                    raise SyncProtocolError('sync_profile_invalid', 'Invalid sync profile.', 422)
                blocked = blocked_sync_groups(session, user_id)
                seen: dict[object, SyncEventEnvelope] = {}
                for index, event in enumerate(events):
                    producer = producers[index] if producers is not None else None
                    prior = seen.get(event.event_id)
                    if prior is not None and prior != event:
                        raise SyncProtocolError('sync_event_id_conflict', 'Event ID was reused with different metadata.')
                    seen[event.event_id] = event
                    existing = self._sync.event(session, user_id, event.event_id)
                    if existing is not None:
                        if not self._same_event(existing, event, device_id):
                            raise SyncProtocolError('sync_event_id_conflict', 'Event ID was reused with different metadata.')
                        if (producer is not None and existing.producer_app_version is not None
                                and producer != existing.producer_app_version):
                            raise SyncProtocolError('sync_event_id_conflict', 'The event producer changed.')
                        results.append(SyncPushResult(event.event_id, existing.server_sequence, True))
                        continue
                    require_readable_groups(blocked, False)
                    # C8 validation applies only to a newly accepted event.
                    # An accepted retry remains confirmable after C8 disable.
                    project = self._projects.get(session, user_id, event.project_id)
                    if project is None:
                        raise SyncProtocolError('cloud_project_not_enabled', 'Cloud project is not enabled.')
                    if (project.bootstrap_state == 'initializing'
                            and project.bootstrap_device_id != device_id):
                        raise SyncProtocolError(
                            'cloud_project_bootstrap_origin_required',
                            'Only the bootstrap origin device may create events while initialization is in progress.',
                        )
                    if state.current_sequence >= SYNC_MAX_WIRE_INTEGER:
                        raise SyncProtocolError('sync_sequence_exhausted', 'Sync sequence limit reached.', 409)
                    state.current_sequence += 1
                    row = self._sync.add_event(
                        session, user_id=user_id, event_id=event.event_id, device_id=device_id,
                        producer_app_version=producer, format_profile=format_profile,
                        project_id=event.project_id, entity_id=event.entity_id,
                        entity_type=event.entity_type, operation=event.operation,
                        revision=event.revision, updated_at=event.updated_at,
                        deleted_at=event.deleted_at, server_sequence=state.current_sequence,
                    )
                    session.flush()
                    results.append(SyncPushResult(event.event_id, row.server_sequence, False))
                return results, state.current_sequence
        except Exception:
            session.rollback()
            raise

    @staticmethod
    def _same_encrypted_object(row, item: EncryptedSyncPushItem | V2EncryptedSyncPushItem) -> bool:
        envelope = item.object
        return (row.crypto_version == envelope.crypto_version and row.aad_version == envelope.aad_version
                and row.nonce == decode_canonical_base64url(envelope.nonce, expected_length=24)
                and row.ciphertext == decode_canonical_base64url(envelope.ciphertext, minimum_length=16))

    @staticmethod
    def _validate_encrypted_item(item: EncryptedSyncPushItem | V2EncryptedSyncPushItem, *, transport_version: int) -> None:
        from .schemas import AccountSyncEventEnvelope
        if isinstance(item.event, AccountSyncEventEnvelope):
            if transport_version != 3 or item.object.crypto_version != 2 or item.object.aad_version != 2:
                raise SyncProtocolError('encrypted_sync_version_unsupported', 'Unsupported account object version.', 422)
            return
        allowed_operations = ('upsert', 'delete', 'resolution', 'event') if transport_version == 3 else ('upsert', 'delete') if transport_version == 1 else ('upsert', 'delete', 'resolution')
        allowed_types = ('note', 'project_metadata', 'stage', 'stage_order', 'map', 'document', 'progress', 'project_game') if transport_version == 3 else ('note',)
        if (item.event.entity_type not in allowed_types or item.event.operation not in allowed_operations
                or (item.event.operation == 'event' and item.event.entity_type not in ('note', 'map', 'document', 'progress', 'project_game'))
                or (item.event.entity_type == 'map' and (item.event.operation != 'event'
                    or item.event.deleted_at is not None or not is_map_entity_id(item.event.entity_id)))
                or (item.event.entity_type in ('document', 'progress', 'project_game') and (item.event.operation != 'event' or item.event.deleted_at is not None))
                or (item.event.entity_type == 'project_game'
                    and not is_project_game_entity_id(item.event.entity_id, item.event.event_id))
                or (item.event.entity_type == 'project_metadata'
                    and item.event.entity_id != item.event.project_id)
                or (item.event.entity_type == 'stage' and item.event.operation not in ('upsert', 'delete'))
                or (item.event.entity_type == 'stage_order' and (item.event.entity_id != 'stage_order' or item.event.operation != 'upsert'))):
            raise SyncProtocolError('encrypted_sync_event_unsupported', 'Unsupported encrypted sync event.', 422)
        if item.object.crypto_version != 1 or item.object.aad_version != 1:
            raise SyncProtocolError('encrypted_sync_version_unsupported', 'Unsupported encrypted object version.', 422)

    @classmethod
    def _validate_encrypted_batch(cls, items: list[EncryptedSyncPushItem] | list[V2EncryptedSyncPushItem], *, transport_version: int = 1) -> None:
        total = 0
        for item in items:
            cls._validate_encrypted_item(item, transport_version=transport_version)
            total += len(decode_canonical_base64url(
                item.object.ciphertext, minimum_length=16,
                maximum_length=MAX_ENCRYPTED_SYNC_CIPHERTEXT_BYTES,
            ))
            if item.event.entity_type in ('project_game', 'account_game') and len(decode_canonical_base64url(item.object.ciphertext, minimum_length=16)) > 1024 * 1024 + 16:
                raise SyncProtocolError('encrypted_sync_object_too_large', 'Game encrypted object exceeds its size limit.', 413)
            if total > MAX_ENCRYPTED_SYNC_BATCH_CIPHERTEXT_BYTES:
                raise SyncProtocolError(
                    'encrypted_sync_batch_too_large', 'Encrypted sync batch exceeds ciphertext size limit.', 413,
                )

    def _check_web_stage(self, session: Session, user_id: object, state, items,
                         pin: tuple[int, int, object, object | None]) -> None:
        expected, epoch, metadata_id, order_id = pin
        stage, order = (item.event for item in items[:2])
        if state.cutover_epoch != epoch:
            raise SyncProtocolError('web_stage_snapshot_changed', 'Web stage snapshot changed.', 409)
        # A complete retry still goes through the normal byte-for-byte duplicate checks.
        existing = [self._sync.event(session, user_id, item.event.event_id) for item in items]
        if all(row is not None for row in existing):
            if [row.server_sequence for row in existing] != list(range(expected + 1, expected + len(items) + 1)):
                raise SyncProtocolError('web_stage_snapshot_changed', 'Web stage snapshot changed.', 409)
            return
        if any(row is not None for row in existing) or state.current_sequence != expected:
            raise SyncProtocolError('web_stage_snapshot_changed', 'Web stage snapshot changed.', 409)
        project = self._projects.get(session, user_id, stage.project_id)
        if project is None or project.bootstrap_state != 'active':
            raise SyncProtocolError('cloud_project_not_enabled', 'Cloud project is not active.', 409)
        history = select(SyncEvent).where(SyncEvent.user_id == user_id, SyncEvent.project_id == stage.project_id)
        def latest(entity_type: str, entity_id: str):
            return session.scalar(history.where(SyncEvent.entity_type == entity_type, SyncEvent.entity_id == entity_id)
                                  .order_by(SyncEvent.server_sequence.desc()).limit(1))

        metadata = latest('project_metadata', stage.project_id)
        previous_order = latest('stage_order', 'stage_order')
        if (metadata is None or metadata.operation != 'upsert' or metadata.event_id != metadata_id
                or (previous_order.event_id if previous_order else None) != order_id
                or order.revision != (previous_order.revision if previous_order else 0) + 1
                or latest('stage', stage.entity_id) is not None
                or len(items) == 3 and items[2].event.revision != metadata.revision + 1):
            raise SyncProtocolError('web_stage_parent_changed', 'Web stage parents changed.', 409)

    @staticmethod
    def _check_workspace_parent(session: Session, user_id: object, event: SyncEventEnvelope | V2SyncEventEnvelope,
                                parent_id: object | None, *, cursor: int | None = None, retained: bool = False,
                                require_history: bool = False) -> None:
        history = select(SyncEvent).where(
            SyncEvent.user_id == user_id, SyncEvent.project_id == event.project_id,
            SyncEvent.entity_type == event.entity_type,
        )
        if cursor is not None:
            history = history.where(SyncEvent.server_sequence <= cursor)
        latest = session.scalar(history.where(SyncEvent.entity_id == event.entity_id)
                                .order_by(SyncEvent.server_sequence.desc()).limit(1))
        if require_history and latest is None:
            raise SyncProtocolError('workspace_parent_changed', 'Missing stage history.', 409)
        if retained:
            # A keep_both decision has one real UUID and two output IDs. Only
            # the decrypting reader can authenticate the strategy and copy ID.
            # Permit the shared parent only on a copy's very first write.
            if latest is not None:
                raise SyncProtocolError('workspace_parent_changed', 'Workspace parent changed.', 409)
            readable = history.join(EncryptedObject, (EncryptedObject.user_id == SyncEvent.user_id)
                                    & (EncryptedObject.event_id == SyncEvent.event_id)).where(
                EncryptedObject.crypto_version == 1, EncryptedObject.aad_version == 1,
                func.octet_length(EncryptedObject.ciphertext) <= MAX_ENCRYPTED_SYNC_CIPHERTEXT_BYTES,
                SyncEvent.format_profile.is_(None) | (SyncEvent.format_profile == BASELINE_PROFILE),
            )
            latest = session.scalar(readable.where(
                SyncEvent.event_id == parent_id, SyncEvent.entity_id != event.entity_id,
                SyncEvent.operation.in_(('resolution', 'event')), SyncEvent.revision >= 2,
                SyncEvent.revision == event.revision - 1,
            ))
            if latest is None:
                raise SyncProtocolError('workspace_parent_changed', 'Workspace parent changed.', 409)
            # At the fork two events share a depth, even when the final tips
            # have different depths. The decision follows the deepest tip.
            prior = readable.where(
                SyncEvent.entity_id == latest.entity_id, SyncEvent.server_sequence < latest.server_sequence,
                SyncEvent.operation.in_(('upsert', 'event', 'resolution')), SyncEvent.revision < latest.revision,
            )
            depth, events, depths = session.execute(prior.with_only_columns(
                func.max(SyncEvent.revision), func.count(), func.count(func.distinct(SyncEvent.revision)),
            )).one()
            if depth != latest.revision - 1 or events <= depths:
                raise SyncProtocolError('workspace_parent_changed', 'Workspace parent changed.', 409)
        if (parent_id != (latest.event_id if latest else None)
                or event.revision != (latest.revision + 1 if latest else 1)):
            raise SyncProtocolError('workspace_parent_changed', 'Workspace parent changed.', 409)

    def push_encrypted(self, session: Session, user_id: object, device_id: object,
                       items: list[EncryptedSyncPushItem] | list[V2EncryptedSyncPushItem], *,
                       transport_version: int = 1, metadata_cover: bool = False,
                       format_profile: int | None = None, producers: list[str | None] | None = None,
                       accepts_delta: bool = False, accepts_activity: bool = False,
                       reward_parent: object | None = None, workspace_progress: bool = False, progress_parent: object | None = None,
                       workspace_cover: bool = False, material: bool = False, structure: bool = False, workspace_bootstrap: object | None = None,
                       order_parent: object | None = None,
                       note_parents: list[object] | None = None,
                       retained_notes: list[int] | None = None,
                       map_parents: list[object | None] | None = None,
                       workspace: tuple[int, int, object | None] | None = None,
                       web_progress: tuple[int, int, object] | None = None,
                       web_document: tuple[int, int, object | None] | None = None,
                       catalog_snapshot: tuple[int, int] | None = None,
                       web_game: tuple[int, int, object | None] | None = None,
                       skill_event: bool = False, consumable_event: bool = False, cabinet_event: bool = False, creative_surge_event: bool = False, awards_event: bool = False, quests_event: bool = False, bank_event: bool = False, weekly_event: bool = False, sessions_event: bool = False, specialization_event: bool = False, daily_event: bool = False, creative_event: bool = False, equipment_event: bool = False, item_effect_event: bool = False, route_token_event: bool = False, legacy_buff_event: bool = False, savings_event: bool = False, merge_event: bool = False, reconcile_event: bool = False, auto_freeze_event: bool = False, streak_reward_event: bool = False, activity_event: bool = False,
                       web_metadata: tuple[int, int, object | None, object | None] | None = None,
                       web_stage: tuple[int, int, object, object | None] | None = None) -> tuple[list[SyncPushResult], int]:
        try:
            from .schemas import AccountSyncEventEnvelope
            for item in items:
                if isinstance(item.event, AccountSyncEventEnvelope) and item.event.canonical_user_id != user_id:
                    raise SyncProtocolError('account_scope_rejected', 'Account scope does not match authenticated identity.', 403)
            self._validate_encrypted_batch(items, transport_version=transport_version)
            creating = workspace_bootstrap is not None
            if creating and (workspace is None or workspace[2] is not None or material or structure
                             or len(items) != (2 if workspace_progress else 1)
                             or items[0].event.entity_type != 'project_metadata'
                             or items[0].event.operation != 'upsert' or items[0].event.revision != 1
                             or items[0].event.entity_id != items[0].event.project_id):
                raise SyncProtocolError('workspace_scope_invalid', 'Expected a project bootstrap.', 422)
            # Each map in the combined drawing keeps its own revision and parent.
            # The ordinary workspace transaction pins the snapshot and reader gates.
            batch_parents = note_parents if note_parents is not None else map_parents
            if note_parents is not None and (
                    map_parents is not None or not any(row.event.entity_type == 'note' for row in items)
                    or any(row.event.revision < 2 for row in items)):
                raise SyncProtocolError('workspace_scope_invalid', 'Expected existing note owners.', 422)
            allowed_owners = ('note', 'map') if note_parents is not None else ('map',)
            if batch_parents is not None:
                if (not material or not workspace or workspace[2] is not None or structure or workspace_progress
                        or not 2 <= len(items) <= 100 or len(batch_parents) != len(items)
                        or any(row.event.entity_type not in allowed_owners or row.event.operation != 'event'
                               or row.event.project_id != items[0].event.project_id for row in items)
                        or len({row.event.entity_id for row in items}) != len(items)):
                    raise SyncProtocolError('workspace_scope_invalid', 'Invalid material batch.', 422)
            elif material and (workspace is None or len(items) != 1
                             or items[0].event.entity_type not in ('document', 'map', 'note')
                             or items[0].event.operation != 'event'):
                raise SyncProtocolError('workspace_scope_invalid', 'Expected one encrypted material.', 422)
            retained = set(retained_notes or ())
            if retained_notes is not None:
                if (not material or workspace is None or format_profile != BASELINE_PROFILE
                        or not retained or retained_notes != sorted(retained)
                        or any(not 0 <= i < len(items) or items[i].event.entity_type != 'note' for i in retained)):
                    raise SyncProtocolError('workspace_scope_invalid', 'Invalid retained note indices.', 422)
                parents = {note_parents[i] if note_parents is not None else workspace[2] for i in retained}
                if None in parents or len(parents) != len(retained):
                    raise SyncProtocolError('workspace_scope_invalid', 'Invalid retained note parents.', 422)
            # A scoped progress event can stand alone or follow a stage edit.
            # Validate the structural prefix separately, then lock and commit the
            # original batch together, including all reader and retry checks.
            edit_items = items
            completion = bool(reward_parent and structure)
            if completion:
                # A completion references an existing progress tip. Its only
                # structural write is the status edit of that same owner.
                if (not workspace_progress or not progress_parent or material or creating or not workspace
                        or not workspace[2] or order_parent or len(items) not in (3, 4)
                        or items[-1].event.entity_type != 'account_game'):
                    raise SyncProtocolError('workspace_scope_invalid', 'Invalid completion batch.', 422)
                target = items[0].event
                progress_owner = 'project' if target.entity_type == 'project_metadata' else f'stage:{target.entity_id}'
                if (target.entity_type not in ('project_metadata', 'stage') or target.revision < 2
                        or any(a.event.entity_type != 'project_game' or a.event.project_id != target.project_id
                               or a.event.operation != 'event'
                               or a.event.entity_id != f'game:{progress_owner}:{a.event.event_id}' for a in items[1:-1])
                        or (len(items) == 4 and items[1].event.revision != 1)
                        or items[-2].event.revision < 2):
                    raise SyncProtocolError('workspace_scope_invalid', 'Invalid completion scope.', 422)
                credits = 1
                edit_items = items[:1]
            elif reward_parent:
                # The account cursor serializes the whole batch. A first writing
                # action may require both progress and project game genesis.
                if (not workspace_progress or structure or material or creating or not workspace or workspace[2] is not None
                        or not 3 <= len(items) <= 6 or items[-1].event.entity_type != 'account_game'):
                    raise SyncProtocolError('workspace_scope_invalid', 'Invalid reward batch.', 422)
                split = 2 if items[1].event.entity_type == 'progress' else 1
                # The optional second account event extends the writing credit
                # with its same-day streak. Both must commit with their source.
                credits = 2 if items[-2].event.entity_type == 'account_game' else 1
                facts, actions = items[:split], items[split:-credits]
                target = facts[0].event
                # A staged project's own plan may own the one writing action.
                # All actions in the batch still belong to one owner and project.
                game_owner = target.entity_id
                if (activity_event and target.entity_id.startswith('stage:') and actions
                        and actions[-1].event.entity_id == f'game:project:{actions[-1].event.event_id}'):
                    game_owner = 'project'
                if (target.entity_type != 'progress' or target.operation != 'event'
                        or (target.revision == 1) != (progress_parent is None)
                        or not (target.entity_id == 'project' or (target.entity_id.startswith('stage:') and len(target.entity_id) > 6))
                        or (split == 2 and (target.revision != 1 or facts[1].event.revision != 2
                            or facts[1].event.project_id != target.project_id or facts[1].event.entity_id != target.entity_id))
                        or len(actions) not in (1, 2)
                        or any(a.event.entity_type != 'project_game' or a.event.project_id != target.project_id
                               or a.event.operation != 'event'
                               or a.event.entity_id != f'game:{game_owner}:{a.event.event_id}' for a in actions)):
                    raise SyncProtocolError('workspace_scope_invalid', 'Invalid reward scope.', 422)
                edit_items = []
            elif workspace_progress:
                if not workspace or material or not items:
                    raise SyncProtocolError('workspace_scope_invalid', 'Invalid progress scope.', 422)
                progress = items[-1].event
                edit_items = items[:-1]
                if (progress.entity_type != 'progress' or progress.operation != 'event'
                        or (progress.revision == 1) != (progress_parent is None)
                        or not (progress.entity_id == 'project' or
                                (progress.entity_id.startswith('stage:') and len(progress.entity_id) > 6))
                        or (structure or creating) != bool(edit_items) or (not structure and workspace[2] is not None)):
                    raise SyncProtocolError('workspace_scope_invalid', 'Expected a scoped progress event.', 422)
                if creating and (progress.project_id != edit_items[0].event.project_id
                                 or progress.entity_id != 'project' or progress.revision != 1):
                    raise SyncProtocolError('workspace_scope_invalid', 'Expected project opening balance.', 422)
                if structure and progress.entity_id == 'project':
                    if (len(edit_items) != 1 or edit_items[0].event.entity_type != 'project_metadata'
                            or edit_items[0].event.revision < 2 or edit_items[0].event.project_id != progress.project_id):
                        raise SyncProtocolError('workspace_scope_invalid', 'Expected matching project edit.', 422)
                elif structure:
                    stages = [row.event for row in edit_items if row.event.entity_type == 'stage']
                    if (len(stages) != 1 or progress.project_id != stages[0].project_id
                            or progress.entity_id != 'stage:' + stages[0].entity_id
                            or (stages[0].revision == 1 and progress_parent is not None)):
                        raise SyncProtocolError('workspace_scope_invalid', 'Progress must belong to this stage.', 422)
            # The first stage also enables stages in the encrypted project settings.
            first_stage = (structure and len(edit_items) == 3
                           and [row.event.entity_type for row in edit_items] == ['project_metadata', 'stage', 'stage_order']
                           and edit_items[1].event.revision == 1
                           and (edit_items[2].event.revision == 1) == (order_parent is None)
                           and all(row.event.project_id == edit_items[0].event.project_id for row in edit_items[1:]))
            if workspace_cover and (not structure or not edit_items or edit_items[0].event.entity_type != 'project_metadata'):
                raise SyncProtocolError('workspace_scope_invalid', 'Expected project metadata with cover.', 422)
            if order_parent is not None and not first_stage:
                raise SyncProtocolError('workspace_scope_invalid', 'Unexpected order parent.', 422)
            if structure and (workspace is None or material or not edit_items or any(
                    (item.event.entity_type not in ('stage', 'stage_order') and not (
                        (len(edit_items) == 1 or first_stage) and item.event.entity_type == 'project_metadata'
                        and item.event.revision > 1 and item.event.entity_id == item.event.project_id))
                    or item.event.operation != 'upsert'
                    for item in edit_items)):
                raise SyncProtocolError('workspace_scope_invalid', 'Expected a stage or project edit.', 422)
            if workspace is not None:
                standalone_progress = workspace_progress and not edit_items
                if (transport_version != 3 or metadata_cover or web_progress is not None
                        or not (batch_parents is not None or first_stage or standalone_progress or len(edit_items) in (1, 2))):
                    raise SyncProtocolError('workspace_scope_invalid', 'Expected one workspace edit.', 422)
            creates_stage = False
            if workspace is not None and edit_items and batch_parents is None:
                event = edit_items[0].event
                creates_stage = event.entity_type == 'stage' and event.revision == 1
                if creates_stage != (len(edit_items) == 2) or (creates_stage and (
                        edit_items[1].event.entity_type != 'stage_order' or edit_items[1].event.project_id != event.project_id)):
                    raise SyncProtocolError('workspace_scope_invalid', 'A new stage requires its order.', 422)
                if (event.entity_type, event.operation) not in {
                    ('document', 'event'), ('map', 'event'), ('note', 'event'),
                    ('project_metadata', 'upsert'), ('stage', 'upsert'), ('stage_order', 'upsert'),
                }:
                    raise SyncProtocolError('workspace_scope_invalid', 'Unsupported workspace event.', 422)
            if web_progress is not None and (transport_version != 3 or metadata_cover or len(items) != 1
                                             or items[0].event.entity_type != 'progress'):
                raise SyncProtocolError('web_progress_scope_invalid', 'Web Progress accepts one Progress event.', 422)
            if sum(scope is not None for scope in (catalog_snapshot, web_progress, web_game, web_document, web_metadata, web_stage, workspace)) > 1:
                raise SyncProtocolError('web_write_scope_invalid', 'Web write scopes cannot be combined.', 422)
            if catalog_snapshot is not None:
                owners = {(item.event.entity_type, item.event.entity_id) for item in items}
                if (transport_version != 3 or len(owners) != len(items) or metadata_cover or material or structure
                        or any(not isinstance(item.event, AccountSyncEventEnvelope)
                               or item.event.entity_type not in ('folder', 'folder_order', 'folder_membership', 'project_order')
                               or (item.event.entity_type.endswith('_order') and (
                                   item.event.entity_id != item.event.entity_type or item.event.operation != 'upsert'))
                               for item in items)):
                    raise SyncProtocolError('catalog_scope_invalid', 'Invalid catalog batch.', 422)
            if web_game is not None and (transport_version != 3 or metadata_cover or web_progress is not None
                                        or len(items) != 1 or items[0].event.entity_type != 'account_game'):
                raise SyncProtocolError('web_game_scope_invalid', 'Web Game accepts one account Game event.', 422)
            if web_document is not None and (transport_version != 3 or metadata_cover or web_progress is not None
                                             or len(items) != 1 or items[0].event.entity_type != 'document'):
                raise SyncProtocolError('web_document_scope_invalid', 'Web texts accept one Document event.', 422)
            if web_metadata is not None and (transport_version != 3 or metadata_cover or web_document is not None
                                             or web_progress is not None or len(items) != 1
                                             or items[0].event.entity_type != 'project_metadata'
                                             or items[0].event.operation != 'upsert'):
                raise SyncProtocolError('web_metadata_scope_invalid', 'Web projects accept one Metadata update.', 422)
            if web_stage is not None:
                events = [item.event for item in items]
                types = [event.entity_type for event in events]
                if (transport_version != 3 or metadata_cover
                        or types not in (['stage', 'stage_order'], ['stage', 'stage_order', 'project_metadata'])
                        or any(event.project_id != events[0].project_id or event.operation != 'upsert'
                               for event in events) or events[0].revision != 1):
                    raise SyncProtocolError('web_stage_scope_invalid', 'Web stages accept one Stage and its order.', 422)
            session.commit()
            with session.begin():
                # Match project reservation lock order. A Web author receives no pull/ACK rights.
                storage = StorageBudget(session, user_id)
                state = self._sync.ensure_user_state(session, user_id, lock=True)
                if format_profile not in (None, BASELINE_PROFILE) or producers is not None and len(producers) != len(items):
                    raise SyncProtocolError('sync_profile_invalid', 'Invalid sync profile.', 422)
                blocked = blocked_sync_groups(session, user_id)
                device = None
                # Scoped Web writes do not enroll a reader, grant pull/ACK,
                # or change the device set that the ordinary gates protect.
                if (not material and not structure and not creating and not workspace_progress
                        and all(scope is None for scope in (catalog_snapshot, web_progress, web_game, web_document, web_metadata, web_stage))):
                    device = self._registered_device(session, user_id, device_id)
                    device.last_seen_at = utc_now()
                if workspace_cover and not self.cover_gate(session, user_id)[0]:
                    raise SyncProtocolError('cover_readers_not_ready', 'All registered devices must support metadata-v2 covers.', 409)
                if metadata_cover and (transport_version != 3 or any(item.event.entity_type != 'project_metadata' for item in items)
                                       or not self.cover_gate(session, user_id)[0]):
                    raise SyncProtocolError('cover_readers_not_ready', 'All registered devices must support metadata-v2 covers.', 409)
                # A mode-3 reader keeps the frozen Note-v2 writer endpoint.
                # Its request schema admits Notes only; metadata uses v3.
                if not (transport_version == 2 and state.writer_transport_version == 3):
                    self._require_transport_mode(state, transport_version)
                pin_activity = False
                if activity_event or any(item.event.entity_type in ('project_game', 'account_game') for item in items):
                    gate = self.game_gate(
                        session, user_id, skills=skill_event, consumables=consumable_event, cabinet=cabinet_event,
                        creative_surge=creative_surge_event, awards=awards_event, quests=quests_event, bank=bank_event,
                        weekly=weekly_event, sessions=sessions_event, specialization=specialization_event,
                        daily=daily_event, creative=creative_event, equipment=equipment_event,
                        item_effect=item_effect_event, route_token=route_token_event, legacy_buff=legacy_buff_event,
                        savings=savings_event, merge=merge_event, reconcile=reconcile_event, auto_freeze=auto_freeze_event,
                        streak_reward=streak_reward_event, activity=activity_event,
                        allow_activity_upgrade=accepts_activity and format_profile == BASELINE_PROFILE,
                    )
                    if not gate.ready:
                        raise SyncProtocolError('game_readers_not_ready', 'Registered devices must support both Game readers and their dependencies.', 409)
                    pin_activity = gate.requires_activity
                if any(item.event.entity_type in ('document', 'progress', 'project_game') for item in items) and not self.document_gate(session, user_id)[0]:
                    raise SyncProtocolError('document_readers_not_ready', 'Registered devices must support document readers.', 409)
                if any(item.event.entity_type == 'progress' for item in items) and not self.progress_gate(session, user_id)[0]:
                    raise SyncProtocolError('progress_readers_not_ready', 'Registered devices must support progress readers.', 409)
                if any(item.event.entity_type == 'map' for item in items) and not self.map_gate(session, user_id)[0]:
                    raise SyncProtocolError('map_readers_not_ready', 'Registered devices must support map readers.', 409)
                if any(item.event.entity_type == 'note' and item.event.operation == 'event' for item in items):
                    if not self.content_note_gate(session, user_id)[0]:
                        raise SyncProtocolError('content_note_readers_not_ready', 'Registered devices must support Note readers.', 409)
                if creating and not (self.stage_write_ready(session, user_id)
                                     and self.document_gate(session, user_id)[0]
                                     and self.map_gate(session, user_id)[0]
                                     and self.content_note_gate(session, user_id)[0]):
                    raise SyncProtocolError('workspace_readers_not_ready', 'Registered readers are not ready.', 409)
                if structure and not self.stage_write_ready(session, user_id):
                    raise SyncProtocolError('stage_readers_not_ready', 'Stage readers are unavailable.', 409)
                if workspace is not None:
                    existing_count = sum(self._sync.event(session, user_id, item.event.event_id) is not None
                                         for item in items)
                    if 0 < existing_count < len(items):
                        raise SyncProtocolError('workspace_partial_retry', 'Incomplete workspace retry.', 409)
                    if not existing_count and (state.current_sequence, state.cutover_epoch) != workspace[:2]:
                        raise SyncProtocolError('workspace_snapshot_changed', 'Workspace snapshot changed.', 409)
                    if creating:
                        project_id = items[0].event.project_id
                        existing = self._projects.get(session, user_id, project_id, lock=True)
                        if existing_count:
                            if (existing is None or existing.bootstrap_id != workspace_bootstrap
                                    or existing.bootstrap_device_id != device_id or existing.bootstrap_state != 'active'
                                    or existing.initial_max_server_sequence != workspace[0] + 1):
                                raise SyncProtocolError('workspace_parent_changed', 'Bootstrap changed.', 409)
                        else:
                            projects = self._projects.list(session, user_id)
                            if existing or any(row.bootstrap_id == workspace_bootstrap for row in projects):
                                raise SyncProtocolError('workspace_parent_changed', 'Bootstrap already exists.', 409)
                            if self._sync.project_event_stats(session, user_id, project_id)[0]:
                                raise SyncProtocolError('workspace_parent_changed', 'Project history exists.', 409)
                            if len(projects) >= self._project_limit(session, user_id):
                                raise SyncProtocolError('cloud_project_limit_reached', 'Project limit reached.', 409)
                            project = self._projects.add(session, user_id, project_id)
                            project.bootstrap_id = workspace_bootstrap
                            project.bootstrap_device_id = device_id
                            project.bootstrap_state = 'active'
                            project.initial_event_count = 1
                            project.initial_max_server_sequence = state.current_sequence + 1
                            project.bootstrap_completed_at = utc_now()
                            session.flush()
                if catalog_snapshot is not None:
                    duplicates = sum(self._sync.event(session, user_id, item.event.event_id) is not None for item in items)
                    if duplicates not in (0, len(items)) or (not duplicates and
                            (state.current_sequence, state.cutover_epoch) != catalog_snapshot):
                        raise SyncProtocolError('catalog_snapshot_changed', 'Catalog snapshot changed.', 409)
                    if not duplicates:
                        for item in items:
                            event = item.event
                            prior = session.scalar(select(SyncEvent).where(
                                SyncEvent.user_id == user_id, SyncEvent.project_id.is_(None),
                                SyncEvent.entity_type == event.entity_type, SyncEvent.entity_id == event.entity_id,
                            ).order_by(SyncEvent.server_sequence.desc()).limit(1))
                            if event.revision != (prior.revision + 1 if prior else 1):
                                raise SyncProtocolError('catalog_parent_changed', 'Catalog revision changed.', 409)
                            if event.entity_type == 'folder_membership':
                                owner = self._projects.get(session, user_id, event.entity_id)
                                if not owner or owner.bootstrap_state != 'active':
                                    raise SyncProtocolError('catalog_owner_missing', 'Project unavailable.', 409)
                if web_stage is not None:
                    self._check_web_stage(session, user_id, state, items, web_stage)
                pinned = workspace or catalog_snapshot or web_progress or web_game or web_document or web_metadata
                results: list[SyncPushResult] = []
                for index, item in enumerate(items):
                    event = item.event
                    producer = producers[index] if producers is not None else None
                    existing = self._sync.event(session, user_id, event.event_id)
                    if existing is not None:
                        if not self._same_event(existing, event, device_id):
                            raise SyncProtocolError('sync_event_id_conflict', 'Event ID was reused with different metadata.')
                        # The account may have advanced since the original Web
                        # batch. Its epoch and order must still match the receipt.
                        if pinned is not None and (state.cutover_epoch != pinned[1]
                                                   or existing.server_sequence != pinned[0] + index + 1):
                            raise SyncProtocolError('sync_event_id_conflict', 'Event does not match the pinned batch.')
                        object_row = self._sync.encrypted_object(session, user_id, event.event_id)
                        if object_row is None:
                            raise SyncProtocolError('encrypted_sync_event_incomplete', 'Historical sync event has no encrypted object.')
                        if not self._same_encrypted_object(object_row, item):
                            raise SyncProtocolError('sync_event_id_conflict', 'Event ID was reused with different encrypted object.')
                        if (producer is not None and existing.producer_app_version is not None
                                and producer != existing.producer_app_version):
                            raise SyncProtocolError('sync_event_id_conflict', 'The event producer changed.')
                        if workspace is not None and (event.entity_type == 'note' or retained):
                            # Recheck the marker against the original prefix, even
                            # if the receipt is retried after more writes.
                            parent_id = note_parents[index] if note_parents is not None else workspace[2]
                            self._check_workspace_parent(session, user_id, event, parent_id,
                                                         cursor=workspace[0], retained=index in retained)
                        results.append(SyncPushResult(event.event_id, existing.server_sequence, True))
                        continue
                    require_compatible_write(blocked, event.entity_type,
                                             format_profile if state.writer_transport_version == 3 else None)
                    if device is not None:
                        self.require_compression_reader(state, device)
                    # Returning a receipt for old bytes cannot upgrade the account.
                    if pin_activity:
                        state.activity_required = True
                    # The 6.2 writer did not send Accept on push. Keep this
                    # path only for the existing declared readers. A new
                    # profile must additionally attest the current executable.
                    if state.activity_required and not (activity_event or accepts_activity):
                        raise SyncProtocolError('game_reader_required', 'This history requires an activity reader.', 409)
                    if state.document_delta_v1_required or state.activity_required:
                        if state.document_delta_v1_required and format_profile is not None and not accepts_delta:
                            raise SyncProtocolError('document_delta_reader_required', 'A delta reader is required.')
                        if device is not None:
                            self._require_history_reader(state, device, accepts_delta or format_profile is None,
                                                         accepts_activity=activity_event or accepts_activity)
                    project = self._projects.get(session, user_id, event.project_id) if event.project_id is not None else None
                    # Exact retries above remain valid receipts. A new project event
                    # must not advance any owner (including a paired reward) on pause.
                    if project is not None and str(device_id) in project.web_paused_devices:
                        raise SyncProtocolError('project_sync_paused', 'Project sync is paused on this device.', 409)
                    if web_metadata is not None and web_metadata[3] is not None:
                        expected, epoch, _, bootstrap_id = web_metadata
                        if state.current_sequence != expected or state.cutover_epoch != epoch:
                            raise SyncProtocolError('web_metadata_snapshot_changed', 'Web project snapshot changed.', 409)
                        if project is not None or event.operation != 'upsert' or event.revision != 1:
                            raise SyncProtocolError('web_metadata_scope_invalid', 'Invalid project creation.', 409)
                        limit = self._project_limit(session, user_id)
                        if self._projects.count(session, user_id) >= limit:
                            raise SyncProtocolError('cloud_project_limit_reached', 'Cloud project limit reached.', 409)
                        if session.scalar(select(CloudProject).where(
                            CloudProject.user_id == user_id, CloudProject.bootstrap_id == bootstrap_id,
                        )) is not None:
                            raise SyncProtocolError('web_metadata_scope_invalid', 'Bootstrap ID already exists.', 409)
                        project = self._projects.add(session, user_id, event.project_id)
                        project.bootstrap_id = bootstrap_id
                        project.bootstrap_device_id = device_id
                        project.bootstrap_state = 'active'
                        project.bootstrap_completed_at = utc_now()
                        project.initial_event_count = 1
                        project.initial_max_server_sequence = state.current_sequence + 1
                        session.flush()
                    if event.project_id is not None and project is None:
                        raise SyncProtocolError('cloud_project_not_enabled', 'Cloud project is not enabled.')
                    if reward_parent and event.entity_type == 'account_game':
                        latest = session.scalar(select(SyncEvent).where(
                            SyncEvent.user_id == user_id, SyncEvent.entity_type == 'account_game',
                        ).order_by(SyncEvent.server_sequence.desc()).limit(1))
                        parent = items[-2].event.event_id if credits == 2 and item is items[-1] else reward_parent
                        if not latest or latest.event_id != parent or event.revision != latest.revision + 1:
                            raise SyncProtocolError('web_game_parent_changed', 'Game parent changed.', 409)
                    elif reward_parent and event.entity_type == 'project_game':
                        latest = session.scalar(select(SyncEvent).where(
                            SyncEvent.user_id == user_id, SyncEvent.project_id == event.project_id,
                            SyncEvent.entity_type == 'project_game',
                            func.left(SyncEvent.entity_id, func.length(SyncEvent.entity_id) - 36) == event.entity_id[:-36],
                        ).order_by(SyncEvent.server_sequence.desc()).limit(1))
                        if event.revision != (latest.revision + 1 if latest else 1):
                            raise SyncProtocolError('web_game_parent_changed', 'Game revision changed.', 409)
                    elif workspace is not None:
                        # A stage creation and its order share one snapshot. The
                        # supplied parent in that case belongs to the order.
                        parent_id = None if creates_stage and event.entity_type == 'stage' else workspace[2]
                        if batch_parents is not None:
                            parent_id = batch_parents[index]
                        if project is None or project.bootstrap_state != 'active':
                            raise SyncProtocolError('cloud_project_not_enabled', 'Cloud project is not active.', 409)
                        if completion:
                            tip = session.scalar(select(SyncEvent.event_id).where(
                                SyncEvent.user_id == user_id, SyncEvent.project_id == event.project_id,
                                SyncEvent.entity_type == 'progress', SyncEvent.entity_id == progress_owner,
                            ).order_by(SyncEvent.server_sequence.desc()).limit(1))
                            if tip != progress_parent:
                                raise SyncProtocolError('workspace_parent_changed', 'Progress parent changed.', 409)
                        if structure and event.entity_type == 'project_metadata':
                            genesis = session.scalar(select(SyncEvent).where(
                                SyncEvent.user_id == user_id, SyncEvent.project_id == event.project_id,
                            ).order_by(SyncEvent.server_sequence).limit(1))
                            # Desktop reserves an empty project before its origin device
                            # publishes Metadata. Allow only a single edit of that lineage.
                            native_edit = ((len(items) == 1 or completion) and project.initial_event_count == 0
                                           and project.initial_max_server_sequence == 0
                                           and device_id != project.bootstrap_device_id)
                            web_origin = (genesis is not None and project.initial_event_count == 1
                                          and project.initial_max_server_sequence == genesis.server_sequence)
                            if (not genesis or not (native_edit or web_origin)
                                    or genesis.entity_type != 'project_metadata' or genesis.revision != 1
                                    or genesis.entity_id != event.entity_id or genesis.operation != 'upsert'
                                    or genesis.device_id != project.bootstrap_device_id):
                                raise SyncProtocolError('workspace_parent_changed', 'Missing project bootstrap.', 409)
                        if first_stage and event.entity_type != 'project_metadata':
                            parent_id = order_parent if event.entity_type == 'stage_order' else None
                        if workspace_progress and event.entity_type == 'progress':
                            parent_id = items[0].event.event_id if reward_parent and item is items[1] else progress_parent
                            if not structure:
                                is_project = event.entity_id == 'project'
                                owner = session.scalar(select(SyncEvent).where(
                                    SyncEvent.user_id == user_id, SyncEvent.project_id == event.project_id,
                                    SyncEvent.entity_type == ('project_metadata' if is_project else 'stage'),
                                    SyncEvent.entity_id == (event.project_id if is_project else event.entity_id[6:]),
                                ).order_by(SyncEvent.server_sequence.desc()).limit(1))
                                if not owner or owner.operation == 'delete':
                                    raise SyncProtocolError('workspace_parent_changed', 'Missing progress owner.', 409)
                        self._check_workspace_parent(
                            session, user_id, event, parent_id, cursor=workspace[0] if retained else None,
                            retained=index in retained,
                            require_history=structure and event.entity_type != 'progress' and not first_stage
                            and (event.entity_type != 'stage' or not creates_stage),
                        )
                    if web_metadata is not None and web_metadata[3] is None:
                        expected, epoch, parent_id, _ = web_metadata
                        if state.current_sequence != expected or state.cutover_epoch != epoch:
                            raise SyncProtocolError('web_metadata_snapshot_changed', 'Web project snapshot changed.', 409)
                        if project is None or project.bootstrap_state != 'active':
                            raise SyncProtocolError('cloud_project_not_enabled', 'Cloud project is not active.', 409)
                        latest = session.scalar(select(SyncEvent).where(
                            SyncEvent.user_id == user_id, SyncEvent.project_id == event.project_id,
                            SyncEvent.entity_type == 'project_metadata',
                        ).order_by(SyncEvent.server_sequence.desc()).limit(1))
                        if latest is None or latest.event_id != parent_id or latest.revision + 1 != event.revision:
                            raise SyncProtocolError('web_metadata_parent_changed', 'Web project parent changed.', 409)
                    if web_progress is not None:
                        expected, epoch, parent_id = web_progress
                        if state.current_sequence != expected or state.cutover_epoch != epoch:
                            raise SyncProtocolError('web_progress_snapshot_changed', 'Web Progress snapshot changed.', 409)
                        if project is None or project.bootstrap_state != 'active':
                            raise SyncProtocolError('cloud_project_not_enabled', 'Cloud project is not active.', 409)
                        latest = session.scalar(select(SyncEvent).where(
                            SyncEvent.user_id == user_id,
                            SyncEvent.project_id == event.project_id,
                            SyncEvent.entity_type == 'progress',
                            SyncEvent.entity_id == event.entity_id,
                        ).order_by(SyncEvent.server_sequence.desc()).limit(1))
                        if latest is None or latest.event_id != parent_id or latest.revision + 1 != event.revision:
                            raise SyncProtocolError('web_progress_parent_changed', 'Web Progress parent changed.', 409)
                    if web_game is not None:
                        expected, epoch, parent_id = web_game
                        if state.current_sequence != expected or state.cutover_epoch != epoch:
                            raise SyncProtocolError('web_game_snapshot_changed', 'Web Game snapshot changed.', 409)
                        latest = session.scalar(select(SyncEvent).where(
                            SyncEvent.user_id == user_id,
                            SyncEvent.project_id.is_(None),
                            SyncEvent.entity_type == 'account_game',
                        ).order_by(SyncEvent.revision.desc(), SyncEvent.server_sequence.desc()).limit(1))
                        if (parent_id is None and (latest is not None or event.revision != 1
                                                   or event.entity_id != f'game:{event.event_id}'
                                                   or event.operation != 'upsert' or event.deleted_at is not None)
                                or parent_id is not None and (latest is None or latest.event_id != parent_id
                                                              or latest.revision + 1 != event.revision)):
                            raise SyncProtocolError('web_game_parent_changed', 'Web Game parent changed.', 409)
                    if web_document is not None:
                        expected, epoch, parent_id = web_document
                        if state.current_sequence != expected or state.cutover_epoch != epoch:
                            raise SyncProtocolError('web_document_snapshot_changed', 'Web text snapshot changed.', 409)
                        if project is None or project.bootstrap_state != 'active':
                            raise SyncProtocolError('cloud_project_not_enabled', 'Cloud project is not active.', 409)
                        history = select(SyncEvent).where(
                            SyncEvent.user_id == user_id,
                            SyncEvent.project_id == event.project_id,
                            SyncEvent.entity_type == 'document',
                            SyncEvent.entity_id == event.entity_id,
                        )
                        latest = session.scalar(history.order_by(SyncEvent.server_sequence.desc()).limit(1))
                        max_revision = session.scalar(history.with_only_columns(func.max(SyncEvent.revision))) or 0
                        if (event.revision != max_revision + 1
                                or (latest.event_id if latest is not None else None) != parent_id):
                            raise SyncProtocolError('web_document_parent_changed', 'Web text parent changed.', 409)
                    if (project is not None and project.bootstrap_state == 'initializing'
                            and project.bootstrap_device_id != device_id):
                        raise SyncProtocolError(
                            'cloud_project_bootstrap_origin_required',
                            'Only the bootstrap origin device may create events while initialization is in progress.',
                        )
                    # Check only new, authorized objects. One allowance covers the
                    # whole transaction, including new items in mixed retry batches.
                    nonce = decode_canonical_base64url(item.object.nonce, expected_length=24)
                    ciphertext = decode_canonical_base64url(item.object.ciphertext, minimum_length=16)
                    storage.charge(len(nonce) + len(ciphertext), event=event)
                    if state.current_sequence >= SYNC_MAX_WIRE_INTEGER:
                        raise SyncProtocolError('sync_sequence_exhausted', 'Sync sequence limit reached.', 409)
                    state.current_sequence += 1
                    row = self._sync.add_event(
                        session, user_id=user_id, event_id=event.event_id, device_id=device_id,
                        producer_app_version=producer, format_profile=format_profile,
                        project_id=event.project_id, entity_id=event.entity_id,
                        entity_type=event.entity_type, operation=event.operation,
                        revision=event.revision, updated_at=event.updated_at,
                        deleted_at=event.deleted_at, server_sequence=state.current_sequence,
                    )
                    # C13's composite FK is intentionally schema-only: the
                    # ORM models have no relationship that would order these
                    # inserts for us.  Flush the metadata event first, while
                    # keeping both inserts in this one transaction.
                    session.flush()
                    self._sync.add_encrypted_object(
                        session, user_id=user_id, event_id=event.event_id,
                        crypto_version=item.object.crypto_version, aad_version=item.object.aad_version,
                        nonce=nonce, ciphertext=ciphertext,
                    )
                    session.flush()
                    results.append(SyncPushResult(event.event_id, row.server_sequence, False))
                return results, state.current_sequence
        except Exception:
            session.rollback()
            raise

    def pull(self, session: Session, user_id: object, device_id: object, since: int, limit: int, *, transport_version: int = 1):
        device = self._sync.get_device(session, user_id, device_id)
        if device is None:
            raise SyncProtocolError('sync_device_not_registered', 'Sync device is not registered.')
        state = self._sync.ensure_user_state(session, user_id)
        self.require_compression_reader(state, device)
        self._require_transport_mode(state, transport_version)
        if since > state.current_sequence:
            raise SyncProtocolError('sync_cursor_invalid', 'Cursor is beyond the current server sequence.', 422)
        events = self._sync.pull(session, user_id, since, limit)
        has_more = len(events) > limit
        visible = events[:limit]
        next_cursor = visible[-1].server_sequence if visible else since
        high_water = state.current_sequence
        if next_cursor > state.current_sequence:
            session.refresh(state)
            self._require_transport_mode(state, transport_version)
        if (next_cursor > state.current_sequence or not has_more and next_cursor < high_water
                or any(event.server_sequence != since + i for i, event in enumerate(visible, 1))):
            raise SyncProtocolError('sync_event_incomplete', 'History has a gap.')
        require_readable_groups(blocked_sync_groups(session, user_id), False)
        return visible, next_cursor, has_more or next_cursor < state.current_sequence, state.current_sequence

    @staticmethod
    def _encrypted_pull_inconsistent() -> SyncProtocolError:
        return SyncProtocolError(
            'encrypted_sync_pull_inconsistent',
            'Encrypted sync pull changed during materialization.',
            409,
        )

    @classmethod
    def _validate_materialized_encrypted_prefix(cls, descriptors: list[EncryptedPullDescriptor], rows) -> None:
        if len(rows) != len(descriptors):
            raise cls._encrypted_pull_inconsistent()
        ciphertext_total = 0
        for descriptor, row in zip(descriptors, rows, strict=True):
            event, encrypted, object_row_version = row
            if (event.user_id != descriptor.user_id or event.event_id != descriptor.event_id
                    or event.device_id != descriptor.device_id or event.project_id != descriptor.project_id
                    or event.entity_id != descriptor.entity_id or event.entity_type != descriptor.entity_type
                    or event.operation != descriptor.operation or event.revision != descriptor.revision
                    or event.updated_at != descriptor.updated_at or event.deleted_at != descriptor.deleted_at
                    or event.format_profile != descriptor.format_profile
                    or event.producer_app_version != descriptor.producer_app_version
                    or event.server_sequence != descriptor.server_sequence):
                raise cls._encrypted_pull_inconsistent()
            expected_object = descriptor.object_event_id is not None
            if (expected_object != (encrypted is not None)
                    or expected_object != (object_row_version is not None)):
                raise cls._encrypted_pull_inconsistent()
            if encrypted is None:
                continue
            actual_size = len(encrypted.ciphertext)
            if (encrypted.event_id != descriptor.object_event_id
                    or object_row_version != descriptor.object_row_version
                    or encrypted.crypto_version != descriptor.crypto_version
                    or encrypted.aad_version != descriptor.aad_version
                    or encrypted.nonce != descriptor.nonce
                    or actual_size != descriptor.ciphertext_size
                    or actual_size > MAX_ENCRYPTED_SYNC_CIPHERTEXT_BYTES):
                raise cls._encrypted_pull_inconsistent()
            ciphertext_total += actual_size
            if ciphertext_total > MAX_ENCRYPTED_SYNC_BATCH_CIPHERTEXT_BYTES:
                raise cls._encrypted_pull_inconsistent()

    def _require_v3_readers(self, session: Session, user_id: object, device: SyncDevice) -> None:
        if not self.content_note_reader_ready(device):
            emitted = session.scalar(select(SyncEvent.event_id).where(
                SyncEvent.user_id == user_id, SyncEvent.entity_type == 'note', SyncEvent.operation == 'event').limit(1))
            if emitted is not None:
                raise SyncProtocolError('content_note_reader_required', 'This device must support Note readers.', 409)
        if not self.map_reader_ready(device):
            emitted = session.scalar(select(SyncEvent.event_id).where(
                SyncEvent.user_id == user_id, SyncEvent.entity_type == 'map').limit(1))
            if emitted is not None:
                raise SyncProtocolError('map_reader_required', 'This device must support map readers.', 409)
        if not self.document_reader_ready(device):
            emitted = session.scalar(select(SyncEvent.event_id).where(
                SyncEvent.user_id == user_id, SyncEvent.entity_type == 'document').limit(1))
            if emitted is not None:
                raise SyncProtocolError('document_reader_required', 'This device must support document readers.', 409)
        if not self.progress_reader_ready(device):
            emitted = session.scalar(select(SyncEvent.event_id).where(
                SyncEvent.user_id == user_id, SyncEvent.entity_type == 'progress').limit(1))
            if emitted is not None:
                raise SyncProtocolError('progress_reader_required', 'This device must support progress readers.', 409)
        if not self.game_reader_ready(device):
            emitted = session.scalar(select(SyncEvent.event_id).where(
                SyncEvent.user_id == user_id, SyncEvent.entity_type.in_(('account_game', 'project_game'))).limit(1))
            if emitted is not None:
                raise SyncProtocolError('game_reader_required', 'This device must support Game readers.', 409)

    def pull_encrypted(self, session: Session, user_id: object, device_id: object, since: int, limit: int, *,
                       transport_version: int = 1, accepts_delta: bool = False, accepts_activity: bool = False, selective: bool = False):
        device = self._sync.get_device(session, user_id, device_id)
        if device is None:
            raise SyncProtocolError('sync_device_not_registered', 'Sync device is not registered.')
        state = self._sync.ensure_user_state(session, user_id)
        self.require_compression_reader(state, device)
        self._require_transport_mode(state, transport_version)
        self._require_history_reader(state, device, accepts_delta, accepts_activity)
        high_water = state.current_sequence
        if since > high_water:
            raise SyncProtocolError('sync_cursor_invalid', 'Cursor is beyond the current server sequence.', 422)
        if transport_version == 3:
            self._require_v3_readers(session, user_id, device)
        if selective and transport_version == 3:
            visible, next_cursor, has_more = self._materialize_encrypted_page(
                session, user_id, since, limit, selective=True)
        else:
            visible, next_cursor, has_more = self._materialize_encrypted_page(session, user_id, since, limit)
        # Reader declarations and sticky format requirements can change even
        # without an append. Re-read both in one snapshot before emitting v3.
        if transport_version == 3 or next_cursor > high_water:
            current = session.execute(select(SyncUserState, SyncDevice).join(
                SyncDevice, SyncDevice.user_id == SyncUserState.user_id,
            ).where(SyncUserState.user_id == user_id, SyncDevice.device_id == device_id)
                .execution_options(populate_existing=True)).one_or_none()
            if current is None:
                raise SyncProtocolError('sync_device_not_registered', 'Sync device is not registered.')
            state, device = current
            self._require_transport_mode(state, transport_version)
            self.require_compression_reader(state, device)
            self._require_history_reader(state, device, accepts_delta, accepts_activity)
            if transport_version == 3:
                self._require_v3_readers(session, user_id, device)
        if (next_cursor > state.current_sequence or not has_more and next_cursor < high_water
                or any(event.server_sequence != since + i for i, (event, _) in enumerate(visible, 1))):
            raise SyncProtocolError('encrypted_sync_event_incomplete', 'History has a gap.')
        if not selective or transport_version != 3:
            require_readable_groups(blocked_sync_groups(session, user_id), False)
        if transport_version < 3 and any(obj is not None and (obj.crypto_version, obj.aad_version) != (1, 1)
                                         for _, obj in visible):
            raise SyncProtocolError('encrypted_sync_event_incomplete', 'Unsupported project envelope.')
        return visible, next_cursor, has_more or next_cursor < state.current_sequence, state.current_sequence

    def _materialize_encrypted_page(self, session: Session, user_id: object, since: int, limit: int, *,
                                    selective: bool = False):
        """Materialize one opaque page after the caller has enforced its access policy.

        This helper does not authorize reads or modify device capabilities. The
        existing pull entry point performs all gates before invoking it.
        """
        descriptors = self._sync.pull_encrypted_descriptors(session, user_id, since, limit)
        # A deferred slot has no wire payload. Exclude its bytes before both
        # the size checks and the ciphertext query, including earlier revisions
        # of its group. The route checks the groups again before serialization.
        blocked = blocked_sync_groups(session, user_id)
        require_readable_groups(blocked, selective)
        deferred = []
        selected_descriptors: list[EncryptedPullDescriptor] = []
        ciphertext_total = 0
        stopped_for_size = False
        for row in descriptors[:limit]:
            if SYNC_GROUPS.get(row[0].entity_type) in blocked:
                deferred.append((row[0], None))
                continue
            descriptor = EncryptedPullDescriptor.from_row(row)
            if descriptor.object_event_id is not None and (
                    descriptor.ciphertext_size is None or descriptor.object_row_version is None):
                raise self._encrypted_pull_inconsistent()
            ciphertext_size = descriptor.ciphertext_size if descriptor.object_event_id is not None else 0
            if ciphertext_size is not None and ciphertext_size > MAX_ENCRYPTED_SYNC_CIPHERTEXT_BYTES:
                if not selected_descriptors and not deferred:
                    raise SyncProtocolError(
                        'encrypted_sync_object_too_large', 'Encrypted sync object exceeds size limit.', 413,
                    )
                stopped_for_size = True
                break
            if ciphertext_size is not None and ciphertext_total + ciphertext_size > MAX_ENCRYPTED_SYNC_BATCH_CIPHERTEXT_BYTES:
                stopped_for_size = True
                break
            ciphertext_total += ciphertext_size or 0
            selected_descriptors.append(descriptor)
        selected_event_ids = [descriptor.event_id for descriptor in selected_descriptors]
        materialized = self._sync.pull_encrypted_objects(session, user_id, selected_event_ids)
        self._validate_materialized_encrypted_prefix(selected_descriptors, materialized)
        visible = [(row[0], row[1]) for row in materialized]
        if deferred:
            visible.extend(deferred)
            visible.sort(key=lambda pair: pair[0].server_sequence)
        has_more = stopped_for_size or len(descriptors) > len(visible)
        next_cursor = visible[-1][0].server_sequence if visible else since
        return visible, next_cursor, has_more

    def pull_encrypted_v2(self, session: Session, user_id: object, device_id: object, since: int, limit: int):
        rows, next_cursor, has_more, high_water = self.pull_encrypted(
            session, user_id, device_id, since, limit, transport_version=2,
        )
        # V2 has no safe representation for legacy metadata-only/future events.
        # Refuse before emitting a partial page or advancing a client cursor.
        for event, encrypted in rows:
            if (encrypted is None or event.entity_type != 'note'
                    or event.operation not in ('upsert', 'delete', 'resolution')):
                raise SyncProtocolError(
                    'encrypted_sync_event_incomplete',
                    'V2 encrypted pull encountered an event without a supported opaque object.',
                    409,
                )
        return rows, next_cursor, has_more, high_water

    def pull_encrypted_v3(self, session: Session, user_id: object, device_id: object, since: int, limit: int, *,
                          accepts_delta: bool = False, accepts_activity: bool = False, selective: bool = False):
        rows, next_cursor, has_more, high_water = self.pull_encrypted(
            session, user_id, device_id, since, limit, transport_version=3, accepts_delta=accepts_delta,
            accepts_activity=accepts_activity, selective=selective,
        )
        if not selective:
            self._validate_v3_encrypted_rows(rows)
        return rows, next_cursor, has_more, high_water

    @staticmethod
    def _validate_v3_encrypted_rows(rows) -> None:
        from .schemas import ACCOUNT_ENTITY_TYPES
        for event, encrypted in rows:
            if event.project_id is None:
                if event.entity_type not in ACCOUNT_ENTITY_TYPES or event.operation not in ('upsert', 'delete') or encrypted is None or encrypted.crypto_version != 2 or encrypted.aad_version != 2:
                    raise SyncProtocolError('encrypted_sync_event_incomplete', 'Invalid account object.', 409)
                continue
            if (encrypted is None or (encrypted.crypto_version, encrypted.aad_version) != (1, 1)
                    or event.entity_type not in ('note', 'project_metadata', 'stage', 'stage_order', 'map', 'document', 'progress', 'project_game')
                    or event.operation not in ('upsert', 'delete', 'resolution', 'event')
                    or (event.operation == 'event' and event.entity_type not in ('note', 'map', 'document', 'progress', 'project_game'))
                    or (event.entity_type == 'map' and (event.operation != 'event'
                        or event.deleted_at is not None or not is_map_entity_id(event.entity_id)))
                    or (event.entity_type in ('document', 'progress', 'project_game') and (event.operation != 'event' or event.deleted_at is not None))
                    or (event.entity_type == 'project_game' and not is_project_game_entity_id(event.entity_id, event.event_id))
                    or (event.entity_type == 'project_metadata' and event.entity_id != event.project_id)
                    or (event.entity_type == 'stage' and event.operation not in ('upsert', 'delete'))
                    or (event.entity_type == 'stage_order' and (event.entity_id != 'stage_order' or event.operation != 'upsert'))):
                raise SyncProtocolError(
                    'encrypted_sync_event_incomplete',
                    'V3 encrypted pull encountered an event without a supported opaque object.', 409,
                )

    def ack(self, session: Session, user_id: object, device_id: object, cursor: int, *,
            transport_version: int = 1, accepts_delta: bool = False, accepts_activity: bool = False, selective: bool = False) -> int:
        try:
            session.commit()
            with session.begin():
                state = self._sync.ensure_user_state(session, user_id, lock=True)
                device = self._registered_device(session, user_id, device_id)
                self.require_compression_reader(state, device)
                self._require_transport_mode(state, transport_version)
                self._require_history_reader(state, device, accepts_delta, accepts_activity)
                if cursor > state.current_sequence:
                    raise SyncProtocolError('sync_cursor_invalid', 'Cursor is beyond the current server sequence.', 422)
                if cursor > device.last_ack_sequence:
                    # The only ACK accepted by v3 is still the contiguous
                    # proven prefix, even when newer groups were delivered.
                    blocked = blocked_sync_groups(session, user_id)
                    require_readable_groups(blocked, transport_version == 3 and selective)
                    if blocked and session.scalar(select(SyncEvent.event_id).where(
                            SyncEvent.user_id == user_id, SyncEvent.server_sequence > device.last_ack_sequence,
                            SyncEvent.server_sequence <= cursor,
                            SyncEvent.entity_type.in_([k for k, v in SYNC_GROUPS.items() if v in blocked])
                    ).limit(1)) is not None:
                        raise SyncProtocolError('sync_group_unsupported', 'Cannot acknowledge deferred history.')
                    if transport_version == 3:
                        self._require_v3_readers(session, user_id, device)
                    # Check only the newly acknowledged prefix. V1 permits
                    # metadata-only rows. V2 and v3 require readable objects.
                    coverage = select(func.count()).select_from(SyncEvent).where(
                        SyncEvent.user_id == user_id, SyncEvent.server_sequence > device.last_ack_sequence,
                        SyncEvent.server_sequence <= cursor,
                    )
                    if transport_version >= 2:
                        coverage = coverage.join(
                            EncryptedObject, (EncryptedObject.user_id == SyncEvent.user_id)
                            & (EncryptedObject.event_id == SyncEvent.event_id)
                        ).where(
                            EncryptedObject.crypto_version == EncryptedObject.aad_version,
                            func.octet_length(EncryptedObject.ciphertext) <= MAX_ENCRYPTED_SYNC_CIPHERTEXT_BYTES,
                            ((SyncEvent.project_id.is_(None) & (EncryptedObject.crypto_version == 2))
                             | (SyncEvent.project_id.is_not(None) & (EncryptedObject.crypto_version == 1))),
                        )
                    if transport_version == 2:
                        coverage = coverage.where(SyncEvent.entity_type == 'note',
                                                  SyncEvent.operation.in_(('upsert', 'delete', 'resolution')))
                    if session.scalar(coverage) != cursor - device.last_ack_sequence:
                        raise SyncProtocolError('encrypted_sync_event_incomplete', 'Incomplete ACK range.')
                    device.last_ack_sequence = cursor
                # A reader still catching up must not look dormant between pages.
                if transport_version == 3:
                    device.last_seen_at = utc_now()
                return device.last_ack_sequence
        except Exception:
            session.rollback()
            raise


class AccountService:
    """Creation primitive for C3 registration; C2 exposes no registration route."""

    def __init__(self, passwords: PasswordService | None = None) -> None:
        self._passwords = passwords or _DEFAULT_PASSWORDS
        self._users = UserRepository()

    def create_user(self, session: Session, *, username: str, email: str, password: str,
                    role: str = 'user', status: str = 'pending') -> User:
        return self._users.create(session, username=username, email=email,
                                  password_hash=self._passwords.hash(password),
                                  role=role, status=status)


class RegistrationService:
    """C4 public sign-up policy; delivery happens after its committed transaction."""

    def __init__(self, tokens: TokenService, passwords: PasswordService | None = None,
                 now_provider=utc_now) -> None:
        self._tokens = tokens
        self._passwords = passwords or _DEFAULT_PASSWORDS
        self._now = now_provider
        self._users = UserRepository()
        self._settings = RegistrationSettingsRepository()
        self._reserved_usernames = ReservedUsernameRepository()

    def public_policy(self, session: Session) -> RegistrationSettings:
        settings = self._settings.get(session)
        if settings is None:
            raise RuntimeError('Registration settings are unavailable.')
        return settings

    def register(self, session: Session, *, username: str, email: str, password: str,
                 email_delivery_available: bool) -> RegistrationResult:
        # CLOSED and unavailable production registration are public policy
        # outcomes, so reject them before creating an avoidable Argon2 DoS
        # surface. This read is deliberately not the authoritative decision:
        # the locked re-check below governs creation if policy changes while
        # Argon2 is running.
        settings = self.public_policy(session)
        if settings.mode == 'closed':
            return RegistrationResult('registration_closed')
        if not email_delivery_available:
            raise RegistrationUnavailableError()

        # Preserve C2's public password-validation contract while avoiding
        # Argon2 work for a known policy-rejected username.
        self._passwords.validate_new_password(password)
        if self._reserved_usernames.is_reserved(session, username):
            return RegistrationResult('username_reserved')
        session.commit()

        # Preserve C2 password cost for accepted and duplicate requests without
        # holding the shared policy lock through Argon2 work.
        password_hash = self._passwords.hash(password)
        try:
            with session.begin():
                settings = self._settings.get(session, lock=True)
                if settings is None:
                    raise RegistrationUnavailableError()
                if settings.mode == 'closed':
                    return RegistrationResult('registration_closed')
                if not email_delivery_available:
                    raise RegistrationUnavailableError()
                # The authoritative claim happens after Argon2 and is shared
                # with C7 reservation management. Never hold it during hashing.
                lock_username_namespace(session, username)
                if self._reserved_usernames.is_reserved(session, username):
                    return RegistrationResult('username_reserved')
                # Both identifiers work at login. Preserve existing legacy aliases,
                # but never let a new claim obscure a different user's sign-in.
                if session.scalar(select(User.id).where(
                        (User.email_normalized == normalize_username(username)) |
                        (User.username_normalized == normalize_email(email))).limit(1)) is not None:
                    return RegistrationResult('registration_request_accepted')
                token_id, raw_token, token_hash = self._tokens.issue_email_verification_token()
                now = self._now()
                user = self._users.create(
                    session, username=username, email=email, password_hash=password_hash,
                    role='user', status='pending', registration_mode_at_signup=settings.mode,
                )
                session.flush()
                session.add(EmailVerificationToken(
                    id=token_id, user_id=user.id, token_hash=token_hash,
                    email_normalized=user.email_normalized, created_at=now,
                    expires_at=now + EMAIL_VERIFICATION_TOKEN_LIFETIME,
                ))
                recipient = user.email
            return RegistrationResult('registration_request_accepted', recipient, raw_token)
        except IntegrityError:
            session.rollback()
            return RegistrationResult('registration_request_accepted')

    def issue_public_verification(self, session: Session, email: str) -> tuple[str, str] | None:
        """Issue only for an eligible C4 registrant under the existing C3 lock/throttle."""
        return AccountEmailService(self._tokens, self._passwords, self._now).issue_verification_for_public_email(
            session, email,
        )


class AuthenticationService:
    def __init__(self, token_service: TokenService, passwords: PasswordService | None = None) -> None:
        self._tokens = token_service
        self._passwords = passwords or _DEFAULT_PASSWORDS
        self._users = UserRepository()
        self._auth = AuthRepository()

    def login(self, session: Session, *, username: str, password: str, admin_mode: bool = False,
              browser: bool = False) -> IssuedTokens:
        user = self._users.get_for_login(session, username)
        if user is None:
            self._passwords.verify_dummy(password)
            raise AuthenticationError()
        checked_hash = user.password_hash
        valid, updated_hash = self._passwords.verify(password, checked_hash)
        if not valid:
            raise AuthenticationError()
        # Serialize first enrollment, promotion and password resets after hashing.
        user = session.scalar(select(User).where(User.id == user.id).with_for_update()
                              .execution_options(populate_existing=True))
        if user is None or checked_hash != user.password_hash:
            raise AuthenticationError()
        if user.status == 'blocked':
            raise AccountBlockedError()
        if user.status != 'active' or (admin_mode and user.role != 'admin'):
            raise AuthenticationError()
        if updated_hash is not None:
            user.password_hash = updated_hash
        if admin_mode:
            start_login_totp(session, user, self._tokens, admin_mode=admin_mode, browser=browser)
        return self._login_session(session, user, admin_mode=False, verified=False)

    def finish_totp(self, session: Session, *, challenge: str, code: str, browser: bool) -> IssuedTokens:
        user, admin_mode = verify_login_totp(session, self._tokens, challenge, code, browser=browser)
        return self._login_session(session, user, admin_mode=admin_mode, verified=True)

    def _login_session(self, session: Session, user: User, *, admin_mode: bool, verified: bool) -> IssuedTokens:
        if admin_mode and (user.role != 'admin' or not verified):
            raise AuthenticationError()
        now = utc_now()
        auth_session = AuthSession(user_id=user.id, admin_mode=admin_mode, totp_verified=verified,
                                   expires_at=now + SESSION_LIFETIME, last_used_at=now)
        session.add(auth_session)
        session.flush()
        issued, raw_refresh_token = self._issue_refresh(session, auth_session, now)
        session.commit()
        return self._issued(user, auth_session, raw_refresh_token)

    def refresh(self, session: Session, raw_token: str, *, workspace_only: bool = False) -> IssuedTokens:
        parsed = self._tokens.parse_refresh_token(raw_token)
        if parsed is None:
            raise AuthenticationError()
        token_id, secret = parsed
        try:
            replay_detected = False
            result: IssuedTokens | None = None
            with session.begin():
                # Logout, blocking and promotion lock the session before its
                # refresh tokens. Rotation must use the same order.
                session_id = select(AuthRefreshToken.session_id).where(
                    AuthRefreshToken.id == token_id).scalar_subquery()
                auth_session = self._auth.get_session(session, session_id, lock=True)
                if auth_session is None:
                    raise AuthenticationError()
                refresh = self._auth.get_refresh_token(session, token_id, lock=True)
                if (refresh is None or refresh.session_id != auth_session.id
                        or not self._tokens.verify_refresh_secret(secret, refresh.token_hash)):
                    raise AuthenticationError()
                now = utc_now()
                # Any previously consumed token signals replay, even if a prior
                # rotation already revoked it. Locking serializes concurrent use.
                if refresh.used_at is not None or refresh.replaced_by_id is not None:
                    self._revoke_session(session, auth_session, now)
                    replay_detected = True
                else:
                    user = self._users.get_by_id(session, auth_session.user_id)
                    if (user is None or not session_is_active(user, auth_session, now)
                            or (workspace_only and auth_session.admin_mode)
                            or refresh.revoked_at is not None or refresh.expires_at <= now):
                        raise AuthenticationError()
                    refresh.used_at = now
                    refresh.revoked_at = now
                    if not auth_session.admin_mode:
                        auth_session.last_used_at = now
                    replacement, raw_refresh_token = self._issue_refresh(session, auth_session, now)
                    refresh.replaced_by_id = replacement.id
                    session.flush()
                    result = self._issued(user, auth_session, raw_refresh_token)
            if replay_detected or result is None:
                raise AuthenticationError()
            return result
        except AuthenticationError:
            session.rollback()
            raise

    def logout(self, session: Session, auth_session: AuthSession) -> None:
        now = utc_now()
        try:
            locked = self._auth.get_session(session, auth_session.id, lock=True)
            if locked is not None:
                self._revoke_session(session, locked, now)
            session.commit()
        except Exception:
            session.rollback()
            raise

    def _issue_refresh(self, session: Session, auth_session: AuthSession, now: datetime) -> tuple[AuthRefreshToken, str]:
        token_id, raw_token, token_hash = self._tokens.issue_refresh_token()
        token = AuthRefreshToken(id=token_id, session_id=auth_session.id, token_hash=token_hash,
                                 expires_at=auth_session.expires_at)
        session.add(token)
        session.flush()
        return token, raw_token

    def _issued(self, user: User, auth_session: AuthSession, raw_token: str) -> IssuedTokens:
        return IssuedTokens(access_token=self._tokens.issue_access_token(user.id, auth_session.id),
                            refresh_token=raw_token)

    def _revoke_session(self, session: Session, auth_session: AuthSession, now: datetime) -> None:
        if auth_session.revoked_at is None:
            auth_session.revoked_at = now
        self._auth.revoke_active_tokens(session, auth_session.id, now)


class AdminService:
    """Small C7 administration service over the existing C2--C6 authority."""

    def __init__(self, *, admin: AuthenticatedUser) -> None:
        self._admin = admin
        self._users = UserRepository()
        self._settings = RegistrationSettingsRepository()
        self._limits = GlobalLimitsRepository()
        self._overrides = UserLimitOverridesRepository()
        self._reserved = ReservedUsernameRepository()

    @contextmanager
    def _authorized(self, session: Session, level: int, *, owner_only: bool = False):
        session.commit()
        with session.begin():
            yield require_access(session, self._admin, level, owner_only=owner_only, lock=True)

    @staticmethod
    def _require_capacity(session: Session, settings: RegistrationSettings) -> None:
        active_count = session.scalar(select(func.count()).select_from(User).where(User.status == 'active')) or 0
        if settings.max_users is not None and active_count >= settings.max_users:
            raise AdminOperationError('user_capacity_reached', 'User capacity has been reached.')

    def approve(self, session: Session, user_id: object) -> User:
        try:
            with self._authorized(session, 3) as actor:
                user = locked_target(session, actor, user_id)
                if user.status == 'active':
                    return user
                if user.status not in {'pending', 'rejected'}:
                    raise AdminOperationError('invalid_user_status', 'User cannot be approved in this state.')
                if not user.email_verified:
                    raise AdminOperationError('email_not_verified', 'Email must be verified before activation.')
                settings = self._settings.get(session, lock=True)
                if settings is None:
                    raise AdminOperationError('registration_unavailable', 'Registration settings are unavailable.', 503)
                self._require_capacity(session, settings)
                user.status = 'active'
                return user
        except AdminOperationError:
            session.rollback()
            raise

    def reject(self, session: Session, user_id: object) -> User:
        try:
            with self._authorized(session, 3) as actor:
                user = locked_target(session, actor, user_id)
                if user.status == 'rejected':
                    return user
                if user.status != 'pending':
                    raise AdminOperationError('invalid_user_status', 'Only pending users can be rejected.')
                user.status = 'rejected'
                return user
        except AdminOperationError:
            session.rollback()
            raise

    def block(self, session: Session, user_id: object) -> User:
        try:
            with self._authorized(session, 3) as actor:
                user = locked_target(session, actor, user_id)
                if user.status == 'blocked':
                    return user
                if user.status != 'active':
                    raise AdminOperationError('invalid_user_status', 'Only active users can be blocked.')
                user.status = 'blocked'
                invalidate_access(session, user, revoke_invites=user.role == 'admin')
                return user
        except AdminOperationError:
            session.rollback()
            raise

    def unblock(self, session: Session, user_id: object) -> User:
        try:
            with self._authorized(session, 3) as actor:
                user = locked_target(session, actor, user_id)
                if user.status == 'active':
                    return user
                if user.status != 'blocked':
                    raise AdminOperationError('invalid_user_status', 'Only blocked users can be unblocked.')
                if not user.email_verified:
                    raise AdminOperationError('email_not_verified', 'Email must be verified before activation.')
                settings = self._settings.get(session, lock=True)
                if settings is None:
                    raise AdminOperationError('registration_unavailable', 'Registration settings are unavailable.', 503)
                self._require_capacity(session, settings)
                user.status = 'active'
                return user
        except AdminOperationError:
            session.rollback()
            raise

    def revoke_sessions(self, session: Session, user_id: object) -> tuple[int, int]:
        try:
            with self._authorized(session, 3) as actor:
                user = locked_target(session, actor, user_id)
                return invalidate_access(session, user)
        except AdminOperationError:
            session.rollback()
            raise

    def update_registration(self, session: Session, *, mode: str | None, max_users: int | None | object,
                            owner_authorized: bool = False) -> RegistrationSettings:
        if mode is not None and (not owner_authorized or mode not in {'open', 'approval', 'closed'}):
            raise AdminOperationError('owner_required', 'Only the owner can change registration.', 403)
        with self._authorized(session, 2, owner_only=mode is not None):
            settings = self._settings.get(session, lock=True)
            if settings is None:
                raise AdminOperationError('registration_unavailable', 'Registration settings are unavailable.', 503)
            if mode is not None:
                settings.mode = mode
            if max_users is not _UNSET:
                settings.max_users = max_users
            return settings

    def update_global_limits(self, session: Session, max_cloud_projects: int) -> GlobalLimits:
        with self._authorized(session, 2):
            limits = self._limits.get(session, lock=True)
            if limits is None:
                raise AdminOperationError('limits_unavailable', 'Limits are unavailable.', 503)
            limits.max_cloud_projects = max_cloud_projects
            return limits

    def update_storage_quota(self, session: Session, value: int) -> None:
        with self._authorized(session, 2):
            limits = self._limits.get(session, lock=True)
            if limits is None:
                raise AdminOperationError('limits_unavailable', 'Limits are unavailable.', 503)
            limits.storage_quota_bytes = value

    def update_storage_override(self, session: Session, user_id: object, value: int | None) -> AdminUserStorageResponse:
        with self._authorized(session, 2) as actor:
            user = locked_target(session, actor, user_id, limit_only=True)
            if self._limits.get(session, lock=True) is None:
                raise AdminOperationError('limits_unavailable', 'Limits are unavailable.', 503)
            row = self._overrides.get(session, user.id)
            if row is not None:
                if value is None and row.max_cloud_projects_override is None:
                    self._overrides.clear(session, user.id)
                else:
                    row.storage_quota_bytes_override = value
            elif value is not None:
                session.add(UserLimitOverrides(user_id=user.id, storage_quota_bytes_override=value))
            session.flush()
            return account_storage(session, [user.id])[user.id]

    def update_override(self, session: Session, user_id: object, value: int | None) -> tuple[int | None, int]:
        try:
            with self._authorized(session, 2) as actor:
                user = locked_target(session, actor, user_id, limit_only=True)
                limits = self._limits.get(session, lock=True)
                if limits is None:
                    raise AdminOperationError('limits_unavailable', 'Limits are unavailable.', 503)
                row = self._overrides.get(session, user.id)
                if value is None:
                    if row is not None and row.storage_quota_bytes_override is not None:
                        row.max_cloud_projects_override = None
                    else:
                        self._overrides.clear(session, user.id)
                    return None, limits.max_cloud_projects
                if row is None:
                    session.add(UserLimitOverrides(user_id=user.id, max_cloud_projects_override=value))
                else:
                    row.max_cloud_projects_override = value
                return value, value
        except AdminOperationError:
            session.rollback()
            raise

    def add_reserved_username(self, session: Session, username: str) -> ReservedUsername:
        normalized = normalize_username(username)
        try:
            with self._authorized(session, 3, owner_only=True):
                if not normalized or not username.isprintable() or len(normalized) > 128:
                    raise AdminOperationError('username_invalid', 'Invalid username.', 422)
                lock_username_namespace(session, normalized)
                existing = session.get(ReservedUsername, normalized)
                if existing is not None:
                    return existing
                if self._users.get_by_normalized_username(session, normalized) is not None:
                    raise AdminOperationError('username_in_use', 'Username is already in use.')
                row = self._reserved.add(session, normalized)
                session.flush()
                return row
        except AdminOperationError:
            session.rollback()
            raise

    def remove_reserved_username(self, session: Session, username: str) -> bool:
        normalized = normalize_username(username)
        with self._authorized(session, 3, owner_only=True):
            if not normalized or '\x00' in normalized:
                raise AdminOperationError('username_invalid', 'Invalid username.', 422)
            lock_username_namespace(session, normalized)
            return self._reserved.remove(session, normalized)


_UNSET = object()


class AccountEmailService:
    """C3 token issuance/consumption. Email delivery stays outside DB transactions."""
    ISSUE_LIMIT = 5

    def __init__(self, tokens: TokenService, passwords: PasswordService | None = None,
                 now_provider=utc_now) -> None:
        self._tokens = tokens
        self._passwords = passwords or _DEFAULT_PASSWORDS
        self._now = now_provider

    def issue_verification(self, session: Session, user: User) -> str | None:
        now = self._now()
        user_id = user.id
        # Authentication dependencies may already have opened a read transaction.
        session.commit()
        token_id, raw, token_hash = self._tokens.issue_email_verification_token()
        with session.begin():
            locked_user = session.scalar(select(User).where(User.id == user_id).with_for_update())
            if locked_user is None or locked_user.email_verified:
                return None
            if self._is_throttled(session, EmailVerificationToken, locked_user.id, now):
                return None
            session.execute(update(EmailVerificationToken).where(
                EmailVerificationToken.user_id == locked_user.id,
                EmailVerificationToken.email_normalized == locked_user.email_normalized,
                EmailVerificationToken.used_at.is_(None), EmailVerificationToken.revoked_at.is_(None),
            ).values(revoked_at=now))
            session.add(EmailVerificationToken(id=token_id, user_id=locked_user.id, token_hash=token_hash,
                email_normalized=locked_user.email_normalized,
                created_at=now, expires_at=now + EMAIL_VERIFICATION_TOKEN_LIFETIME))
        return raw

    def issue_verification_for_public_email(self, session: Session, email: str) -> tuple[str, str] | None:
        if '\x00' in email:
            return None
        normalized = normalize_email(email)
        now = self._now()
        session.commit()
        token_id, raw, token_hash = self._tokens.issue_email_verification_token()
        try:
            with session.begin():
                user = session.scalar(select(User).where(User.email_normalized == normalized).with_for_update())
                if (user is None or user.registration_mode_at_signup not in {'open', 'approval'}
                        or user.status != 'pending' or user.email_verified):
                    return None
                if self._is_throttled(session, EmailVerificationToken, user.id, now):
                    return None
                session.execute(update(EmailVerificationToken).where(
                    EmailVerificationToken.user_id == user.id,
                    EmailVerificationToken.email_normalized == user.email_normalized,
                    EmailVerificationToken.used_at.is_(None), EmailVerificationToken.revoked_at.is_(None),
                ).values(revoked_at=now))
                session.add(EmailVerificationToken(
                    id=token_id, user_id=user.id, token_hash=token_hash,
                    email_normalized=user.email_normalized, created_at=now,
                    expires_at=now + EMAIL_VERIFICATION_TOKEN_LIFETIME,
                ))
                recipient = user.email
            return recipient, raw
        except Exception:
            session.rollback()
            raise

    def issue_password_reset(self, session: Session, email: str) -> tuple[str, str] | None:
        if '\x00' in email:
            return None
        normalized = normalize_email(email)
        now = self._now()
        session.commit()
        token_id, raw, token_hash = self._tokens.issue_password_reset_token()
        try:
            with session.begin():
                user = session.scalar(select(User).where(
                    User.email_normalized == normalized).with_for_update())
                if user is None or user.status != 'active':
                    return None
                if self._is_throttled(session, PasswordResetToken, user.id, now):
                    return None
                user_id, email = user.id, user.email
                session.execute(update(PasswordResetToken).where(
                    PasswordResetToken.user_id == user_id, PasswordResetToken.used_at.is_(None),
                    PasswordResetToken.revoked_at.is_(None),
                ).values(revoked_at=now))
                session.add(PasswordResetToken(id=token_id, user_id=user_id, token_hash=token_hash,
                    created_at=now, expires_at=now + PASSWORD_RESET_TOKEN_LIFETIME))
            return email, raw
        except Exception:
            session.rollback()
            raise

    def verify_email(self, session: Session, raw_token: str) -> EmailVerificationResult:
        parsed = self._tokens.parse_opaque_token(raw_token, 'ev1')
        if parsed is None:
            raise RecoveryTokenError()
        token_id, secret = parsed
        now = self._now()
        try:
            with session.begin():
                user = self._lock_account(session, EmailVerificationToken, token_id)
                token = session.scalar(select(EmailVerificationToken).where(
                    EmailVerificationToken.id == token_id, EmailVerificationToken.user_id == user.id)
                    .with_for_update().execution_options(populate_existing=True))
                if token is None or token.used_at or token.revoked_at or token.expires_at <= now \
                        or not self._tokens.verify_refresh_secret(secret, token.token_hash):
                    raise RecoveryTokenError()
                if user.email_normalized != token.email_normalized or user.status not in {'pending', 'active'}:
                    raise RecoveryTokenError()
                user.email_verified = True
                token.used_at = now
                if user.status == 'pending' and user.registration_mode_at_signup == 'open':
                    settings = session.scalar(select(RegistrationSettings).where(
                        RegistrationSettings.id == RegistrationSettingsRepository.SINGLETON_ID,
                    ).with_for_update())
                    if settings is None:
                        raise RecoveryTokenError()
                    active_count = session.scalar(select(func.count()).select_from(User).where(
                        User.status == 'active',
                    ))
                    if settings.max_users is None or active_count < settings.max_users:
                        user.status = 'active'
                        result = EmailVerificationResult('active', 'active')
                    else:
                        result = EmailVerificationResult('pending', 'capacity_reached')
                elif user.status == 'pending' and user.registration_mode_at_signup == 'approval':
                    result = EmailVerificationResult('pending', 'approval_required')
                else:
                    result = EmailVerificationResult(user.status, 'unchanged')
            return result
        except RecoveryTokenError:
            session.rollback()
            raise

    def confirm_password_reset(self, session: Session, raw_token: str, new_password: str) -> str:
        self._passwords.validate_new_password(new_password)
        parsed = self._tokens.parse_opaque_token(raw_token, 'pr1')
        if parsed is None:
            raise RecoveryTokenError()
        token_id, secret = parsed
        now = self._now()
        try:
            with session.begin():
                user = self._lock_account(session, PasswordResetToken, token_id)
                token = session.scalar(select(PasswordResetToken).where(
                    PasswordResetToken.id == token_id, PasswordResetToken.user_id == user.id)
                    .with_for_update().execution_options(populate_existing=True))
                if token is None or token.used_at or token.revoked_at or token.expires_at <= now \
                        or not self._tokens.verify_refresh_secret(secret, token.token_hash):
                    raise RecoveryTokenError()
                if user.status != 'active':
                    raise RecoveryTokenError()
                email = user.email
                user.password_hash = self._passwords.hash(new_password)
                invalidate_challenge(session, user.id)
                token.used_at = now
                session.execute(update(PasswordResetToken).where(
                    PasswordResetToken.user_id == user.id, PasswordResetToken.id != token.id,
                    PasswordResetToken.used_at.is_(None), PasswordResetToken.revoked_at.is_(None),
                ).values(revoked_at=now))
                session.execute(update(AuthSession).where(AuthSession.user_id == user.id,
                    AuthSession.revoked_at.is_(None)).values(revoked_at=now))
                session.execute(update(AuthRefreshToken).where(AuthRefreshToken.session_id.in_(
                    select(AuthSession.id).where(AuthSession.user_id == user.id)),
                    AuthRefreshToken.revoked_at.is_(None)).values(revoked_at=now))
            return email
        except RecoveryTokenError:
            session.rollback()
            raise

    @staticmethod
    def _lock_account(session: Session, model, token_id) -> User:
        # Match issuance and administrative revocation: lock the account before
        # the token, then re-read the token state while the account is locked.
        owner_id = select(model.user_id).where(model.id == token_id).scalar_subquery()
        user = session.scalar(select(User).where(User.id == owner_id)
                              .with_for_update().execution_options(populate_existing=True))
        if user is None:
            raise RecoveryTokenError()
        return user

    def _is_throttled(self, session: Session, model, user_id, now: datetime) -> bool:
        # Token history is PostgreSQL-backed, shared across workers, and is audit retained.
        cutoff = now - timedelta(hours=1)
        recent = session.scalars(select(model.created_at).where(
            model.user_id == user_id, model.created_at >= cutoff).order_by(model.created_at.desc())).all()
        if len(recent) >= self.ISSUE_LIMIT:
            return True
        return bool(recent and recent[0] > now - timedelta(seconds=60))
