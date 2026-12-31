"""Compatibility metadata, separate from the frozen encrypted sync envelopes."""
from __future__ import annotations

import re

from fastapi import HTTPException, Request


BASELINE_PROFILE = 1  # Formats supported by worta 6.2.0.
_VERSION = re.compile(r'(?:0|[1-9][0-9]{0,3})(?:\.(?:0|[1-9][0-9]{0,3})){2}')


def require_supported_profile(profile: int | None) -> None:
    # Unmarked records predate profile negotiation. Existing codec and reader
    # checks still apply to them, including the document delta admission gate.
    if profile not in (None, BASELINE_PROFILE):
        raise HTTPException(409, detail={'code': 'sync_format_unsupported'})


def read_profile(request: Request) -> int | None:
    values = request.headers.getlist('X-Worta-Sync-Profile')
    if not values:
        return None
    if len(values) != 1 or not re.fullmatch('[1-9][0-9]*', values[0]):
        raise HTTPException(422, detail={'code': 'sync_profile_invalid'})
    if values[0] != str(BASELINE_PROFILE):
        raise HTTPException(409, detail={'code': 'sync_format_unsupported'})
    return BASELINE_PROFILE


def read_producers(request: Request, count: int) -> list[str | None]:
    """Keep provenance in batch order. '-' explicitly means unknown."""
    profile = read_profile(request)
    headers = request.headers.getlist('X-Worta-Producers')
    if not headers and (profile is None or count == 0):
        return [None] * count
    if profile is None or len(headers) != 1 or len(headers[0]) > count * 20:
        raise HTTPException(422, detail={'code': 'sync_producers_invalid'})
    values = headers[0].split(',')
    if len(values) != count or any(value != '-' and not _VERSION.fullmatch(value) for value in values):
        raise HTTPException(422, detail={'code': 'sync_producers_invalid'})
    return [None if value == '-' else value for value in values]
