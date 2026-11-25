import type { CMAFContentKey } from './CMAFEncryption.js'

import { Buffer } from 'node:buffer'
import crypto from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { deriveContentKey, sealObject, sealTimestamp } from './CMAFEncryption.js'

const CAMERA_KEY = Buffer.alloc(32, 7)

function hkdf(key: Buffer, info: string): Buffer {
  return Buffer.from(crypto.hkdfSync('sha256', key, Buffer.alloc(0), info, 32))
}

function open(key: CMAFContentKey, sealed: Buffer): Buffer {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key.key, sealed.subarray(0, 16), { authTagLength: 16 })
  decipher.setAuthTag(sealed.subarray(-16))
  return Buffer.concat([
    decipher.update(sealed.subarray(16, -16)),
    decipher.final(),
  ])
}

describe('cMAFEncryption', () => {
  it('derives the content key of ratchet step 0 straight from the camera key', () => {
    const key = deriveContentKey(CAMERA_KEY, 1n)

    expect(key.id).toBe('14000')
    expect(key.uri).toBe('hksv3:14000.key')
    expect(key.key).toEqual(hkdf(CAMERA_KEY, 'HomeKit 1.0 CMAF Content'))
  })

  it('ratchets the camera key once per step before deriving the content key', () => {
    const key = deriveContentKey(CAMERA_KEY, 0x2An, 2)
    const ratcheted = hkdf(hkdf(CAMERA_KEY, 'HomeKit 1.0 Ratchet'), 'HomeKit 1.0 Ratchet')

    expect(key.id).toBe('2A4002')
    expect(key.key).toEqual(hkdf(ratcheted, 'HomeKit 1.0 CMAF Content'))
  })

  it('rejects a ratchet step outside of 14 bits', () => {
    expect(() => deriveContentKey(CAMERA_KEY, 1n, 0x4000)).toThrow(RangeError)
    expect(() => deriveContentKey(CAMERA_KEY, 1n, -1)).toThrow(RangeError)
  })

  it('seals an object as iv, ciphertext and tag', () => {
    const key = deriveContentKey(CAMERA_KEY, 1n)
    const data = Buffer.from('ftyp moov')
    const sealed = sealObject(key, data)

    expect(sealed.length).toBe(16 + data.length + 16)
    expect(open(key, sealed)).toEqual(data)
  })

  it('seals the clip start as the encrypted timestamp session data', () => {
    const key = deriveContentKey(CAMERA_KEY, 1n)
    const value = JSON.parse(Buffer.from(sealTimestamp(key, new Date('2026-11-25T19:46:55.734Z')), 'base64').toString('utf8'))

    expect(Object.keys(value)).toEqual([
      'method',
      'iv',
      'ciphertext',
      'tag',
      'kid',
    ])
    expect(value.method).toBe('AES-256-GCM')
    expect(value.kid).toBe('14000')
    const sealed = Buffer.concat([
      Buffer.from(value.iv, 'base64'),
      Buffer.from(value.ciphertext, 'base64'),
      Buffer.from(value.tag, 'base64'),
    ])
    expect(open(key, sealed).toString('utf8')).toBe('2026-11-25T19:46:55Z')
  })
})
