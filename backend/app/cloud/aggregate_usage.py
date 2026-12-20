"""Publication gate. The optional operator module is distributed separately."""
from __future__ import annotations

from dataclasses import replace
from typing import Protocol
from uuid import UUID

from fastapi import Request

from .legal_documents import LegalDocumentRegistry, REVIEW_DOCUMENTS, review_digest


MODE = 'aggregate_v2'


class UsageService(Protocol):
    registry: LegalDocumentRegistry
    available: bool

    def record(self, account: UUID) -> None: ...
    def report(self, now: int, duration: int, bucket: int) -> dict: ...
    async def maintain(self) -> None: ...


def configured_usage(registry: LegalDocumentRegistry, approval: str | None) -> UsageService | None:
    if approval is None:
        return None
    approved = {replace(doc, approved=True) for doc in REVIEW_DOCUMENTS}
    if approval != review_digest() or set(registry.current_localizations()) != approved:
        raise ValueError('Aggregate usage requires the exact published legal release.')
    try:
        from ._usage_private import AggregateUsage, MODE as implementation_mode
    except ImportError as error:
        raise ValueError('This build has no approved statistics service.') from error
    if implementation_mode != MODE:
        raise ValueError('Statistics service version mismatch.')
    return AggregateUsage(registry)


def current_usage(request: Request) -> UsageService | None:
    state = request.app.state
    usage = getattr(state, 'aggregate_usage', None)
    if usage is None or not usage.available or usage.registry is not getattr(state, 'legal_document_registry', None):
        return None
    return usage
