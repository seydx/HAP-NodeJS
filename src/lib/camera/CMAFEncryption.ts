import { Buffer } from 'node:buffer'
import crypto from 'node:crypto'

export const CMAF_ENCRYPTION_METHOD = 'AES-256-GCM'

const RATCHET_INFO = 'HomeKit 1.0 Ratchet'
const CONTENT_INFO = 'HomeKit 1.0 CMAF Content'
const KEY_TYPE_CMAF = 1n
const MAX_RATCHET = 0x3FFF
const IV_LENGTH = 16
const TAG_LENGTH = 16

/**
 * The key a CMAF session is sealed with, derived from a Camera Key the home hub wrote.
 *
 * @group Camera Secure Video
 */
export interface CMAFContentKey {
  /** key number, key type and ratchet step as hex, the form the playlists and the timestamp carry */
  id: string
  /** `hksv3:<id>.key` */
  uri: string
  key: Buffer
}

/**
 * Derives the content key of ratchet step `ratchet` from the Camera Key with number `keyNumber`.
 *
 * @group Camera Secure Video
 */
export function deriveContentKey(cameraKey: Buffer, keyNumber: bigint, ratchet = 0): CMAFContentKey {
  if (!Number.isInteger(ratchet) || ratchet < 0 || ratchet > MAX_RATCHET) {
    throw new RangeError(`ratchet step ${ratchet} is out of range`)
  }
  let step = cameraKey
  for (let i = 0; i < ratchet; i++) {
    step = hkdf(step, RATCHET_INFO)
  }
  const id = ((keyNumber << 16n) | (KEY_TYPE_CMAF << 14n) | BigInt(ratchet)).toString(16).toUpperCase()
  return {
    id,
    uri: `hksv3:${id}.key`,
    key: hkdf(step, CONTENT_INFO),
  }
}

/**
 * Seals a whole object (init segment, media segment) as IV, AES-256-GCM ciphertext and tag.
 *
 * @group Camera Secure Video
 */
export function sealObject(key: CMAFContentKey, data: Buffer): Buffer {
  const { iv, ciphertext, tag } = seal(key, data)
  return Buffer.concat([iv, ciphertext, tag])
}

/**
 * The `com.apple.encrypted-datetime.timestamp` session data value: the clip start in UTC, second precision.
 *
 * @group Camera Secure Video
 */
export function sealTimestamp(key: CMAFContentKey, date: Date): string {
  const time = new Date(Math.floor(date.getTime() / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
  const { iv, ciphertext, tag } = seal(key, Buffer.from(time, 'utf8'))
  return Buffer.from(JSON.stringify({
    method: CMAF_ENCRYPTION_METHOD,
    iv: iv.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
    tag: tag.toString('base64'),
    kid: key.id,
  })).toString('base64')
}

function hkdf(key: Buffer, info: string): Buffer {
  return Buffer.from(crypto.hkdfSync('sha256', key, Buffer.alloc(0), info, 32))
}

function seal(key: CMAFContentKey, data: Buffer): { iv: Buffer, ciphertext: Buffer, tag: Buffer } {
  const iv = crypto.randomBytes(IV_LENGTH)
  const cipher = crypto.createCipheriv('aes-256-gcm', key.key, iv, { authTagLength: TAG_LENGTH })
  const ciphertext = Buffer.concat([
    cipher.update(data),
    cipher.final(),
  ])
  return {
    iv,
    ciphertext,
    tag: cipher.getAuthTag(),
  }
}
