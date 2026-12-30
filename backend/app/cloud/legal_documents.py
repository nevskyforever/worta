"""Versioned server authority for worta account-level legal acknowledgements."""
from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Literal, Sequence
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from .models import UserDocumentAcceptance


DocumentType = Literal[
    'user_agreement', 'privacy_policy', 'personal_data_consent', 'beta_terms',
]
AcceptanceMethod = Literal['invitation', 'authenticated_confirmation']

SUPPORTED_DOCUMENT_TYPES: frozenset[str] = frozenset({
    'user_agreement', 'privacy_policy', 'personal_data_consent', 'beta_terms',
})
SUPPORTED_LANGUAGES: frozenset[str] = frozenset({'ru', 'en', 'es', 'de', 'fr', 'pt_BR'})


@dataclass(frozen=True, slots=True)
class LegalDocumentVersion:
    document_id: str
    document_type: DocumentType
    revision: str
    language: str
    title: str
    content: str
    mandatory: bool
    requires_explicit_acceptance: bool
    approved: bool

    @property
    def content_checksum(self) -> str:
        return hashlib.sha256(self.content.encode('utf-8')).hexdigest()


@dataclass(frozen=True, slots=True)
class DocumentConfirmation:
    document_id: str
    revision: str
    content_checksum: str
    language: str


class LegalDocumentError(Exception):
    def __init__(self, code: str, status_code: int = 409) -> None:
        self.code = code
        self.status_code = status_code
        super().__init__(code)


# Shared with the static page builder. Array order and all metadata are part of
# the approved digest, including the distinction between reading and accepting.
_DOCUMENTS = Path(__file__).with_name('documents')
_RELEASES = json.loads((_DOCUMENTS / 'releases.json').read_text(encoding='utf-8'))


def _load_documents(name: str) -> tuple[LegalDocumentVersion, ...]:
    versions = []
    for item in _RELEASES[name]:
        kind = item['type']
        content = (_DOCUMENTS / f"{item['file']}.ru.txt").read_text(encoding='utf-8').strip()
        if not content:
            raise ValueError('Missing legal text.')
        versions.append(LegalDocumentVersion(
            document_id=f'wotra.{kind}', document_type=kind,
            revision=item['revision'], language='ru', title=item['title'], content=content,
            mandatory=kind != 'privacy_policy', requires_explicit_acceptance=kind != 'privacy_policy',
            approved=name == 'warning',
        ))
    return tuple(versions)


DEFAULT_LEGAL_DOCUMENTS = _load_documents('warning')
BETA_WARNING_RU = DEFAULT_LEGAL_DOCUMENTS[0].content
REVIEW_DOCUMENTS = _load_documents('review')
CLOSED_DOCUMENTS = _load_documents('closed')
STABLE_DOCUMENTS = _load_documents('stable')
REGISTRATION_DOCUMENTS = _load_documents('registration')
CHOICE_DOCUMENTS = _load_documents('choice')
DIAGNOSTICS_DOCUMENTS = _load_documents('diagnostics')


def _digest(documents: Sequence[LegalDocumentVersion]) -> str:
    fields = [(doc.document_id, doc.document_type, doc.revision, doc.language, doc.title,
               doc.mandatory, doc.requires_explicit_acceptance, doc.content_checksum)
              for doc in documents]
    return hashlib.sha256(json.dumps(fields, ensure_ascii=False).encode('utf-8')).hexdigest()


def review_digest() -> str:
    return _digest(REVIEW_DOCUMENTS)


def closed_digest() -> str:
    return _digest(CLOSED_DOCUMENTS)


def diagnostics_digest() -> str:
    return _digest(DIAGNOSTICS_DOCUMENTS)


def choice_digest() -> str:
    return _digest(CHOICE_DOCUMENTS)


def registration_digest() -> str:
    return _digest(REGISTRATION_DOCUMENTS)


def stable_digest() -> str:
    return _digest(STABLE_DOCUMENTS)


class LegalDocumentRegistry:
    """Immutable exact-text registry; a changed translation is a new revision."""

    def __init__(self, versions: Sequence[LegalDocumentVersion] = DEFAULT_LEGAL_DOCUMENTS,
                 *, approved_digest: str | None = None) -> None:
        self._versions = tuple(versions)
        self._approved_digest = approved_digest
        keys: set[tuple[str, str, str]] = set()
        for version in self._versions:
            if version.document_type not in SUPPORTED_DOCUMENT_TYPES:
                raise ValueError('Unsupported legal document type.')
            if version.language not in SUPPORTED_LANGUAGES:
                raise ValueError('Unsupported legal document language.')
            key = (version.document_id, version.revision, version.language)
            if key in keys:
                raise ValueError('Duplicate legal document version.')
            keys.add(key)

    @property
    def public_registration_ready(self) -> bool:
        return any(
            self._approved_digest == _digest(documents)
            and self._versions == tuple(replace(doc, approved=True) for doc in documents)
            and tuple(doc.document_type for doc in documents) == ('privacy_policy', 'user_agreement')
            for documents in (STABLE_DOCUMENTS, REGISTRATION_DOCUMENTS, CHOICE_DOCUMENTS, DIAGNOSTICS_DOCUMENTS)
        )

    def current(self, preferred_language: str) -> tuple[LegalDocumentVersion, ...]:
        language = preferred_language if preferred_language in SUPPORTED_LANGUAGES else 'ru'
        approved = [version for version in self._versions if version.approved]
        document_ids = {version.document_id for version in approved}
        selected: list[LegalDocumentVersion] = []
        for document_id in sorted(document_ids):
            candidates = [version for version in approved if version.document_id == document_id]
            latest_revision = candidates[-1].revision
            latest = [version for version in candidates if version.revision == latest_revision]
            localized = [version for version in latest if version.language == language]
            fallback = [version for version in latest if version.language == 'ru']
            usable = localized or fallback
            if not usable:
                continue
            # Registry order is explicit publication order; revision labels are
            # identifiers and are deliberately not interpreted as sortable numbers.
            selected.append(usable[-1])
        return tuple(selected)

    def current_localizations(self) -> tuple[LegalDocumentVersion, ...]:
        """Return every approved localization of each latest published revision."""
        approved = [version for version in self._versions if version.approved]
        selected: list[LegalDocumentVersion] = []
        for document_id in sorted({version.document_id for version in approved}):
            candidates = [version for version in approved if version.document_id == document_id]
            latest_revision = candidates[-1].revision
            selected.extend(version for version in candidates if version.revision == latest_revision)
        return tuple(selected)

    def verify(self, confirmations: Sequence[DocumentConfirmation], preferred_language: str) -> tuple[LegalDocumentVersion, ...]:
        current = self.current(preferred_language)
        required = tuple(version for version in current if version.mandatory)
        if not required:
            raise LegalDocumentError('legal_documents_unavailable', 503)
        supplied = {
            (item.document_id, item.revision, item.content_checksum, item.language)
            for item in confirmations
        }
        if len(supplied) != len(confirmations):
            raise LegalDocumentError('duplicate_document_confirmation', 422)
        expected = {
            (version.document_id, version.revision, version.content_checksum, version.language)
            for version in required
        }
        if supplied != expected:
            raise LegalDocumentError('legal_document_version_changed')
        return required


DEFAULT_LEGAL_DOCUMENT_REGISTRY = LegalDocumentRegistry()


def configured_registry(approved_digest: str | None) -> LegalDocumentRegistry:
    if approved_digest is None:
        return DEFAULT_LEGAL_DOCUMENT_REGISTRY
    for documents in (CLOSED_DOCUMENTS, REVIEW_DOCUMENTS, STABLE_DOCUMENTS, REGISTRATION_DOCUMENTS, CHOICE_DOCUMENTS, DIAGNOSTICS_DOCUMENTS):
        if approved_digest == _digest(documents):
            return LegalDocumentRegistry(tuple(replace(doc, approved=True) for doc in documents),
                                         approved_digest=approved_digest)
    raise ValueError('Configured legal release does not match the reviewed documents.')


class LegalAcceptanceService:
    def __init__(self, registry: LegalDocumentRegistry = DEFAULT_LEGAL_DOCUMENT_REGISTRY) -> None:
        self.registry = registry

    def status(self, session: Session, user_id: UUID, preferred_language: str) -> tuple[tuple[LegalDocumentVersion, ...], tuple[LegalDocumentVersion, ...]]:
        current = self.registry.current(preferred_language)
        if not any(version.mandatory for version in current):
            raise LegalDocumentError('legal_documents_unavailable', 503)
        current_localizations = self.registry.current_localizations()
        accepted = set(session.execute(select(
            UserDocumentAcceptance.document_id,
            UserDocumentAcceptance.revision,
            UserDocumentAcceptance.content_checksum,
            UserDocumentAcceptance.language,
        ).where(UserDocumentAcceptance.user_id == user_id)).all())
        missing = tuple(version for version in current if version.mandatory and not any((
            candidate.document_id, candidate.revision,
            candidate.content_checksum, candidate.language,
        ) in accepted for candidate in current_localizations if (
            candidate.document_id == version.document_id
            and candidate.revision == version.revision
        )))
        return current, missing

    def missing_for_gate(self, session: Session, user_id: UUID) -> tuple[LegalDocumentVersion, ...]:
        """Accept any exact current localization, never an older document revision."""
        approved = list(self.registry.current_localizations())
        if not any(version.mandatory for version in approved):
            raise LegalDocumentError('legal_documents_unavailable', 503)
        accepted = set(session.execute(select(
            UserDocumentAcceptance.document_id,
            UserDocumentAcceptance.revision,
            UserDocumentAcceptance.content_checksum,
            UserDocumentAcceptance.language,
        ).where(UserDocumentAcceptance.user_id == user_id)).all())
        missing: list[LegalDocumentVersion] = []
        for document_id in sorted({version.document_id for version in approved}):
            candidates = [version for version in approved if version.document_id == document_id]
            current = candidates
            if not any(version.mandatory for version in current):
                continue
            if not any((
                version.document_id, version.revision, version.content_checksum, version.language,
            ) in accepted for version in current):
                missing.append(next(
                    (version for version in current if version.language == 'ru'), current[0],
                ))
        return tuple(missing)

    def record(self, session: Session, *, user_id: UUID,
               confirmations: Sequence[DocumentConfirmation], preferred_language: str,
               method: AcceptanceMethod) -> tuple[LegalDocumentVersion, ...]:
        versions = self.registry.verify(confirmations, preferred_language)
        for version in versions:
            statement = insert(UserDocumentAcceptance).values(
                user_id=user_id,
                document_type=version.document_type,
                document_id=version.document_id,
                revision=version.revision,
                content_checksum=version.content_checksum,
                language=version.language,
                acceptance_method=method,
            ).on_conflict_do_nothing(constraint='uq_user_document_acceptance_exact')
            session.execute(statement)
        return versions
