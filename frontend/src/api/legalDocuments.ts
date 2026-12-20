import { apiRequest } from './client'
import { isSupportedLanguage } from '@/i18n/language'
import type { SupportedLanguage } from '@/types/api'

export interface LegalDocument {
  document_id: string
  document_type: 'user_agreement' | 'privacy_policy' | 'personal_data_consent' | 'beta_terms'
  revision: string
  content_checksum: string
  language: SupportedLanguage
  title: string
  content: string
  mandatory: boolean
  requires_explicit_acceptance: boolean
  accepted: boolean
}

export interface LegalDocumentStatus {
  activity_mode?: 'aggregate_v2' | null
  documents: LegalDocument[]
  missing_required_document_ids: string[]
}

export interface LegalDocumentConfirmation {
  document_id: string
  revision: string
  content_checksum: string
  language: SupportedLanguage
}

export function confirmationFor(document: LegalDocument): LegalDocumentConfirmation {
  return {
    document_id: document.document_id,
    revision: document.revision,
    content_checksum: document.content_checksum,
    language: document.language,
  }
}

export function publicLegalDocuments(language: SupportedLanguage, signal?: AbortSignal): Promise<LegalDocumentStatus> {
  return apiRequest(`/api/v1/legal/documents/public?language=${encodeURIComponent(language)}`, {
    credentials: 'omit', signal,
  })
}

// Registration and invitations must never confirm a blank document or reuse
// one checkbox for two revisions. The server verifies the exact set on submit.
export function canConfirmDocuments(documents: readonly LegalDocument[]): boolean {
  return Array.isArray(documents) && documents.some(item => item?.mandatory === true)
    && new Set(documents.map(item => item?.document_id)).size === documents.length
    && documents.every(item => item && [item.document_id, item.revision, item.title, item.content]
      .every(value => typeof value === 'string' && value.trim())
      && typeof item.content_checksum === 'string' && /^[a-f0-9]{64}$/.test(item.content_checksum)
      && isSupportedLanguage(item.language)
      && ['user_agreement', 'privacy_policy', 'personal_data_consent', 'beta_terms'].includes(item.document_type)
      && typeof item.mandatory === 'boolean' && (!item.mandatory || item.requires_explicit_acceptance === true))
}

function authorization(accessToken: string): Headers {
  return new Headers({ Authorization: `Bearer ${accessToken}` })
}

export const legalDocumentsApi = {
  status(accessToken: string, language: SupportedLanguage): Promise<LegalDocumentStatus> {
    return apiRequest(`/api/v1/legal/documents/status?language=${encodeURIComponent(language)}`, {
      headers: authorization(accessToken),
    })
  },
  accept(accessToken: string, language: SupportedLanguage,
    documents: LegalDocumentConfirmation[]): Promise<LegalDocumentStatus> {
    return apiRequest('/api/v1/legal/documents/accept', {
      method: 'POST',
      headers: authorization(accessToken),
      body: { language, documents },
    })
  },
}
