"""Owner-only bridge to the diagnostics service. Never forward the browser's headers."""
from __future__ import annotations

import http.client
import json
import os
import socket
from datetime import date
from threading import BoundedSemaphore
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from ..dependencies import AuthenticatedUser, get_cloud_session, get_current_admin
from .admin_access import require_access

_SOCKET = '/run/worta-diagnostics-admin.sock'
_MAX_UPDATES = 512 * 1024
_MAX_SUMMARY = 4 * 1024 * 1024
# A full report may be several MiB. Never queue a backlog in the cloud workers.
_SLOT = BoundedSemaphore(1)

Version = Annotated[str, Field(pattern=r'^(?:(?:0|[1-9][0-9]{0,3})\.){2}(?:0|[1-9][0-9]{0,3})$')]
Code = Annotated[str, Field(pattern=r'^[A-Za-z0-9_.-]{1,96}$')]
Day = Annotated[str, Field(pattern=r'^[0-9]{4}-[0-9]{2}-[0-9]{2}$')]
Positive = Annotated[int, Field(ge=1, le=9_007_199_254_740_991)]


class _Record(BaseModel):
    model_config = ConfigDict(strict=True, extra='forbid')


class _Status(_Record):
    id: str = Field(pattern=r'^[0-9a-f]{32}$')
    revision: Positive
    status: Literal['new', 'in_progress', 'fixed', 'reopened']
    fixed_version: Version | None

    @model_validator(mode='after')
    def require_fix_version(self):
        if (self.status == 'fixed') != (self.fixed_version is not None):
            raise ValueError('Invalid fix version')
        return self


class _Changes(_Record):
    version: int = Field(alias='schema', ge=1, le=1)
    updates: list[_Status] = Field(min_length=1, max_length=2000)

    @model_validator(mode='after')
    def unique_ids(self):
        if len({item.id for item in self.updates}) != len(self.updates):
            raise ValueError('Duplicate group')
        return self


class _Count(_Record):
    date: Day
    version: Version
    count: Positive


class _Issue(_Status):
    platform: Literal['web', 'windows', 'macos-arm64', 'macos-x64']
    subsystem: Code
    operation: Code
    location: Code
    error: Code
    daily: list[_Count] = Field(min_length=1, max_length=30000)


class _Summary(_Record):
    version: int = Field(alias='schema', ge=1, le=1)
    start: Day = Field(alias='from')
    to: Day
    issues: list[_Issue] = Field(max_length=2000)

    @model_validator(mode='after')
    def valid_window(self):
        if (date.fromisoformat(self.to) - date.fromisoformat(self.start)).days != 29:
            raise ValueError('Invalid window')
        if len({i.id for i in self.issues}) != len(self.issues) or sum(len(i.daily) for i in self.issues) > 30000:
            raise ValueError('Invalid groups')
        for issue in self.issues:
            keys = {(item.date, item.version) for item in issue.daily}
            if len(keys) != len(issue.daily):
                raise ValueError('Duplicate counts')
            for day, _ in keys:
                if not self.start <= date.fromisoformat(day).isoformat() <= self.to:
                    raise ValueError('Date outside window')
        return self


def _owner(admin: AuthenticatedUser = Depends(get_current_admin),
           session: Session = Depends(get_cloud_session)) -> None:
    require_access(session, admin, owner_only=True)
    session.rollback()  # Release the pooled connection before any diagnostic I/O.
    if os.environ.get('WORTA_DIAGNOSTICS_ADMIN') != '1':
        raise HTTPException(503, detail={'code': 'diagnostics_disabled'})


router = APIRouter(prefix='/api/v1/admin/diagnostics', tags=['cloud administration'],
                   dependencies=[Depends(_owner)])


class _LocalConnection(http.client.HTTPConnection):
    def connect(self) -> None:
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(2)
        self.sock.connect(_SOCKET)


def _unavailable() -> HTTPException:
    return HTTPException(503, detail={'code': 'diagnostics_unavailable'})


def _exchange(changes: _Changes | None = None) -> Response:
    if not hasattr(socket, 'AF_UNIX') or not _SLOT.acquire(blocking=False):
        raise _unavailable()
    connection = _LocalConnection('localhost')
    try:
        if changes is None:
            connection.request('GET', '/summary')
        else:
            body = changes.model_dump_json(by_alias=True).encode()
            connection.request('POST', '/statuses', body, {'Content-Type': 'application/json'})
        with connection.getresponse() as result:
            if changes and result.status in (400, 409, 413):
                code = 'diagnostics_changed' if result.status == 409 else 'diagnostics_invalid'
                raise HTTPException(result.status, detail={'code': code})
            limit = _MAX_SUMMARY if changes is None else 128
            size = int(result.getheader('Content-Length', '-1'))
            if (result.status != 200 or not 0 < size <= limit or result.getheader('Transfer-Encoding')
                    or result.headers.get_content_type() != 'application/json'):
                raise _unavailable()
            raw = result.read()
            if changes is None:
                summary = _Summary.model_validate_json(raw)
                return Response(summary.model_dump_json(by_alias=True), media_type='application/json')
            ack = json.loads(raw, object_pairs_hook=_unique_fields)
            if ack != {'updated': len(changes.updates)} or type(ack['updated']) is not int:
                raise _unavailable()
            return Response(raw, media_type='application/json')
    except (OSError, http.client.HTTPException, ValueError, RecursionError):
        raise _unavailable() from None
    finally:
        connection.close()
        _SLOT.release()


@router.get('/summary')
def summary() -> Response:
    return _exchange()


def _unique_fields(items: list[tuple[str, object]]) -> dict[str, object]:
    result = dict(items)
    if len(result) != len(items):
        raise ValueError('Duplicate field')
    return result


@router.post('/statuses')
async def statuses(request: Request) -> Response:
    if request.headers.get('content-type', '').split(';')[0].strip().lower() != 'application/json':
        raise HTTPException(415, detail={'code': 'diagnostics_invalid'})
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > _MAX_UPDATES:
            raise HTTPException(413, detail={'code': 'diagnostics_invalid'})
        body.extend(chunk)
    try:
        changes = _Changes.model_validate(json.loads(body, object_pairs_hook=_unique_fields))
    except (ValueError, RecursionError):
        raise HTTPException(422, detail={'code': 'diagnostics_invalid'}) from None
    return await run_in_threadpool(_exchange, changes)
