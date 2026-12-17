import { apiRequest } from './client'
import type { LegalDocumentConfirmation, LegalDocumentStatus } from './legalDocuments'
import type { SupportedLanguage } from '@/types/api'

export interface InvitationDetails extends LegalDocumentStatus {
  email?: string
  username?: string | null
  admin_level?: 1 | 2 | 3 | null
  totp?: { challenge: string; uri: string } | null
}

export interface InvitationProof {
  username?: string
  challenge?: string
  code?: string
}

/** The invitation secret stays in memory and is never persisted by this client. */
export const invitationApi = {
  documents: (token: string, language: SupportedLanguage) => apiRequest<InvitationDetails>(
    '/api/v1/auth/invitations/documents', { method: 'POST', body: { token, language } },
  ),
  available: (token: string, username: string) => apiRequest<{ available: boolean }>(
    '/api/v1/auth/invitations/username', { method: 'POST', body: { token, username } },
  ),
  accept: (token: string, password: string, language: SupportedLanguage,
    documents: LegalDocumentConfirmation[], proof?: InvitationProof) => apiRequest<{ code: string; username: string }>(
    '/api/v1/auth/invitations/accept', {
      method: 'POST', body: { token, password, language, documents, ...proof },
    },
  ),
}
