// @vitest-environment node
import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import { decodeBase64Url, encodeBase64Url } from './base64url'

describe('canonical Base64URL boundary', () => {
  it('roundtrips canonical unpadded values', () => {
    const bytes = Uint8Array.of(0xfb, 0xff, 0, 1)
    expect(encodeBase64Url(bytes)).toBe('-_8AAQ')
    expect(decodeBase64Url('-_8AAQ')).toEqual(bytes)
    expect(encodeBase64Url(new Uint8Array())).toBe('')
    expect(decodeBase64Url('')).toEqual(new Uint8Array())
  })

  it.each(['Zg==', 'Zg=', 'Zg+', 'Zg/', 'Zg\n', 'Z', 'Zh', 'AA\tA', 'АА', 'A\0'])('rejects noncanonical value %j', value => {
    expect(() => decodeBase64Url(value)).toThrow(TypeError)
  })

  it('enforces decoded lengths', () => {
    expect(() => decodeBase64Url('AA', { expectedLength: 2 })).toThrow(TypeError)
    expect(() => decodeBase64Url('AA', { minimumLength: 2 })).toThrow(TypeError)
    expect(() => decodeBase64Url('AAA', { maximumLength: 1 })).toThrow(TypeError)
  })

  it.each([false, true])('matches canonical byte encoding for every final symbol (force fallback: %s)', fallback => {
    const encoder = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'toBase64')
    const decoder = Object.getOwnPropertyDescriptor(Uint8Array, 'fromBase64')
    try {
      if (fallback) {
        Reflect.deleteProperty(Uint8Array.prototype, 'toBase64')
        Reflect.deleteProperty(Uint8Array, 'fromBase64')
      }
      const source = Uint8Array.from({ length: 65539 }, (_, i) => i % 256)
      for (const size of [0, 1, 2, 3, 24, 65535, 65536, 65537]) {
        const view = source.subarray(2, 2 + size)
        const wire = Buffer.from(view).toString('base64url')
        expect(encodeBase64Url(view)).toBe(wire)
        expect(Buffer.from(decodeBase64Url(wire, { expectedLength: size })).equals(view)).toBe(true)
      }
      for (const prefix of ['A', 'AA', 'AAA']) {
        for (const char of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_') {
          const value = prefix + char
          const reference = Buffer.from(value, 'base64url')
          if (reference.toString('base64url') === value) {
            expect(decodeBase64Url(value)).toEqual(new Uint8Array(reference))
          } else {
            expect(() => decodeBase64Url(value)).toThrow(TypeError)
          }
        }
      }
    } finally {
      if (encoder) Object.defineProperty(Uint8Array.prototype, 'toBase64', encoder)
      if (decoder) Object.defineProperty(Uint8Array, 'fromBase64', decoder)
    }
  })
})
