"""C18 mode-3 opaque project and account transport with one shared sequence."""
from __future__ import annotations

import hashlib
import json
import re
from typing import Literal
from uuid import UUID
from contextlib import contextmanager
from threading import BoundedSemaphore, Lock
from time import monotonic
from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status
from fastapi.concurrency import run_in_threadpool
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy.orm import Session
from sqlalchemy import func, literal, select, text
from sqlalchemy.dialects.postgresql import insert

from ..dependencies import AuthenticatedUser, get_cloud_session, get_current_accepted_user
from .projects_router import read_project_sync_state
from .repositories import CloudProjectRepository, SyncRepository
from .schemas import MAX_ENCRYPTED_SYNC_CIPHERTEXT_BYTES, decode_canonical_base64url, encode_canonical_base64url
from .schemas import AccountEncryptedPushItem, V3EncryptedSyncPushItem
from .schemas import (CompressionReaderCapability, CompressionWriterRequest,ProjectCoverReaderCapabilities, ObjectEnvelopeDto, SyncPushResult, V3EncryptedSyncPushRequest,
                      V3EncryptedSyncPushResponse, V3EncryptedSyncPullItem,
                      V3EncryptedSyncPullResponse, V3EncryptedSyncAckRequest,
                      DocumentReaderCapabilities, DocumentDeltaReaderCapability,
                      MaterialWriterRequest, MaterialWriterGate,
    GameReaderCapabilities, ProgressReaderCapabilities, WebGameWriteGate, WebDocumentWriteGate, WebProgressWriteGate, MapReaderCapabilities, ContentNoteReaderCapabilities, ContentNoteCapabilityGate, V3ReaderReadyRequest, V3CutoverRequest, V3CutoverResponse, V3SyncPullEvent,
                      encode_canonical_base64url, AccountEncryptedPushRequest, AccountSyncPullEvent)
from .services import (SyncProtocolError, SyncService, SYNC_GROUPS,
                       blocked_sync_groups, require_readable_groups)
from .storage import StorageBudget
from .models import (AuthSession, CloudProject, EncryptedObject, SyncEvent, SyncUserState, User,
                     WebPreferences as PreferencesRow, WorkPosition)
from .sync_profiles import BASELINE_PROFILE, read_profile, read_producers, require_supported_profile
from .tokens import utc_now
from .sync_router import _error, _inline_json_schema, _read_encrypted_push_body

router = APIRouter(prefix='/api/v3/sync/encrypted', tags=['cloud sync v3'])
recovery_router = APIRouter(prefix='/api/v3/recovery/encrypted', tags=['encrypted recovery'])
_PUSH_SCHEMA = _inline_json_schema(V3EncryptedSyncPushRequest)
_ACCOUNT_PUSH_SCHEMA = _inline_json_schema(AccountEncryptedPushRequest)
_RECOVERY_CHALLENGE = 'X-Worta-Recovery-Challenge'
_RECOVERY_STATE = 'X-Worta-Recovery-State'
_MAX_RECOVERY_STATE_BYTES = 2 * 1024 * 1024
_recovery_lock = Lock()
_recovery_slots = BoundedSemaphore(4)
_recovery_active: set[object] = set()
_recovery_rates: dict[tuple[str, object], tuple[float, float]] = {}


@contextmanager
def _recovery_budget(account_id: object, session_id: object):
    """Bounded per-worker budget; distributed deployments need an ingress limit."""
    now = monotonic()
    with _recovery_lock:
        for key, (_, touched) in list(_recovery_rates.items()):
            if now - touched > 120:
                del _recovery_rates[key]
        keys = [('account', account_id), ('session', session_id)]
        if (len(_recovery_rates) + sum(key not in _recovery_rates for key in keys) > 1024
                or account_id in _recovery_active or not _recovery_slots.acquire(blocking=False)):
            raise HTTPException(status_code=429, detail={'code': 'recovery_busy'}, headers={'Retry-After': '1'})
        try:
            limits = []
            for key in keys:
                available, last = _recovery_rates.get(key, (120.0, now))
                limits.append(min(120.0, available + (now - last) * 2))
            if any(available < 1 for available in limits):
                raise HTTPException(status_code=429, detail={'code': 'recovery_rate_limited'}, headers={'Retry-After': '1'})
            for key, available in zip(keys, limits, strict=True):
                _recovery_rates[key] = (available - 1, now)
            _recovery_active.add(account_id)
        except BaseException:
            _recovery_slots.release()
            raise
    try:
        yield
    finally:
        with _recovery_lock:
            _recovery_active.remove(account_id)
            _recovery_slots.release()


@router.post('/reader-ready', status_code=status.HTTP_204_NO_CONTENT)
def reader_ready(request: V3ReaderReadyRequest,
                 current: AuthenticatedUser = Depends(get_current_accepted_user),
                 session: Session = Depends(get_cloud_session)) -> None:
    try:
        SyncService().declare_v3_reader_ready(
            session, current.user.id, request.device_id, initial_web_setup=request.initial_web_setup,
        )
    except SyncProtocolError as error:
        raise _error(error) from None


@router.post('/cutover', response_model=V3CutoverResponse)
def cutover(request: V3CutoverRequest,
            current: AuthenticatedUser = Depends(get_current_accepted_user),
            session: Session = Depends(get_cloud_session)) -> V3CutoverResponse:
    try:
        mode, epoch = SyncService().cutover_to_v3(
            session, current.user.id, request.expected_cutover_epoch,
            initial_web_device_id=request.initial_web_device_id,
        )
    except SyncProtocolError as error:
        raise _error(error) from None
    return V3CutoverResponse(writer_transport_version=mode, cutover_epoch=epoch)


@router.post('/push', response_model=V3EncryptedSyncPushResponse, openapi_extra={
    'requestBody': {'required': True, 'content': {'application/json': {'schema': _PUSH_SCHEMA}}},
})
async def encrypted_push(http_request: Request,
                         web_game_version: int | None = Query(default=None),
                         native_game_version: int | None = Query(default=None),
                         web_progress_version: int | None = Query(default=None),
                         web_document_version: int | None = Query(default=None),
                         web_stage_version: int | None = Query(default=None),
                         stage_metadata_parent: UUID | None = Query(default=None),
                         stage_order_parent: UUID | None = Query(default=None),
                         web_metadata_version: int | None = Query(default=None),
                         metadata_parent: UUID | None = Query(default=None),
                         metadata_bootstrap: UUID | None = Query(default=None),
                         document_parent: UUID | None = Query(default=None),
                         expected_cursor: int | None = Query(default=None, ge=0, le=9_007_199_254_740_991),
                         expected_epoch: int | None = Query(default=None, ge=0, le=9_007_199_254_740_991),
                         progress_parent: UUID | None = Query(default=None),
                         current: AuthenticatedUser = Depends(get_current_accepted_user),
                         session: Session = Depends(get_cloud_session)) -> V3EncryptedSyncPushResponse:
    web_progress = None
    web_document = None
    web_metadata = None
    web_stage = None
    if any(value is not None for value in (web_stage_version, stage_metadata_parent, stage_order_parent)):
        if (web_stage_version != 1 or expected_cursor is None or expected_epoch is None or stage_metadata_parent is None
                or any(value is not None for value in (web_metadata_version, metadata_parent, metadata_bootstrap,
                                                       web_progress_version, progress_parent, web_document_version, document_parent))):
            raise _error(SyncProtocolError('web_stage_parameters_invalid', 'Invalid Web stage parameters.', 422))
        web_stage = (expected_cursor, expected_epoch, stage_metadata_parent, stage_order_parent)
    elif web_metadata_version is not None or metadata_parent is not None or metadata_bootstrap is not None:
        if (web_metadata_version != 1 or expected_cursor is None or expected_epoch is None or (metadata_parent is None) == (metadata_bootstrap is None)
                or any(value is not None for value in (web_progress_version, progress_parent, web_document_version, document_parent))):
            raise _error(SyncProtocolError('web_metadata_parameters_invalid', 'Invalid Web project parameters.', 422))
        web_metadata = (expected_cursor, expected_epoch, metadata_parent, metadata_bootstrap)
    elif web_document_version is not None or document_parent is not None:
        if (web_document_version != 1 or expected_cursor is None or expected_epoch is None
                or web_progress_version is not None or progress_parent is not None):
            raise _error(SyncProtocolError('web_document_parameters_invalid', 'Invalid Web text parameters.', 422))
        web_document = (expected_cursor, expected_epoch, document_parent)
    elif any(value is not None for value in (web_progress_version, expected_cursor, expected_epoch, progress_parent)):
        if web_progress_version != 1 or expected_cursor is None or expected_epoch is None or progress_parent is None:
            raise _error(SyncProtocolError('web_progress_parameters_invalid', 'Invalid Web Progress parameters.', 422))
        web_progress = (expected_cursor, expected_epoch, progress_parent)
    if web_game_version is not None and (web_game_version != 24 or web_progress is None):
        raise _error(SyncProtocolError('game_parameters_invalid', 'Invalid Web activity version.', 422))
    if native_game_version is not None and (native_game_version != 24 or any(
            x is not None for x in (web_progress, web_document, web_stage, web_metadata))):
        raise _error(SyncProtocolError('game_parameters_invalid', 'Invalid native activity version.', 422))
    return await _push(http_request, current, session, web_progress=web_progress, web_document=web_document,
                       activity_event=native_game_version == 24 or web_game_version == 24,
                       web_metadata=web_metadata, web_stage=web_stage)


@router.get('/workspace/materials')
def material_capabilities(current: AuthenticatedUser = Depends(get_current_accepted_user),
                          session: Session = Depends(get_cloud_session)) -> dict:
    service = SyncService()
    return {'version': 1, 'stage': service.stage_write_ready(session, current.user.id),
            'note': service.content_note_gate(session, current.user.id)[0],
            'document': service.document_gate(session, current.user.id)[0],
            'map': service.map_gate(session, current.user.id)[0]}


class RewardBatch(V3EncryptedSyncPushRequest):
    items: list[V3EncryptedSyncPushItem | AccountEncryptedPushItem] = Field(min_length=3, max_length=6)


class ProjectPause(BaseModel):
    model_config = ConfigDict(extra='forbid')
    device_id: UUID
    project_id: str = Field(min_length=1, max_length=512, pattern=r'^[^\x00]+$')
    paused: bool = Field(strict=True)


@router.get('/project-pauses', response_model=list[str])
def project_pauses(device_id: UUID, response: Response,
                   current: AuthenticatedUser = Depends(get_current_accepted_user),
                   session: Session = Depends(get_cloud_session)) -> list[str]:
    response.headers['Cache-Control'] = 'no-store'
    return [project.project_id for project in CloudProjectRepository().list(session, current.user.id)
            if str(device_id) in project.web_paused_devices]


@router.put('/project-pauses', response_model=bool)
def set_project_pause(body: ProjectPause, current: AuthenticatedUser = Depends(get_current_accepted_user),
                      session: Session = Depends(get_cloud_session)) -> bool:
    # Same per-account lock as encrypted pushes. This grants no reader or writer rights.
    user_id = current.user.id
    SyncRepository().ensure_user_state(session, user_id, lock=True)
    project = CloudProjectRepository().get(session, user_id, body.project_id, lock=True)
    if project is None:
        raise HTTPException(404, detail={'code': 'cloud_project_not_found'})
    devices = set(project.web_paused_devices)
    if body.paused:
        devices.add(str(body.device_id))
        if len(devices) > 256:
            raise HTTPException(409, detail={'code': 'project_pause_device_limit'})
    else:
        devices.discard(str(body.device_id))
    project.web_paused_devices = sorted(devices)
    session.commit()
    return body.paused


class WebPreferences(BaseModel):
    model_config = ConfigDict(extra='forbid')
    revision: int = Field(strict=True, ge=1, le=2147483647)
    object: ObjectEnvelopeDto


@router.get('/preferences', response_model=WebPreferences | None)
def read_preferences(request: Request, response: Response, current: AuthenticatedUser = Depends(get_current_accepted_user),
                     session: Session = Depends(get_cloud_session)) -> WebPreferences | None:
    read_profile(request)
    response.headers['Cache-Control'] = 'no-store'
    response.headers.add_vary_header('X-Worta-Game-Reader')
    # Read the floor and ciphertext in one snapshot, including accounts
    # that stored preferences before creating their sync state.
    snapshot = session.execute(
        select(PreferencesRow, SyncUserState.activity_required).select_from(User)
        .outerjoin(PreferencesRow, PreferencesRow.user_id == User.id)
        .outerjoin(SyncUserState, SyncUserState.user_id == User.id)
        .where(User.id == current.user.id)
    ).one_or_none()
    if snapshot is None:
        raise HTTPException(401, detail={'code': 'invalid_token'})
    row, activity_required = snapshot
    if activity_required and not _accepts_activity(request):
        raise HTTPException(409, detail={'code': 'sync_format_unsupported'})
    if row is None:
        return None
    require_supported_profile(row.format_profile)
    return WebPreferences(revision=row.revision, object=ObjectEnvelopeDto(
        crypto_version=2, aad_version=2, nonce=encode_canonical_base64url(row.nonce),
        ciphertext=encode_canonical_base64url(row.ciphertext)))


@router.put('/preferences', response_model=int)
def write_preferences(body: WebPreferences, request: Request, current: AuthenticatedUser = Depends(get_current_accepted_user),
                      web_game_version: int | None = Query(default=None),
                      session: Session = Depends(get_cloud_session)) -> int:
    profile = read_profile(request)
    producer, = read_producers(request, 1)
    envelope = body.object
    ciphertext = decode_canonical_base64url(envelope.ciphertext)
    if envelope.crypto_version != 2 or envelope.aad_version != 2 or len(ciphertext) != 1040:
        raise HTTPException(422, detail={'code': 'invalid_preferences_envelope'})
    params = dict(uid=current.user.id, revision=body.revision, nonce=decode_canonical_base64url(envelope.nonce),
                  ciphertext=ciphertext, profile=profile, producer=producer, baseline=BASELINE_PROFILE)
    if web_game_version not in (None, 24):
        raise HTTPException(422, detail={'code': 'preferences_version_invalid'})
    # A legacy CAS must serialize with the first v24 commit, even if it
    # guessed the next revision or initially read a legacy snapshot.
    state = SyncRepository().ensure_user_state(session, current.user.id, lock=True)
    if state.activity_required and not _accepts_activity(request):
        raise HTTPException(409, detail={'code': 'sync_format_unsupported'})
    if web_game_version == 24:
        gate = SyncService().game_gate(
            session, current.user.id, activity=True,
            allow_activity_upgrade=profile == BASELINE_PROFILE and _accepts_activity(request),
        )
        if not gate.ready:
            raise HTTPException(409, detail={'code': 'game_readers_not_ready'})
        state.activity_required = True
    # Preferences never advance the project cursor or ACK.
    statement = ("""
        INSERT INTO web_preferences (user_id,revision,nonce,ciphertext,format_profile,producer_app_version)
        VALUES (:uid,:revision,:nonce,:ciphertext,:profile,:producer)
        ON CONFLICT DO NOTHING RETURNING revision
    """ if body.revision == 1 else """
        UPDATE web_preferences SET revision=:revision,nonce=:nonce,ciphertext=:ciphertext,
                                   format_profile=:profile,producer_app_version=:producer
        WHERE user_id=:uid AND revision=:revision-1 AND nonce<>:nonce
          AND (format_profile IS NULL OR format_profile=:baseline) RETURNING revision
    """)
    saved = session.scalar(text(statement), params)
    if saved is None:
        require_supported_profile(session.scalar(
            select(PreferencesRow.format_profile).where(PreferencesRow.user_id == current.user.id)))
        raise HTTPException(409, detail={'code': 'preferences_changed'})
    session.commit()
    return saved


def _position_source(user_id: UUID, event_id: UUID):
    return select(SyncEvent.user_id, SyncEvent.event_id).join(
        CloudProject, (CloudProject.user_id == SyncEvent.user_id) & (CloudProject.project_id == SyncEvent.project_id),
    ).where(
        SyncEvent.user_id == user_id, SyncEvent.event_id == event_id,
        SyncEvent.entity_type.in_(('document', 'map')), CloudProject.bootstrap_state == 'active',
    )


def _work_position(session: Session, user_id: UUID, event_id: UUID) -> ObjectEnvelopeDto | None:
    row = session.execute(_position_source(user_id, event_id).outerjoin(WorkPosition).outerjoin(
        EncryptedObject, (EncryptedObject.user_id == SyncEvent.user_id) & (EncryptedObject.event_id == SyncEvent.event_id),
    ).add_columns(
        SyncEvent.entity_type, SyncEvent.format_profile.label('source_profile'), WorkPosition.format_profile,
        EncryptedObject.crypto_version, EncryptedObject.aad_version,
        func.octet_length(EncryptedObject.ciphertext).label('source_size'),
        WorkPosition.nonce, WorkPosition.ciphertext,
    )).one_or_none()
    if row is None:
        return None
    require_supported_profile(row.source_profile)
    if ((row.crypto_version, row.aad_version) != (1, 1)
            or row.source_size is None or row.source_size > MAX_ENCRYPTED_SYNC_CIPHERTEXT_BYTES
            or {row.entity_type, 'structure'}.intersection(blocked_sync_groups(session, user_id))):
        raise HTTPException(409, detail={'code': 'sync_format_unsupported'})
    if row.nonce is None:
        return None
    require_supported_profile(row.format_profile)
    return ObjectEnvelopeDto(crypto_version=2, aad_version=2, nonce=encode_canonical_base64url(row.nonce),
                             ciphertext=encode_canonical_base64url(row.ciphertext))


@router.get('/work-positions/{event_id}', response_model=ObjectEnvelopeDto | None)
def read_work_position(event_id: UUID, request: Request, response: Response,
                       current: AuthenticatedUser = Depends(get_current_accepted_user),
                       session: Session = Depends(get_cloud_session)) -> ObjectEnvelopeDto | None:
    read_profile(request)
    response.headers['Cache-Control'] = 'no-store'
    return _work_position(session, current.user.id, event_id)


@router.put('/work-positions/{event_id}', response_model=ObjectEnvelopeDto)
def write_work_position(event_id: UUID, body: ObjectEnvelopeDto, request: Request, response: Response,
                        current: AuthenticatedUser = Depends(get_current_accepted_user),
                        session: Session = Depends(get_cloud_session)) -> ObjectEnvelopeDto:
    profile = read_profile(request)
    producer, = read_producers(request, 1)
    response.headers['Cache-Control'] = 'no-store'
    ciphertext = decode_canonical_base64url(body.ciphertext)
    if body.crypto_version != 2 or body.aad_version != 2 or len(ciphertext) != 2064:
        raise HTTPException(422, detail={'code': 'invalid_work_position_envelope'})
    user_id = current.user.id
    storage = StorageBudget(session, user_id)
    if session.scalar(_position_source(user_id, event_id).with_for_update(read=True, of=CloudProject)) is None:
        raise HTTPException(404, detail={'code': 'work_position_event_not_found'})
    existing = _work_position(session, user_id, event_id)
    if existing is not None:
        session.commit()
        return existing
    nonce = decode_canonical_base64url(body.nonce)
    storage.charge(len(nonce) + len(ciphertext))
    source = _position_source(user_id, event_id).add_columns(
        literal(nonce), literal(ciphertext), literal(profile), literal(producer),
    )
    # Keep the first write immutable. A separate SELECT sees the winning row
    # even when another device committed while our INSERT waited for it.
    session.execute(insert(WorkPosition).from_select(
        ['user_id', 'event_id', 'nonce', 'ciphertext', 'format_profile', 'producer_app_version'], source,
    ).on_conflict_do_nothing())
    saved = _work_position(session, user_id, event_id)
    if saved is None:
        raise HTTPException(404, detail={'code': 'work_position_event_not_found'})
    session.commit()
    return saved


class NotificationSelection(BaseModel):
    model_config = ConfigDict(extra='forbid')
    events: list[UUID] = Field(max_length=100)


@router.post('/notifications/receipts', response_model=list[UUID])
def notification_receipts(selection: NotificationSelection, request: Request, mark: bool = False,
                          current: AuthenticatedUser = Depends(get_current_accepted_user),
                          session: Session = Depends(get_cloud_session)) -> list[UUID]:
    read_profile(request)
    if mark:
        session.scalar(select(SyncUserState.user_id).where(
            SyncUserState.user_id == current.user.id).with_for_update())
    if {'activity', 'structure'}.intersection(blocked_sync_groups(session, current.user.id)):
        raise HTTPException(409, detail={'code': 'sync_format_unsupported'})
    # Only IDs from the authenticated feed. No message content is transmitted.
    params = {'user': current.user.id, 'ids': selection.events}
    if mark:
        session.execute(text("""
            INSERT INTO notification_reads (user_id,event_id)
            SELECT user_id,event_id FROM sync_events
            WHERE user_id=:user AND event_id=ANY(:ids) AND entity_type IN ('progress','account_game','project_game')
            ON CONFLICT DO NOTHING
        """), params)
        session.commit()
    return list(session.scalars(text("""
        SELECT event_id FROM notification_reads WHERE user_id=:user AND event_id=ANY(:ids)
    """), params))


@router.post('/workspace/push', response_model=V3EncryptedSyncPushResponse, openapi_extra={
    'requestBody': {'required': True, 'content': {'application/json': {'schema': _PUSH_SCHEMA}}},
})
async def workspace_push(http_request: Request,
                         expected_cursor: int = Query(ge=0, le=9_007_199_254_740_991),
                         expected_epoch: int = Query(ge=0, le=9_007_199_254_740_991),
                         reward_parent: UUID | None = Query(default=None),
                         web_game_version: int | None = Query(default=None),
                         progress_version: int | None = Query(default=None),
                         progress_parent: UUID | None = Query(default=None),
                         cover_version: int | None = Query(default=None),
                         structure_version: int | None = Query(default=None),
                         material_version: int | None = Query(default=None),
                         note_parent: list[UUID] | None = Query(default=None),
                         retained_note: list[str] | None = Query(default=None, max_length=100),
                         map_parent: list[UUID | Literal['new']] | None = Query(default=None),
                         workspace_bootstrap: UUID | None = Query(default=None),
                         workspace_parent: UUID | None = Query(default=None),
                         order_parent: UUID | None = Query(default=None),
                         current: AuthenticatedUser = Depends(get_current_accepted_user),
                         session: Session = Depends(get_cloud_session)) -> V3EncryptedSyncPushResponse:
    if web_game_version is not None and (web_game_version not in (23, 24) or reward_parent is None and (web_game_version != 24 or progress_version != 1)):
        raise _error(SyncProtocolError('workspace_parameters_invalid', 'Invalid workspace reward version.', 422))
    if progress_version not in (None, 1) or ((reward_parent or progress_parent) and progress_version is None):
        raise _error(SyncProtocolError('workspace_parameters_invalid', 'Invalid workspace progress parameters.', 422))
    if cover_version is not None and (cover_version != 2 or structure_version != 1):
        raise _error(SyncProtocolError('workspace_parameters_invalid', 'Invalid workspace cover version.', 422))
    if material_version not in (None, 1) or structure_version not in (None, 1):
        raise _error(SyncProtocolError('workspace_parameters_invalid', 'Unsupported material version.', 422))
    if retained_note is not None and (len(http_request.query_params.getlist('workspace_parent')) > 1
                                      or any(not re.fullmatch('0|[1-9][0-9]?', i) for i in retained_note)):
        raise _error(SyncProtocolError('workspace_parameters_invalid', 'Invalid retained note parameters.', 422))
    return await _push(http_request, current, session, workspace=(expected_cursor, expected_epoch, workspace_parent), order_parent=order_parent,
                       reward_parent=reward_parent, workspace_progress=progress_version == 1, progress_parent=progress_parent,
                       streak_reward_event=web_game_version == 23, activity_event=web_game_version == 24, note_parents=note_parent,
                       retained_notes=None if retained_note is None else [int(i) for i in retained_note],
                       map_parents=None if map_parent is None else [None if v == 'new' else v for v in map_parent],
                       material=material_version == 1, structure=structure_version == 1,
                       workspace_cover=cover_version == 2, workspace_bootstrap=workspace_bootstrap)


async def _push(http_request: Request, current: AuthenticatedUser, session: Session, *,
                web_progress: tuple[int, int, UUID] | None = None,
                web_document: tuple[int, int, UUID | None] | None = None,
                web_metadata: tuple[int, int, UUID | None, UUID | None] | None = None,
                web_stage: tuple[int, int, UUID, UUID | None] | None = None,
                workspace_cover: bool = False, material: bool = False, structure: bool = False, workspace_bootstrap: UUID | None = None,
                reward_parent: UUID | None = None, workspace_progress: bool = False, progress_parent: UUID | None = None,
                streak_reward_event: bool = False, activity_event: bool = False,
                order_parent: UUID | None = None,
                note_parents: list[UUID] | None = None,
                retained_notes: list[int] | None = None,
                map_parents: list[UUID | None] | None = None,
                workspace: tuple[int, int, UUID | None] | None = None) -> V3EncryptedSyncPushResponse:
    body = await _read_encrypted_push_body(http_request)
    try:
        request = (RewardBatch if reward_parent else V3EncryptedSyncPushRequest).model_validate_json(body)
        if activity_event and not reward_parent and (len(request.items) != 1 or request.items[0].event.entity_type not in (
                ('progress',) if workspace or web_progress else ('progress', 'project_game'))):
            raise _error(SyncProtocolError('game_parameters_invalid', 'Invalid activity batch.', 422))
    except ValidationError as error:
        raise RequestValidationError(error.errors()) from None
    try:
        results, cursor = await run_in_threadpool(
            SyncService().push_encrypted, session, current.user.id, request.device_id,
            request.items, transport_version=3,
            format_profile=read_profile(http_request), producers=read_producers(http_request, len(request.items)),
            accepts_delta=_accepts_document_delta(http_request), accepts_activity=_accepts_activity(http_request), web_progress=web_progress, web_document=web_document, web_metadata=web_metadata,
            web_stage=web_stage, reward_parent=reward_parent, workspace_progress=workspace_progress, progress_parent=progress_parent,
            streak_reward_event=streak_reward_event, activity_event=activity_event,
            workspace_cover=workspace_cover, workspace_bootstrap=workspace_bootstrap, order_parent=order_parent,
            map_parents=map_parents, note_parents=note_parents, retained_notes=retained_notes,
            workspace=workspace, material=material, structure=structure,
        )
    except SyncProtocolError as error:
        raise _error(error) from None
    return V3EncryptedSyncPushResponse(
        results=[SyncPushResult(event_id=row.event_id, server_sequence=row.server_sequence,
                                duplicate=row.duplicate) for row in results],
        current_cursor=cursor,
    )


def _accepts_activity(request: Request) -> bool:
    return request.headers.getlist('X-Worta-Game-Reader') == ['24']


def _accepts_document_delta(request: Request) -> bool:
    # Opt-in also works with servers predating the format. A wildcard or a
    # second Accept field cannot stand in for explicit reader support.
    return request.headers.getlist('accept') == ['application/json; worta-document-delta=1']


def _selective(request: Request) -> bool:
    profile = read_profile(request)
    choice = request.headers.getlist('X-Worta-Selective')
    if not choice:
        return False
    if profile != BASELINE_PROFILE or choice != ['1']:
        raise _error(SyncProtocolError('sync_profile_invalid', 'Invalid selective delivery.', 422))
    return True


def _select_page(session: Session, user_id: UUID, rows, since: int, next_cursor: int, selective: bool):
    # Check sequence coverage before partitioning. The response accounts
    # for every server sequence, including an entirely withheld page.
    blocked = blocked_sync_groups(session, user_id)
    require_readable_groups(blocked, selective)
    if not selective:
        SyncService._validate_v3_encrypted_rows(rows)
        return rows, None
    if (next_cursor != since + len(rows) or
            any(event.server_sequence != since + i + 1 for i, (event, _) in enumerate(rows))):
        raise SyncProtocolError('encrypted_sync_event_incomplete', 'History has a gap.')
    visible, deferred = [], []
    for event, obj in rows:
        if SYNC_GROUPS.get(event.entity_type) in blocked:
            deferred.append(event.server_sequence)
        else:
            require_supported_profile(event.format_profile)
            visible.append((event, obj))
    SyncService._validate_v3_encrypted_rows(visible)
    return visible, dict(profile=BASELINE_PROFILE, blocked=blocked, deferred=deferred,
                         producers=[e.producer_app_version for e, _ in visible])


@router.get('/compatibility')
def compatibility(request: Request, response: Response,
                  current: AuthenticatedUser = Depends(get_current_accepted_user),
                  session: Session = Depends(get_cloud_session)):
    response.headers['Cache-Control'] = 'no-store'
    response.headers.add_vary_header('X-Worta-Game-Reader')
    if not _accepts_activity(request) and session.scalar(select(SyncUserState.activity_required).where(
            SyncUserState.user_id == current.user.id)):
        raise HTTPException(409, detail={'code': 'sync_format_unsupported'})
    blocked = blocked_sync_groups(session, current.user.id)
    try:
        require_readable_groups(blocked, _selective(request))
    except SyncProtocolError as error:
        raise _error(error) from None
    return dict(profile=BASELINE_PROFILE, blocked=blocked)


@router.get('/pull', response_model=V3EncryptedSyncPullResponse)
def encrypted_pull(request: Request, response: Response, device_id: UUID,
                   since: int = Query(ge=0, le=9_007_199_254_740_991),
                   limit: int = Query(default=200, ge=1, le=500),
                   protocol_version: int = Query(...), encrypted_sync_version: int = Query(...),
                   current: AuthenticatedUser = Depends(get_current_accepted_user),
                   session: Session = Depends(get_cloud_session)) -> V3EncryptedSyncPullResponse:
    if protocol_version != 3 or encrypted_sync_version != 3:
        raise _error(SyncProtocolError('encrypted_sync_version_unsupported', 'Unsupported encrypted sync version.', 422))
    selective = _selective(request)
    try:
        rows, next_cursor, has_more, _ = SyncService().pull_encrypted_v3(
            session, current.user.id, device_id, since, limit, accepts_delta=_accepts_document_delta(request), accepts_activity=_accepts_activity(request),
            selective=selective,
        )
        if selective:
            rows, info = _select_page(session, current.user.id, rows, since, next_cursor, True)
    except SyncProtocolError as error:
        raise _error(error) from None
    response.headers['Cache-Control'] = 'no-store'
    response.headers.add_vary_header('Accept')
    response.headers.add_vary_header('X-Worta-Selective')
    response.headers.add_vary_header('X-Worta-Game-Reader')
    response.headers.add_vary_header('X-Worta-Sync-Profile')
    page = V3EncryptedSyncPullResponse(items=_v3_pull_items(rows, current.user.id), next_cursor=next_cursor, has_more=has_more)
    if selective:
        # Keep the frozen v3 schema (including explicit null tombstones) unchanged.
        from fastapi.responses import JSONResponse
        return JSONResponse({**page.model_dump(mode='json'), 'compatibility': info}, headers=dict(response.headers))
    return page


def _v3_pull_items(rows, user_id):
    return [V3EncryptedSyncPullItem(
        event=AccountSyncPullEvent(
            event_id=event.event_id, device_id=event.device_id, canonical_user_id=user_id, scope='account',
            entity_id=event.entity_id, entity_type=event.entity_type, operation=event.operation,
            revision=event.revision, updated_at=event.updated_at, deleted_at=event.deleted_at, server_sequence=event.server_sequence,
        ) if event.project_id is None else V3SyncPullEvent(
            event_id=event.event_id, device_id=event.device_id, project_id=event.project_id,
            entity_id=event.entity_id, entity_type=event.entity_type, operation=event.operation,
            revision=event.revision, updated_at=event.updated_at, deleted_at=event.deleted_at,
            server_sequence=event.server_sequence,
        ),
        object=ObjectEnvelopeDto(
            crypto_version=encrypted.crypto_version, aad_version=encrypted.aad_version,
            nonce=encode_canonical_base64url(encrypted.nonce), ciphertext=encode_canonical_base64url(encrypted.ciphertext),
        ),
    ) for event, encrypted in rows]


def _recovery_read_only(session: Session = Depends(get_cloud_session)) -> None:
    # This dependency runs before authentication on the same cached session.
    session.execute(text('SET TRANSACTION READ ONLY'))
    session.execute(text("SET LOCAL statement_timeout = '10s'"))


def _limit_recovery(current: AuthenticatedUser = Depends(get_current_accepted_user)):
    with _recovery_budget(current.user.id, current.session.id):
        yield


@recovery_router.get('/history')
def recovery_history(request: Request, response: Response,
                     expected_cursor: int = Query(ge=0, le=9_007_199_254_740_991),
                     expected_epoch: int = Query(ge=0, le=9_007_199_254_740_991),
                     since: int = Query(ge=0, le=9_007_199_254_740_991),
                     limit: int = Query(default=100, ge=1, le=100),
                     _read_only: None = Depends(_recovery_read_only),
                     current: AuthenticatedUser = Depends(get_current_accepted_user),
                     _budget: None = Depends(_limit_recovery),
                     session: Session = Depends(get_cloud_session)):
    """Read-only, account-bound ciphertext delivery; never certifies a reader."""
    keys = [key for key, _ in request.query_params.multi_items()]
    selective = _selective(request)
    challenges = request.headers.getlist(_RECOVERY_CHALLENGE)
    state_headers = request.headers.getlist(_RECOVERY_STATE)
    if (not {'expected_cursor', 'expected_epoch', 'since'} <= set(keys)
            or not set(keys) <= {'expected_cursor', 'expected_epoch', 'since', 'limit'}
            or len(keys) != len(set(keys)) or len(challenges) > 1
            or state_headers not in ([], ['1'])
            or (challenges and not re.fullmatch(r'[0-9a-f]{32}', challenges[0]))):
        raise _error(SyncProtocolError('recovery_parameters_invalid', 'Invalid recovery parameters.', 422))

    def state():
        row = session.execute(select(SyncUserState.current_sequence, SyncUserState.writer_transport_version,
                                     SyncUserState.cutover_epoch, SyncUserState.document_delta_v1_required,
                                     SyncUserState.activity_required)
                              .where(SyncUserState.user_id == current.user.id)).one_or_none()
        if row is not None and row.activity_required and not _accepts_activity(request):
            raise _error(SyncProtocolError('game_reader_required', 'This history requires an activity reader.', 409))
        if row is not None and row.document_delta_v1_required and not _accepts_document_delta(request):
            raise _error(SyncProtocolError('document_delta_reader_required',
                                           'This history requires a document delta reader.'))
        return row[:3] if row is not None else None

    expected = (expected_cursor, 3, expected_epoch)
    service = SyncService()
    try:
        snapshot = read_project_sync_state(session, current) if state_headers else None
        if snapshot is not None:
            if (snapshot.registry.current_cursor, snapshot.mode.writer_transport_version,
                    snapshot.mode.cutover_epoch) != expected:
                raise SyncProtocolError('recovery_snapshot_changed', 'Recovery snapshot changed.', 409)
            if len(snapshot.model_dump_json().encode('utf-8')) > _MAX_RECOVERY_STATE_BYTES:
                raise SyncProtocolError('recovery_state_too_large', 'Recovery state is too large.', 413)
        if since > expected_cursor or state() != expected:
            raise SyncProtocolError('recovery_snapshot_changed', 'Recovery snapshot changed.', 409)
        rows, next_cursor, has_more = service._materialize_encrypted_page(
            session, current.user.id, since, limit, selective=selective)
        if any(event.server_sequence != since + index + 1 for index, (event, _) in enumerate(rows)):
            raise SyncProtocolError('encrypted_sync_event_incomplete', 'Recovery history has a gap.', 409)
        if next_cursor > expected_cursor or has_more != (next_cursor < expected_cursor):
            raise SyncProtocolError('encrypted_sync_event_incomplete', 'Recovery history is incomplete.', 409)
        rows, info = _select_page(session, current.user.id, rows, since, next_cursor, selective)
        page: dict[str, object] = {
            'delivery_version': 1, 'current_cursor': expected_cursor, 'cutover_epoch': expected_epoch,
            'writer_transport_version': 3, 'items': _v3_pull_items(rows, current.user.id),
            'next_cursor': next_cursor, 'has_more': has_more,
        }
        if info is not None:
            page['compatibility'] = info
        if challenges:
            # Bind the ordinary page to this request before the final snapshot and session checks.
            items = jsonable_encoder(page.pop('items'))
            material = {**page, 'items': items, 'challenge': challenges[0],
                        'canonical_user_id': str(current.user.id), 'since': since, 'limit': limit}
            encoder = json.JSONEncoder(sort_keys=True, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
            digest = hashlib.sha256()
            for part in encoder.iterencode(material):
                digest.update(part.encode('utf-8'))
            page['items_sha256'] = digest.hexdigest()
        # A bootstrap can change independently of the sequence. Keep the
        # original page (including its challenge digest) and check both.
        if snapshot is not None and read_project_sync_state(session, current) != snapshot:
            raise SyncProtocolError('recovery_snapshot_changed', 'Recovery snapshot changed.', 409)
        if state() != expected:
            raise SyncProtocolError('recovery_snapshot_changed', 'Recovery snapshot changed.', 409)
        active = session.execute(select(AuthSession.revoked_at, AuthSession.expires_at, User.status)
            .join(User, User.id == AuthSession.user_id)
            .where(AuthSession.id == current.session.id, AuthSession.user_id == current.user.id)).one_or_none()
        if not active or active.revoked_at is not None or active.expires_at <= utc_now() or active.status != 'active':
            raise SyncProtocolError('invalid_token', 'Invalid authentication token.', 401)
    except SyncProtocolError as error:
        raise _error(error) from None
    response.headers['Cache-Control'] = 'no-store'
    response.headers.add_vary_header('Accept')
    response.headers.add_vary_header(_RECOVERY_CHALLENGE)
    response.headers.add_vary_header(_RECOVERY_STATE)
    response.headers.add_vary_header('X-Worta-Selective')
    response.headers.add_vary_header('X-Worta-Game-Reader')
    response.headers.add_vary_header('X-Worta-Sync-Profile')
    return {'state': snapshot, 'page': page} if snapshot is not None else page


@router.post('/ack', status_code=status.HTTP_204_NO_CONTENT)
def ack(request: V3EncryptedSyncAckRequest, http_request: Request,
        current: AuthenticatedUser = Depends(get_current_accepted_user),
        session: Session = Depends(get_cloud_session)) -> None:
    try:
        profile = read_profile(http_request)
        SyncService().ack(session, current.user.id, request.device_id, request.cursor, transport_version=3,
                          accepts_delta=_accepts_document_delta(http_request), accepts_activity=_accepts_activity(http_request), selective=profile == BASELINE_PROFILE)
    except SyncProtocolError as error:
        raise _error(error) from None


@router.post('/account/push', response_model=V3EncryptedSyncPushResponse, openapi_extra={
    'requestBody': {'required': True, 'content': {'application/json': {'schema': _ACCOUNT_PUSH_SCHEMA}}},
})
async def account_push(http_request: Request,
                       catalog_version: int | None = Query(default=None),
                       web_game_version: int | None = Query(default=None),
                       native_game_version: int | None = Query(default=None),
                       expected_cursor: int | None = Query(default=None, ge=0, le=9_007_199_254_740_991),
                       expected_epoch: int | None = Query(default=None, ge=0, le=9_007_199_254_740_991),
                       game_parent: UUID | None = Query(default=None),
                       current: AuthenticatedUser = Depends(get_current_accepted_user),
                       session: Session = Depends(get_cloud_session)) -> V3EncryptedSyncPushResponse:
    web_game = None
    catalog_snapshot = None
    if native_game_version is not None:
        if native_game_version not in (3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24) or any(value is not None for value in (
                catalog_version, web_game_version, expected_cursor, expected_epoch, game_parent)):
            raise _error(SyncProtocolError('game_parameters_invalid', 'Invalid Game parameters.', 422))
    elif catalog_version is not None:
        if (catalog_version != 1 or expected_cursor is None or expected_epoch is None
                or web_game_version is not None or game_parent is not None):
            raise _error(SyncProtocolError('catalog_parameters_invalid', 'Invalid catalog snapshot.', 422))
        catalog_snapshot = (expected_cursor, expected_epoch)
    elif any(value is not None for value in (web_game_version, expected_cursor, expected_epoch, game_parent)):
        # Version 2 creates the first account profile only. Existing trades require a parent.
        if (web_game_version not in (None, 1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 19, 22) or expected_cursor is None or expected_epoch is None
                or (game_parent is None) != (web_game_version == 2)):
            raise _error(SyncProtocolError('web_game_parameters_invalid', 'Invalid Web Game parameters.', 422))
        web_game = (expected_cursor, expected_epoch, game_parent)
    body = await _read_encrypted_push_body(http_request)
    try:
        request = AccountEncryptedPushRequest.model_validate_json(body)
        if native_game_version is not None and (len(request.items) != 1 or request.items[0].event.entity_type != 'account_game'):
            raise _error(SyncProtocolError('game_parameters_invalid', 'Invalid Game batch.', 422))
    except ValidationError as error:
        raise RequestValidationError(error.errors()) from None
    try:
        results, cursor = await run_in_threadpool(SyncService().push_encrypted, session,
            current.user.id, request.device_id, request.items, transport_version=3,
            format_profile=read_profile(http_request), producers=read_producers(http_request, len(request.items)),
            accepts_delta=_accepts_document_delta(http_request), accepts_activity=_accepts_activity(http_request), web_game=web_game, skill_event=web_game_version == 3 or native_game_version == 3,
            consumable_event=web_game_version == 4 or native_game_version == 4, cabinet_event=native_game_version == 5,
            creative_surge_event=web_game_version == 6 or native_game_version == 6,
            awards_event=web_game_version == 7 or native_game_version == 7,
            quests_event=web_game_version == 8 or native_game_version == 8,
            bank_event=web_game_version == 9 or native_game_version == 9,
            weekly_event=web_game_version == 10 or native_game_version == 10,
            sessions_event=web_game_version == 11 or native_game_version == 11,
            specialization_event=web_game_version == 12 or native_game_version == 12,
            daily_event=web_game_version == 13 or native_game_version == 13,
            creative_event=web_game_version == 14 or native_game_version == 14,
            equipment_event=web_game_version == 15 or native_game_version == 15,
            item_effect_event=web_game_version == 16 or native_game_version == 16,
            route_token_event=web_game_version == 17 or native_game_version == 17,
            legacy_buff_event=native_game_version == 18,
            savings_event=native_game_version == 19 or web_game_version == 19,
            merge_event=native_game_version == 20,
            reconcile_event=native_game_version == 21,
            auto_freeze_event=web_game_version == 22 or native_game_version == 22,
            streak_reward_event=native_game_version == 23, activity_event=native_game_version == 24,
            catalog_snapshot=catalog_snapshot)
    except SyncProtocolError as error:
        raise _error(error) from None
    return V3EncryptedSyncPushResponse(results=[SyncPushResult(event_id=row.event_id,
        server_sequence=row.server_sequence, duplicate=row.duplicate) for row in results], current_cursor=cursor)


@router.put('/note-reader-capabilities', status_code=status.HTTP_204_NO_CONTENT)
def note_reader_capabilities(request: ContentNoteReaderCapabilities,
                             current: AuthenticatedUser = Depends(get_current_accepted_user),
                             session: Session = Depends(get_cloud_session)) -> None:
    try:
        SyncService().declare_content_note_reader(session, current.user.id, request)
    except SyncProtocolError as error:
        raise _error(error) from None


@router.get('/note-reader-capabilities', response_model=ContentNoteCapabilityGate)
def note_reader_gate(current: AuthenticatedUser = Depends(get_current_accepted_user),
                     session: Session = Depends(get_cloud_session)) -> ContentNoteCapabilityGate:
    ready, missing = SyncService().content_note_gate(session, current.user.id)
    return ContentNoteCapabilityGate(ready=ready, missing_devices=missing)


@router.put('/map-reader-capabilities', status_code=status.HTTP_204_NO_CONTENT)
def map_reader_capabilities(request: MapReaderCapabilities,
                            current: AuthenticatedUser = Depends(get_current_accepted_user),
                            session: Session = Depends(get_cloud_session)) -> None:
    try:
        SyncService().declare_map_reader(session, current.user.id, request)
    except SyncProtocolError as error:
        raise _error(error) from None


@router.get('/map-reader-capabilities', response_model=ContentNoteCapabilityGate)
def map_reader_gate(current: AuthenticatedUser = Depends(get_current_accepted_user),
                    session: Session = Depends(get_cloud_session)) -> ContentNoteCapabilityGate:
    ready, missing = SyncService().map_gate(session, current.user.id)
    return ContentNoteCapabilityGate(ready=ready, missing_devices=missing)


@router.put('/document-reader-capabilities', status_code=status.HTTP_204_NO_CONTENT)
def document_reader_capabilities(request: DocumentReaderCapabilities,
                            current: AuthenticatedUser = Depends(get_current_accepted_user),
                            session: Session = Depends(get_cloud_session)) -> None:
    try:
        SyncService().declare_document_reader(session, current.user.id, request)
    except SyncProtocolError as error:
        raise _error(error) from None


@router.get('/document-reader-capabilities', response_model=WebDocumentWriteGate | ContentNoteCapabilityGate)
def document_reader_gate(web_document_version: int | None = Query(default=None),
                         current: AuthenticatedUser = Depends(get_current_accepted_user),
                         session: Session = Depends(get_cloud_session)) -> ContentNoteCapabilityGate:
    if web_document_version not in (None, 1):
        raise _error(SyncProtocolError('web_document_parameters_invalid', 'Invalid Web text parameters.', 422))
    ready, missing = SyncService().document_gate(session, current.user.id)
    if web_document_version == 1:
        return WebDocumentWriteGate(ready=ready, missing_devices=missing)
    return ContentNoteCapabilityGate(ready=ready, missing_devices=missing)

@router.put('/progress-reader-capabilities', status_code=status.HTTP_204_NO_CONTENT)
def progress_reader_capabilities(request: ProgressReaderCapabilities,
                            current: AuthenticatedUser = Depends(get_current_accepted_user),
                            session: Session = Depends(get_cloud_session)) -> None:
    try:
        SyncService().declare_progress_reader(session, current.user.id, request)
    except SyncProtocolError as error:
        raise _error(error) from None


@router.get('/progress-reader-capabilities', response_model=WebProgressWriteGate | ContentNoteCapabilityGate)
def progress_reader_gate(web_progress_version: int | None = Query(default=None),
                         current: AuthenticatedUser = Depends(get_current_accepted_user),
                         session: Session = Depends(get_cloud_session)) -> ContentNoteCapabilityGate:
    if web_progress_version not in (None, 1):
        raise _error(SyncProtocolError('web_progress_parameters_invalid', 'Invalid Web Progress parameters.', 422))
    ready, missing = SyncService().progress_gate(session, current.user.id)
    if web_progress_version == 1:
        return WebProgressWriteGate(ready=ready, missing_devices=missing)
    return ContentNoteCapabilityGate(ready=ready, missing_devices=missing)


@router.put('/game-reader-capabilities', status_code=status.HTTP_204_NO_CONTENT)
def game_reader_capabilities(request: GameReaderCapabilities,
                             current: AuthenticatedUser = Depends(get_current_accepted_user),
                             session: Session = Depends(get_cloud_session)) -> None:
    try:
        SyncService().declare_game_reader(session, current.user.id, request)
    except SyncProtocolError as error:
        raise _error(error) from None


@router.get('/game-reader-capabilities', response_model=WebGameWriteGate | ContentNoteCapabilityGate)
def game_reader_gate(web_game_version: int | None = Query(default=None),
                     current: AuthenticatedUser = Depends(get_current_accepted_user),
                     session: Session = Depends(get_cloud_session)) -> ContentNoteCapabilityGate:
    if web_game_version not in (None, 1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24):
        raise _error(SyncProtocolError('web_game_parameters_invalid', 'Invalid Web Game parameters.', 422))
    # Released 6.4 clients send only the version on this advisory GET.
    # Actual writes must also prove the executable and recheck under lock.
    gate = SyncService().game_gate(
        session, current.user.id, skills=web_game_version == 3, consumables=web_game_version == 4,
        cabinet=web_game_version == 5, creative_surge=web_game_version == 6, awards=web_game_version == 7,
        quests=web_game_version == 8, bank=web_game_version == 9, weekly=web_game_version == 10,
        sessions=web_game_version == 11, specialization=web_game_version == 12, daily=web_game_version == 13,
        creative=web_game_version == 14, equipment=web_game_version == 15, item_effect=web_game_version == 16,
        route_token=web_game_version == 17, legacy_buff=web_game_version == 18, savings=web_game_version == 19,
        merge=web_game_version == 20, reconcile=web_game_version == 21, auto_freeze=web_game_version == 22,
        streak_reward=web_game_version == 23, activity=web_game_version == 24, allow_activity_upgrade=True,
    )
    if web_game_version == 1:
        return WebGameWriteGate(ready=gate.ready, missing_devices=gate.missing_devices)
    return ContentNoteCapabilityGate(ready=gate.ready, missing_devices=gate.missing_devices)


@router.put('/cover-reader-capabilities', status_code=status.HTTP_204_NO_CONTENT)
def declare_cover_reader(request: ProjectCoverReaderCapabilities,
                         current: AuthenticatedUser = Depends(get_current_accepted_user),
                         session: Session = Depends(get_cloud_session)) -> None:
    try:
        SyncService().declare_cover_reader(session, current.user.id, request)
    except SyncProtocolError as error:
        raise _error(error) from None


@router.get('/cover-reader-capabilities', response_model=ContentNoteCapabilityGate)
def cover_reader_gate(current: AuthenticatedUser = Depends(get_current_accepted_user),
                      session: Session = Depends(get_cloud_session)) -> ContentNoteCapabilityGate:
    ready, missing = SyncService().cover_gate(session, current.user.id)
    return ContentNoteCapabilityGate(ready=ready, missing_devices=missing)


@router.post('/cover-metadata/push', response_model=V3EncryptedSyncPushResponse, openapi_extra={
    'requestBody': {'required': True, 'content': {'application/json': {'schema': _PUSH_SCHEMA}}},
})
async def cover_metadata_push(http_request: Request,
                         current: AuthenticatedUser = Depends(get_current_accepted_user),
                         session: Session = Depends(get_cloud_session)) -> V3EncryptedSyncPushResponse:
    body = await _read_encrypted_push_body(http_request)
    try:
        request = V3EncryptedSyncPushRequest.model_validate_json(body)
    except ValidationError as error:
        raise RequestValidationError(error.errors()) from None
    try:
        results, cursor = await run_in_threadpool(
            SyncService().push_encrypted, session, current.user.id, request.device_id,
            request.items, transport_version=3,
            format_profile=read_profile(http_request), producers=read_producers(http_request, len(request.items)),
            accepts_delta=_accepts_document_delta(http_request), accepts_activity=_accepts_activity(http_request), metadata_cover=True,
        )
    except SyncProtocolError as error:
        raise _error(error) from None
    return V3EncryptedSyncPushResponse(
        results=[SyncPushResult(event_id=row.event_id, server_sequence=row.server_sequence,
                                duplicate=row.duplicate) for row in results],
        current_cursor=cursor,
    )


@router.put('/compression-reader-capabilities', status_code=status.HTTP_204_NO_CONTENT)
def compression_reader(request: CompressionReaderCapability,
                       current: AuthenticatedUser = Depends(get_current_accepted_user),
                       session: Session = Depends(get_cloud_session)) -> None:
    try:
        SyncService().declare_compression_reader(session, current.user.id, request)
    except SyncProtocolError as error:
        raise _error(error) from None


@router.put('/document-delta-reader-capabilities', status_code=status.HTTP_204_NO_CONTENT)
def document_delta_reader(request: DocumentDeltaReaderCapability,
                          current: AuthenticatedUser = Depends(get_current_accepted_user),
                          session: Session = Depends(get_cloud_session)) -> None:
    try:
        SyncService().declare_document_delta_reader(session, current.user.id, request)
    except SyncProtocolError as error:
        raise _error(error) from None


@router.post('/material-writer', response_model=MaterialWriterGate)
def material_writer(request: MaterialWriterRequest,
                    current: AuthenticatedUser = Depends(get_current_accepted_user),
                    session: Session = Depends(get_cloud_session)) -> MaterialWriterGate:
    try:
        compression, delta = SyncService().authorize_material_seal(session, current.user.id, request)
    except SyncProtocolError as error:
        raise _error(error) from None
    return MaterialWriterGate(compression_id1=compression, document_delta_v1=delta)


@router.get('/compression-reader-capabilities', response_model=ContentNoteCapabilityGate)
def compression_gate(current: AuthenticatedUser = Depends(get_current_accepted_user),
                     session: Session = Depends(get_cloud_session)) -> ContentNoteCapabilityGate:
    ready, missing = SyncService().compression_gate(session, current.user.id)
    return ContentNoteCapabilityGate(ready=ready, missing_devices=missing)


@router.post('/compression-writer', response_model=ContentNoteCapabilityGate)
def compression_writer(request: CompressionWriterRequest,
                       current: AuthenticatedUser = Depends(get_current_accepted_user),
                       session: Session = Depends(get_cloud_session)) -> ContentNoteCapabilityGate:
    try:
        ready, missing = SyncService().authorize_compressed_seal(session, current.user.id, request.device_id)
    except SyncProtocolError as error:
        raise _error(error) from None
    return ContentNoteCapabilityGate(ready=ready, missing_devices=missing)
