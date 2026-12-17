import { shallowRef } from 'vue'
import { ApiError } from './client'

export interface TotpProof {
  challenge: string
  code: string
}

export type TotpProblem = 'totp_invalid' | 'totp_expired' | 'totp_unavailable' | 'totp_limited'

interface PendingTotp {
  uri?: string
  problem?: TotpProblem
  verify(code: string): Promise<TotpProblem | undefined>
  cancel(): void
}

// In-memory only. The dialog never receives access tokens or account passwords.
export const pendingTotp = shallowRef<PendingTotp | null>(null)
let attempt = 0

export function cancelTotpLogin() {
  attempt++
  pendingTotp.value?.cancel()
}

export async function loginWithTotp<T>(initial: Promise<T>, verify: (proof: TotpProof) => Promise<T>): Promise<T> {
  cancelTotpLogin()
  const expected = attempt
  try {
    return await initial
  } catch (error) {
    if (!(error instanceof ApiError) || !['totp_required', 'totp_limited', 'totp_unavailable'].includes(error.code)) throw error
    // A late password response must not expose the setup QR on a different route.
    if (expected !== attempt) throw new ApiError(401, 'totp_cancelled', '')
    const detail = (error.details as { detail?: Record<string, unknown> })?.detail
    const challenge = detail?.challenge
    if (error.code === 'totp_required' && (typeof challenge !== 'string' || !challenge)) throw error
    const uri = typeof detail?.uri === 'string' ? detail.uri : undefined
    return new Promise<T>((resolve, reject) => {
      const current: PendingTotp = {
        uri,
        problem: error.code === 'totp_limited' || error.code === 'totp_unavailable' ? error.code : undefined,
        cancel() {
          if (pendingTotp.value === current) pendingTotp.value = null
          reject(new ApiError(401, 'totp_cancelled', ''))
        },
        async verify(code) {
          if (pendingTotp.value !== current || typeof challenge !== 'string') return 'totp_expired'
          try {
            const result = await verify({ challenge, code })
            if (pendingTotp.value === current) {
              pendingTotp.value = null
              resolve(result)
            }
          } catch (reason) {
            if (reason instanceof ApiError) {
              switch (reason.code) {
                case 'totp_limited': case 'totp_invalid': case 'totp_unavailable': case 'totp_expired':
                  return reason.code
              }
            }
            if (pendingTotp.value === current) pendingTotp.value = null
            reject(reason)
          }
        },
      }
      pendingTotp.value = current
    })
  }
}
