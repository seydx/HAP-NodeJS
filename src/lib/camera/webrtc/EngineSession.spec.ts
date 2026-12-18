import type * as werift from 'werift'
import type { RTCPeerConnection } from 'werift'

import type { StreamTierMedium } from '../StreamingOptions.js'
import type { Tier, TierTable } from '../TierTable.js'
import type { EngineStreamOptions } from './EngineSession.js'

import { Buffer } from 'node:buffer'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { buildEmitterConnection } from '../../../test-utils/connectionFixtures.js'
import { detachedReporter } from '../../../test-utils/reporterFixtures.js'
import { RTP_VECTORS, vectorFrameData } from '../../../test-utils/rtpVectors.js'
import { deferred, fakeTimeoutSignals, settle } from '../../../test-utils/settle.js'
import { FrameCutter } from '../rtp/FrameCutter.js'
import { CALL_TIMEOUT, ENGINE_PACKET_SIZE, EngineSession, EngineStream, settleWerift } from './EngineSession.js'
import { deriveStreamKeys, SFRAME_VIDEO_SUITE, SFrameSealer } from './sframe.js'

// A packet a stream handed its sender, as it was handed, with a copy of its payload's octets taken at the send.
interface HandedPacket {
  readonly packet: werift.RtpPacket
  readonly sentPayload: Buffer
}

// A plain stream of a medium over a cutter, its sender recording every packet it is handed, and the packets handed so far.
async function plainStream(medium: StreamTierMedium, cutter: FrameCutter): Promise<{ handed: HandedPacket[], stream: EngineStream }> {
  const actual = await vi.importActual<typeof werift>('werift')
  const handed: HandedPacket[] = []
  const sender = {
    sendRtp: vi.fn(async (packet: werift.RtpPacket) => {
      handed.push({
        packet,
        sentPayload: Buffer.from(packet.payload),
      })
    }),
    ssrc: 0x2B3C4D5E,
  }

  return {
    handed,
    stream: new EngineStream({
      cutter,
      medium,
      payloadType: medium === 'video'
        ? 99
        : 110,
      sender: sender as unknown as werift.RTCRtpSender,
      table: {} as TierTable,
      tier: {} as Tier,
      werift: actual,
    }),
  }
}

// Whether two buffers share an octet of one memory.
function overlapping(left: Buffer, right: Buffer): boolean {
  return (left.buffer === right.buffer) && (left.byteOffset < right.byteOffset + right.length) && (right.byteOffset < left.byteOffset + left.length)
}

function engineSession(): EngineSession {
  return new EngineSession({
    connection: buildEmitterConnection(),
    reporter: detachedReporter(),
    sensorUUID: '7d3e0f9a-1b2c-4d5e-8f60-718293a4b5c6',
    sessionIdentifier: 'e7f1c3a2-5b4d-4e6f-9a8b-0c1d2e3f4a5b',
    signal: new AbortController().signal,
  })
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('engineSession', () => {
  it('releases what a session holds in the reverse of the order it was made, none of it inside the turn its teardown begins in', async () => {
    const session = engineSession()
    const released: string[] = []
    const close = vi.fn(async () => {
      released.push('connection')
    })

    session.holdPeerConnection({ close } as unknown as RTCPeerConnection)
    session.defer(() => released.push('key'))
    session.use({
      [Symbol.dispose]: () => released.push('sealer'),
    })

    const teardown = session.end()

    expect(session.ending).toBe(true)
    expect(released).toEqual([])

    await teardown

    expect(released).toEqual(['sealer', 'key', 'connection'])
    expect(close).toHaveBeenCalledOnce()
  })

  it('marks its end once, answering whether the call set the mark', () => {
    const session = engineSession()

    expect(session.ending).toBe(false)
    expect(session.markEnding()).toBe(true)
    expect(session.markEnding()).toBe(false)
    expect(session.ending).toBe(true)
  })

  it('settles its teardown within the call budget when the connection\'s close never settles', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'performance'],
    })
    fakeTimeoutSignals()

    const session = engineSession()
    let settled = false

    session.holdPeerConnection({
      close: async () => new Promise<void>(() => undefined),
    } as unknown as RTCPeerConnection)

    const teardown = session.end().then(() => {
      settled = true
    })

    await vi.advanceTimersByTimeAsync(CALL_TIMEOUT - 1)

    expect(settled).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    await teardown

    expect(settled).toBe(true)
  })

  it('rejects its teardown with a release\'s failure, every other release still run', async () => {
    const session = engineSession()
    const failure = new Error('The release failed.')
    const released = vi.fn()

    session.defer(released)
    session.defer(() => {
      throw failure
    })

    await expect(session.end()).rejects.toBe(failure)
    expect(released).toHaveBeenCalledOnce()
  })

  it('answers a werift operation\'s value or failure, or nothing for a wait its signal cut, keeping a handler on an operation that rejects after the cut', async () => {
    const failure = new Error('The operation failed.')
    const unhandled = vi.fn()
    const late = deferred<number>()
    const controller = new AbortController()

    process.on('unhandledRejection', unhandled)

    try {
      expect(await settleWerift(Promise.resolve(7), new AbortController().signal)).toEqual({ value: 7 })
      expect(await settleWerift(Promise.reject(failure), new AbortController().signal)).toEqual({ error: failure })

      const cut = settleWerift(late.promise, controller.signal)

      controller.abort()

      expect(await cut).toBeUndefined()

      late.reject(failure)
      await settle()

      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it('sends a stream\'s frame at its placed timestamp modulo 2^32, its sequence stepping by one', async () => {
    const actual = await vi.importActual<typeof werift>('werift')
    const sent: werift.RtpPacket[] = []
    const sender = {
      sendRtp: vi.fn(async (packet: werift.RtpPacket) => {
        sent.push(packet)
      }),
      ssrc: 0x1A2B3C4D,
    }
    const stream = new EngineStream({
      medium: 'video',
      payloadType: 99,
      sealer: new SFrameSealer(deriveStreamKeys({
        keyId: 0x8000n,
        sessionKey: Buffer.alloc(32, 1),
        ssrc: sender.ssrc,
        suite: SFRAME_VIDEO_SUITE,
      })),
      sender: sender as unknown as werift.RTCRtpSender,
      table: {} as TierTable,
      tier: {} as Tier,
      werift: actual,
    })

    stream.take({
      data: Buffer.alloc(2000, 3),
      time: 0,
    }, 2 ** 32 + 7, false)

    const [first] = sent.map(({ header }) => header.sequenceNumber)

    expect(sent.map(({ header }) => header.timestamp)).toEqual([7, 7])
    expect(sent.map(({ header }) => header.sequenceNumber)).toEqual([first, (first + 1) % 0x10000])
    expect(stream.counts).toEqual({
      failedSends: 0,
      frames: 1,
      octets: sent.reduce((sum, { payload }) => sum + payload.length, 0),
      packets: 2,
    })
  })

  it('cuts a plain picture stream\'s every vector frame into the payloads ffmpeg cut at each packet size, numbered, stamped and marked as RTP has them, '
    + 'each payload a buffer of its own', async () => {
    const { frames } = RTP_VECTORS.stream

    for (const size of [1228, 200]) {
      const buffer = Buffer.alloc(size)
      const { handed, stream } = await plainStream('video', new FrameCutter('video', buffer))
      // Each frame's packets, as the stream handed them for that frame.
      const byFrame: HandedPacket[][] = []

      for (const [index, frame] of frames.entries()) {
        const before = handed.length

        stream.take({
          data: vectorFrameData(frame),
          time: 0,
        }, 2 ** 32 + index * 3000, false)
        byFrame.push(handed.slice(before))
      }

      const payloads = handed.map(({ packet }) => packet.payload)
      const first = handed[0].packet.header.sequenceNumber
      const read = <T>(field: (packet: werift.RtpPacket) => T): T[][] => byFrame.map(packets => packets.map(({ packet }) => field(packet)))

      expect({
        size,
        payloads: read(packet => packet.payload.toString('hex')),
      }).toEqual({
        size,
        payloads: frames.map(frame => frame.cuts[size]),
      })
      expect(read(packet => packet.header.marker)).toEqual(byFrame.map(packets => packets.map((_packet, index) => index === packets.length - 1)))
      expect(handed.map(({ packet }) => packet.header.sequenceNumber)).toEqual(handed.map((_packet, step) => (first + step) % 0x10000))
      expect(read(packet => packet.header.timestamp)).toEqual(byFrame.map((packets, index) => packets.map(() => index * 3000)))
      expect(handed.every(({ packet }) => packet.header.payloadType === 99)).toBe(true)
      expect(payloads.some(payload => overlapping(payload, buffer))).toBe(false)
      expect(payloads.some((payload, index) => payloads.slice(index + 1).some(other => overlapping(payload, other)))).toBe(false)
      expect(handed.every(({ packet, sentPayload }) => packet.payload.equals(sentPayload))).toBe(true)
      expect(stream.counts).toEqual({
        failedSends: 0,
        frames: frames.length,
        octets: payloads.reduce((sum, payload) => sum + payload.length, 0),
        packets: handed.length,
      })
    }
  })

  it('sends a plain sound stream\'s frame as one packet of its bytes, marked when it opens a run, and drops one longer than a payload, throwing nothing '
    + 'and counting its frame', async () => {
    const { handed, stream } = await plainStream('audio', new FrameCutter('audio', Buffer.alloc(ENGINE_PACKET_SIZE)))
    const sounds = [
      Buffer.alloc(60, 1),
      Buffer.alloc(80, 2),
    ]

    stream.take({ data: sounds[0], time: 0 }, 960, true)
    stream.take({ data: sounds[1], time: 20000 }, 1920, false)

    expect(() => stream.take({
      data: Buffer.alloc(ENGINE_PACKET_SIZE - 12 + 1, 3),
      time: 40000,
    }, 2880, false)).not.toThrow()
    expect(handed.map(({ packet }) => packet.payload)).toEqual(sounds)
    expect(handed.map(({ packet }) => [packet.header.marker, packet.header.timestamp, packet.header.payloadType])).toEqual([
      [true, 960, 110],
      [false, 1920, 110],
    ])
    expect(handed[1].packet.header.sequenceNumber).toBe((handed[0].packet.header.sequenceNumber + 1) % 0x10000)
    expect(stream.counts).toEqual({
      failedSends: 0,
      frames: 3,
      octets: 140,
      packets: 2,
    })
  })

  it('takes a sealer or a cutter as its framing, the types refusing a stream given both or neither', () => {
    const cutter = new FrameCutter('video', Buffer.alloc(ENGINE_PACKET_SIZE))
    const sealer = {} as SFrameSealer
    const parts = {
      medium: 'video',
      payloadType: 99,
      sender: {} as werift.RTCRtpSender,
      table: {} as TierTable,
      tier: {} as Tier,
      werift: {} as Pick<typeof werift, 'RtpHeader' | 'RtpPacket'>,
    } as const
    const sealed: EngineStreamOptions = { ...parts, sealer }
    const plain: EngineStreamOptions = { ...parts, cutter }
    // @ts-expect-error The types refuse a stream given both a sealer and a cutter.
    const both: EngineStreamOptions = { ...parts, cutter, sealer }
    // @ts-expect-error The types refuse a stream given neither a sealer nor a cutter.
    const neither: EngineStreamOptions = { ...parts }

    expect([sealed, plain, both, neither].map(options => [options.sealer === sealer, options.cutter === cutter])).toEqual([
      [true, false],
      [false, true],
      [true, true],
      [false, false],
    ])
  })
})
