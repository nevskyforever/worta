"""Versioned server authority for WORTA account-level legal acknowledgements."""
from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, replace
from datetime import datetime
from pathlib import Path
from typing import Literal, Sequence
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from .models import UserDocumentAcceptance
from .tokens import ACCESS_TOKEN_LIFETIME, utc_now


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


BETA_WARNING_RU = """Вы участвуете в закрытом тестировании worta.

Приложение находится в разработке. Возможны ошибки, временная недоступность функций и сервиса, проблемы с синхронизацией, повреждение или потеря данных.

Не рекомендуется хранить единственные экземпляры важных материалов в тестовой версии. Регулярно создавайте резервные копии.

Перед продолжением ознакомьтесь с условиями тестирования и подтвердите их принятие"""


# The previous, approved beta warning remains the only legacy document.
# A legal release is opt-in. The publication digest covers even checkbox flags.
DEFAULT_LEGAL_DOCUMENTS: tuple[LegalDocumentVersion, ...] = (
    LegalDocumentVersion(
        document_id='wotra.beta_terms',
        document_type='beta_terms',
        revision='private-beta-warning-brand-2',
        language='ru',
        title='Закрытое тестирование worta',
        content=BETA_WARNING_RU,
        mandatory=True,
        requires_explicit_acceptance=True,
        approved=True,
    ),
)


class LegalDocumentRegistry:
    """Immutable exact-text registry; a changed translation is a new revision."""

    def __init__(self, versions: Sequence[LegalDocumentVersion] = DEFAULT_LEGAL_DOCUMENTS,
                 *, published_at: datetime | None = None) -> None:
        self._versions = tuple(versions)
        self._published_at = published_at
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

    def for_access(self, authorized_at: datetime) -> LegalDocumentRegistry:
        # Only the first transition from the existing beta. A server-side login,
        # restore or refresh advances last_used_at. No browser-supplied timestamp.
        # Never extend a session or change the required beta evidence.
        if (self._published_at is not None
                and authorized_at < self._published_at <= utc_now() < authorized_at + ACCESS_TOKEN_LIFETIME):
            return DEFAULT_LEGAL_DOCUMENT_REGISTRY
        return self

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


def _review_set() -> tuple[LegalDocumentVersion, ...]:
    folder = Path(__file__).with_name('documents')

    def version(filename: str, kind: DocumentType, title: str, *,
                revision: str, required: bool = True) -> LegalDocumentVersion:
        body = (folder / f'{filename}.ru.txt').read_text(encoding='utf-8').strip()
        if not body:
            raise ValueError('Missing legal text.')
        return LegalDocumentVersion(
            document_id=f'wotra.{kind}', document_type=kind,
            revision=revision, language='ru', title=title, content=body,
            mandatory=required, requires_explicit_acceptance=kind != 'privacy_policy',
            approved=False,
        )

    return (
        version('privacy', 'privacy_policy', 'Политика обработки персональных данных worta',
                revision='2026-12-20.1', required=False),
        version('agreement', 'user_agreement', 'Пользовательское соглашение облачного сервиса worta',
                revision='2026-12-20.2'),
        *DEFAULT_LEGAL_DOCUMENTS,
    )


REVIEW_DOCUMENTS = _review_set()


def review_digest() -> str:
    fields = [(doc.document_id, doc.document_type, doc.revision, doc.language, doc.title,
               doc.mandatory, doc.requires_explicit_acceptance, doc.content_checksum)
              for doc in REVIEW_DOCUMENTS]
    return hashlib.sha256(json.dumps(fields, ensure_ascii=False).encode('utf-8')).hexdigest()


def configured_registry(approved_digest: str | None, published_at: str | None = None) -> LegalDocumentRegistry:
    if approved_digest is None and published_at is None:
        return DEFAULT_LEGAL_DOCUMENT_REGISTRY
    if approved_digest != review_digest():
        raise ValueError('Configured legal release does not match the reviewed documents.')
    start = datetime.fromisoformat(published_at) if published_at is not None else None
    if start is not None and (start.tzinfo is None or start > utc_now()):
        raise ValueError('Publication time must be an absolute time in the past.')
    return LegalDocumentRegistry(tuple(replace(doc, approved=True) for doc in REVIEW_DOCUMENTS),
                                 published_at=start)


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
