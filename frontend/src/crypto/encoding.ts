import {
  AAD_VERSION,
  CONTEXT_VERSION,
  CRYPTO_VERSION,
  MAX_ENTITY_TYPE_BYTES,
  MAX_IDENTIFIER_BYTES,
  OBJECT_AAD_DOMAIN,
  OBJECT_KEY_CONTEXT_DOMAIN,
} from './constants'
import { CryptoError } from './errors'
import type { ObjectCryptoContext } from './types'

const encoder = new TextEncoder()

function hasUnpairedSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      index += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

function encodeRequired(value: string, maximumBytes: number): Uint8Array {
  if (typeof value !== 'string' || value.length === 0 || hasUnpairedSurrogate(value)) {
    throw new CryptoError('invalid_format')
  }
  const bytes = encoder.encode(value)
  if (bytes.length === 0 || bytes.length > maximumBytes) throw new CryptoError('invalid_format')
  return bytes
}

function concatenate(parts: readonly Uint8Array[]): Uint8Array {
  const length = parts.reduce((total, part) => total + part.length, 0)
  const result = new Uint8Array(length)
  let offset = 0
  for (const part of parts) {
    result.set(part, offset)
    offset += part.length
  }
  return result
}

function contextFields(context: ObjectCryptoContext): Uint8Array[] {
  return [
    encodeRequired(context.userId, MAX_IDENTIFIER_BYTES),
    encodeRequired(context.projectId, MAX_IDENTIFIER_BYTES),
    encodeRequired(context.entityId, MAX_IDENTIFIER_BYTES),
    encodeRequired(context.entityType, MAX_ENTITY_TYPE_BYTES),
  ]
}

const keyPrefix = concatenate([encoder.encode(OBJECT_KEY_CONTEXT_DOMAIN), Uint8Array.of(CONTEXT_VERSION, CRYPTO_VERSION)])
const aadPrefix = concatenate([encoder.encode(OBJECT_AAD_DOMAIN), Uint8Array.of(AAD_VERSION, CRYPTO_VERSION)])

function encodeDomainSeparatedContext(prefix: Uint8Array, fields: Uint8Array[]) {
  const size = fields.reduce((total, field) => total + 4 + field.length, prefix.length)
  const output = new Uint8Array(size)
  const view = new DataView(output.buffer)
  output.set(prefix)
  let offset = prefix.length
  for (const field of fields) {
    view.setUint32(offset, field.length, false)
    output.set(field, offset + 4)
    offset += 4 + field.length
  }
  return output
}

/** Snapshot all four identities once, before the asynchronous HKDF step. */
export function encodeObjectContexts(context: ObjectCryptoContext) {
  const fields = contextFields(context)
  return {
    info: encodeDomainSeparatedContext(keyPrefix, fields),
    aad: encodeDomainSeparatedContext(aadPrefix, fields),
  }
}

/** Fixed bytes: ASCII domain, one format byte, one crypto byte, then four u32be UTF-8 fields. */
export function encodeObjectKeyContext(context: ObjectCryptoContext): Uint8Array {
  return encodeDomainSeparatedContext(keyPrefix, contextFields(context))
}

/** Object AEAD AAD uses the same stable identity fields, but an independent domain/version. */
export function encodeObjectAad(context: ObjectCryptoContext): Uint8Array {
  return encodeDomainSeparatedContext(aadPrefix, contextFields(context))
}

export function encodeFixedAad(domain: string): Uint8Array {
  return concatenate([encoder.encode(domain), Uint8Array.of(CRYPTO_VERSION)])
}

export function utf8Encode(value: string): Uint8Array {
  return encoder.encode(value)
}
