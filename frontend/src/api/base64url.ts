export interface Base64UrlDecodeOptions {
  expectedLength?: number
  minimumLength?: number
  maximumLength?: number
}

const BASE64URL = /^[A-Za-z0-9_-]*$/
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

// These methods are optional on older WebViews and not in the ES2022 types.
type Base64Encoder = { toBase64?: (options: { alphabet: 'base64url'; omitPadding: boolean }) => string }
type Base64Decoder = { fromBase64?: (value: string, options: { alphabet: 'base64url' }) => Uint8Array }

function invalid(): never {
  throw new TypeError('Invalid canonical Base64URL value.')
}

/** Encode bytes as canonical, unpadded Base64URL. */
export function encodeBase64Url(value: Uint8Array): string {
  if (Object.prototype.toString.call(value) !== '[object Uint8Array]') invalid()
  const native = (Uint8Array.prototype as Base64Encoder).toBase64
  if (native) return native.call(value, { alphabet: 'base64url', omitPadding: true })
  let binary = ''
  for (let i = 0; i < value.length; i++) binary += String.fromCharCode(value[i]!)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

/** Decode only canonical, unpadded Base64URL and enforce decoded byte limits. */
export function decodeBase64Url(value: string, options: Base64UrlDecodeOptions = {}): Uint8Array {
  if (typeof value !== 'string') invalid()
  const remainder = value.length % 4
  const length = Math.floor(value.length * 3 / 4)
  if (remainder === 1) invalid()
  if (options.expectedLength !== undefined && length !== options.expectedLength) invalid()
  if (options.minimumLength !== undefined && length < options.minimumLength) invalid()
  if (options.maximumLength !== undefined && length > options.maximumLength) invalid()
  if (!BASE64URL.test(value)) invalid()
  // RFC 4648 §3.5: partial groups have four or two unused low bits.
  // Both permissive decoders would otherwise accept aliases for the same bytes.
  if (remainder !== 0) {
    const last = ALPHABET.indexOf(value[value.length - 1]!)
    if ((last & (remainder === 2 ? 15 : 3)) !== 0) invalid()
  }
  const native = (Uint8Array as Base64Decoder).fromBase64
  let decoded: Uint8Array
  try {
    if (native) {
      decoded = native(value, { alphabet: 'base64url' })
    } else {
      const binary = atob(value.replaceAll('-', '+').replaceAll('_', '/'))
      decoded = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i++) decoded[i] = binary.charCodeAt(i)
    }
  } catch {
    invalid()
  }
  if (decoded.byteLength !== length) invalid()
  return decoded
}
