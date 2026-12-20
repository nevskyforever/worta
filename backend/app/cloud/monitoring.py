"""Aggregate host telemetry on the server. No user or route labels reach Prometheus."""
from __future__ import annotations

import json
import math
import os
import time
from datetime import datetime, timezone
from http.client import HTTPConnection, HTTPException as HTTPError
from threading import Lock
from urllib.parse import urlencode

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from prometheus_client import CONTENT_TYPE_LATEST, CollectorRegistry, Counter, Histogram, generate_latest
from pydantic import BaseModel, ConfigDict
from sqlalchemy import delete, func, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from ..dependencies import AuthenticatedUser, get_cloud_session, get_current_accepted_user, get_current_admin
from .legal_documents import DEFAULT_LEGAL_DOCUMENT_REGISTRY
from .models import User, UserActivity, UserDocumentAcceptance
from .schemas import LegalDocumentConfirmation

router = APIRouter()
# Period, chart step, distinct-account bucket (s).
WINDOWS = {'1h': (3600, 60, 300), '24h': (86400, 900, 3600),
           '7d': (604800, 5400, 86400), '30d': (2592000, 21600, 86400)}
REGISTRY = CollectorRegistry()
REQUESTS = Counter('worta_requests', 'Completed API requests', registry=REGISTRY)
FAILURES = Counter('worta_errors', 'Server errors', registry=REGISTRY)
DURATION = Histogram('worta_latency_seconds', 'Time to API response headers', registry=REGISTRY,
                     buckets=(.005, .01, .025, .05, .075, .1, .15, .2, .3, .5, 1, 2, 5, 10, 30))
CPU = '100 * (1 - avg(rate(node_cpu_seconds_total{mode="idle"}[2m])))'
RAM = '100 * (1 - node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes)'


class ApiMeasurements:
    """Fixed cardinality, no request bodies, accounts, URL parameters or IP labels."""

    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        path = scope.get('path', '')
        if scope['type'] != 'http' or not path.startswith('/api/') or path.startswith('/api/v1/admin/'):
            await self.app(scope, receive, send)
            return
        start = time.monotonic()
        recorded = False

        def observe(status: int) -> None:
            nonlocal recorded
            if recorded:
                return
            recorded = True
            REQUESTS.inc()
            if status >= 500:
                FAILURES.inc()
            DURATION.observe(time.monotonic() - start)

        async def measured_send(message: Message) -> None:
            if message['type'] == 'http.response.start':
                observe(message['status'])
            await send(message)
        try:
            await self.app(scope, receive, measured_send)
        except Exception:
            observe(500)
            raise


@router.get('/internal/metrics', include_in_schema=False)
def scrape(request: Request) -> Response:
    # Not routed by the public reverse proxy. An additional host check rejects
    # forwarded requests even if the proxy is on the application host.
    if (os.getenv('WORTA_MONITORING') != '1' or not request.client
            or request.client.host not in {'127.0.0.1', '::1'}
            or request.headers.get('host') != '127.0.0.1:8000'):
        raise HTTPException(404)
    return Response(generate_latest(REGISTRY), headers={'Content-Type': CONTENT_TYPE_LATEST,
                                                        'Cache-Control': 'no-store'})


class ActivityRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    consent: LegalDocumentConfirmation


@router.post('/api/v1/account/activity', status_code=204)
def record_activity(payload: ActivityRequest, request: Request,
                    current: AuthenticatedUser = Depends(get_current_accepted_user),
                    session: Session = Depends(get_cloud_session)) -> Response:
    if current.session.admin_mode:
        raise HTTPException(403)
    consent = payload.consent
    registry = getattr(request.app.state, 'legal_document_registry', DEFAULT_LEGAL_DOCUMENT_REGISTRY)
    version = next((item for item in registry.current(consent.language)
                    if item.document_id == 'wotra.activity_consent'), None)
    if (version is None or version.mandatory or not version.requires_explicit_acceptance
            or version.document_type != 'personal_data_consent' or not version.content.strip()
            or version.document_id != consent.document_id or version.language != consent.language
            or version.revision != consent.revision or version.content_checksum != consent.content_checksum):
        raise HTTPException(409, detail={'code': 'legal_document_version_changed'})
    # Evidence is historical. Each request still requires the exact current
    # opt-in, independent of the mandatory documents for workspace access.
    session.execute(insert(UserDocumentAcceptance).values(
        user_id=current.user.id, document_id=version.document_id, document_type=version.document_type,
        revision=version.revision, content_checksum=version.content_checksum, language=version.language,
        acceptance_method='authenticated_confirmation',
    ).on_conflict_do_nothing(constraint='uq_user_document_acceptance_exact'))
    now = int(time.time())
    minute = now // 60
    # Identity and time always come from the server.
    statement = insert(UserActivity).values(user_id=current.user.id, minute=minute, seen_at=now)
    session.execute(statement.on_conflict_do_update(
        index_elements=[UserActivity.minute, UserActivity.user_id],
        set_={'seen_at': now}, where=UserActivity.seen_at < now))
    session.execute(delete(UserActivity).where(UserActivity.minute < minute - 30 * 1440))
    session.commit()
    return Response(status_code=204)


def _values(query: str, now: int, duration: int = 0, step: int = 0) -> list[list[float]]:
    params = {'query': query, 'timeout': '2s'}
    if duration:
        params.update(start=str(now - duration), end=str(now), step=str(step))
        endpoint = 'query_range'
    else:
        params['time'] = str(now)
        endpoint = 'query'
    connection = HTTPConnection('127.0.0.1', 19090, timeout=2.5)
    try:
        connection.request('GET', f'/api/v1/{endpoint}?' + urlencode(params))
        result = connection.getresponse()
        if result.status != 200:
            raise OSError('Metrics source unavailable')
        data = json.loads(result.read(256 * 1024))
        rows = data['data']['result']
        if not rows:
            return []
        values = rows[0]['values'] if duration else [rows[0]['value']]
        return [[int(ts), float(v)] for ts, v in values if math.isfinite(float(v))]
    finally:
        connection.close()


def _collect(now: int, duration: int, step: int, bucket: int) -> dict:
    def scalar(query: str) -> float | None:
        samples = _values(query, now)
        return samples[-1][1] if samples else None

    def increases(counter: str, seconds: int) -> str:
        return f'increase({counter}[{seconds}s])'

    def p95(seconds: int) -> str:
        return '1000 * histogram_quantile(0.95, ' + increases('worta_latency_seconds_bucket', seconds) + ')'

    host = {}
    api = {}
    if scalar('up{job="host"}') == 1:
        host = {
            'cpu': _values(CPU, now, duration, step), 'memory': _values(RAM, now, duration, step),
            'cores': scalar('count(node_cpu_seconds_total{mode="idle"})'),
            'available': scalar('node_memory_MemAvailable_bytes'),
            'total': scalar('node_memory_MemTotal_bytes'),
            'disk_free': scalar('node_filesystem_avail_bytes{mountpoint="/"}'),
            'disk_size': scalar('node_filesystem_size_bytes{mountpoint="/"}'),
            'sampled_at': scalar('timestamp(node_memory_MemAvailable_bytes)'),
        }
    if scalar('up{job="api"}') == 1:
        api = {
            'requests': scalar(increases('worta_requests_total', duration)),
            'errors': scalar(increases('worta_errors_total', duration)),
            'latency': scalar(p95(duration)),
            'latencies': _values(p95(bucket), now, duration, bucket),
            'coverage': scalar(f'sum_over_time(up{{job="api"}}[{duration}s])'),
        }
    return {'host': host, 'api': api, 'sampled': now}


_lock = Lock()
_cached: dict[str, dict] = {}


def telemetry(span: str, now: int) -> dict:
    if os.getenv('WORTA_MONITORING') != '1':
        return {}
    with _lock:
        item = _cached.get(span)
        if item is not None and 0 <= now - item['sampled'] < 15:
            return item
        try:
            item = _collect(now, *WINDOWS[span])
        except (HTTPError, OSError, KeyError, ValueError, TypeError, IndexError):
            item = {'host': {}, 'api': {}, 'sampled': now}
        _cached[span] = item
        return item


@router.get('/api/v1/admin/monitoring')
def overview(span: str = '24h', admin: AuthenticatedUser = Depends(get_current_admin),
             session: Session = Depends(get_cloud_session)) -> dict:
    if span not in WINDOWS:
        raise HTTPException(422, 'Invalid period')
    duration, step, bucket = WINDOWS[span]
    now = int(time.time())
    start = now - duration
    since = datetime.fromtimestamp(start, timezone.utc)
    total, new, active, waiting, blocked = session.execute(select(
        func.count(User.id), func.count(User.id).filter(User.created_at > since),
        *(func.count(User.id).filter(User.status == flag) for flag in ('active', 'pending', 'blocked'))
    )).one()
    registered_bucket = func.floor((func.extract('epoch', User.created_at) - start) / bucket)
    registrations = session.execute(select(registered_bucket, func.count()).where(
        User.created_at > since).group_by(registered_bucket)).all()
    activity = UserActivity
    selected = (activity.minute >= start // 60) & (activity.seen_at > start) & (activity.seen_at <= now)
    unique = func.count(func.distinct(activity.user_id))
    distinct, recent = session.execute(select(
        unique, unique.filter(activity.seen_at > now - 300)).where(selected)).one()
    index = func.floor((activity.seen_at - start - 1) / bucket)
    daily = session.execute(select(index, unique).where(selected).group_by(index)).all()
    last_hour = func.floor((activity.seen_at - now + 3599) / 300)
    short = session.execute(select(last_hour, unique).where(
        activity.minute >= (now - 3600) // 60, activity.seen_at > now - 3600,
        activity.seen_at <= now).group_by(last_hour)).all()
    session.rollback()  # Release the DB connection before contacting the metrics service.
    def series(rows, size: int) -> list[int]:
        points = [0] * size
        for offset, count in rows:
            points[min(size - 1, max(0, int(offset)))] += count
        return points
    registration_curve = [total - new]
    for value in series(registrations, duration // bucket):
        registration_curve.append(registration_curve[-1] + value)
    return {
        'timestamp': now, 'start': start, 'step': step, 'bucket': bucket, 'span': span,
        'total': total, 'new': new, 'enabled': active, 'waiting': waiting, 'blocked': blocked,
        'registrations': registration_curve, 'unique': distinct, 'recent': recent,
        'activity': series(daily, duration // bucket), 'last_hour': series(short, 12),
        **telemetry(span, now),
    }
