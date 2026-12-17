import type { TrackFixture } from '../../../test-utils/mp4Fixtures.js'
import type { CameraProblem } from '../diagnostics/problems.js'
import type { Mp4TrackFragment } from '../mp4/mp4Boxes.js'
import type { WrittenPacket } from './ProducerReferenceTimeWriter.js'
import type { ServedFragment, ServedRecording } from './ServedRecording.js'

import { Buffer } from 'node:buffer'
import { getEventListeners } from 'node:events'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { captureDebugEvents } from '../../../test-utils/engineDebug.js'
import { initializationSegment, mediaFragment, skeletonPackets, STYP } from '../../../test-utils/mp4Fixtures.js'
import { detachedReporter, problemsOf } from '../../../test-utils/reporterFixtures.js'
import { settle } from '../../../test-utils/settle.js'
import { ntpTime } from '../../util/ntp.js'
import * as uuid from '../../util/uuid.js'
import { ProducerReferenceTimeWriter } from './ProducerReferenceTimeWriter.js'
import { SERVED_RECORDING_GRACE, SERVED_RECORDINGS_CEILING, ServedReader, ServedRecordings } from './ServedRecording.js'

const VIDEO: TrackFixture = { handler: 'vide', id: 1, timescale: 90000 }
const WALL_CLOCK = Date.parse('2026-11-12T00:00:00.000Z')
const SENSOR = '1a2b3c4d-0000-4000-8000-00000000000a'

// The synthetic camera whose channel a feed that raises its problems is heard on.
const CAMERA = uuid.generate('served recordings spec camera')

// One block every large fragment's bytes view, a quarter of the store's ceiling. A few fragments reach the ceiling without the memory for each.
const QUARTER = Buffer.alloc(SERVED_RECORDINGS_CEILING / 4)
const STORE_FULL = `The camera that records the video sensor "${SENSOR}" held more than the ceiling of 100000000 octets in the recordings it served: `
  + 'HAP-NodeJS released their oldest bytes, and a clip that had not begun to send them skips them and goes on.'

// Each fragment's samples sum to FRAGMENT_TICKS at 90 kHz, a whole number of seconds, and its NTP duration D is those seconds in 32.32.
const SAMPLES = 120
const SAMPLE_DURATION = 3000
const FRAGMENT_TICKS = 360000n
const D = 4n << 32n
const P0 = 0xEE9F800000000000n

// A recording stream's packets as a writer wrote them: its initialization segment, then fragments whose decode times count on from the first given.
function stream(count: number, { decodeStart = 0n, wallClock = WALL_CLOCK, writer = new ProducerReferenceTimeWriter() } = {}): WrittenPacket[] {
  return [
    writer.writePacket(initializationSegment(VIDEO), wallClock),
    ...Array.from({ length: count }, (_, index) => writer.writePacket(mediaFragment({
      decodeTime: decodeStart + BigInt(index) * FRAGMENT_TICKS,
      defaultDuration: SAMPLE_DURATION,
      samples: SAMPLES,
      trackId: 1,
    }), wallClock)),
  ]
}

// A stream's packets as `stream` writes them, each fragment's bytes the quarter block.
function largeStream(count: number, options?: Parameters<typeof stream>[1]): WrittenPacket[] {
  return stream(count, options).map(packet => ({
    ...packet,
    fragments: packet.fragments.map(fragment => ({ ...fragment, bytes: QUARTER })),
  }))
}

// A feed whose problems a row does not read, its reporter of no camera.
function quietFeed(): ServedRecordings {
  return new ServedRecordings({
    reporter: detachedReporter(),
    sensors: [SENSOR],
  })
}

// A feed that holds, raising its problems for the synthetic camera, and the problems heard on that camera's channel.
function alertingFeed(): { alerts: CameraProblem[], feed: ServedRecordings } {
  const { problems, reporter } = problemsOf(CAMERA)

  return {
    alerts: problems,
    feed: Object.assign(new ServedRecordings({
      reporter,
      sensors: [SENSOR],
    }), { holding: true }),
  }
}

// A recording of a feed that holds, with the packets given added.
function recorded(packets: WrittenPacket[], feed = Object.assign(quietFeed(), { holding: true })): ServedRecording {
  const recording = feed.begin(SENSOR)

  for (const packet of packets) {
    recording.add(packet)
  }

  return recording
}

// Which of a recording's fragments still hold their bytes.
function held(recording: ServedRecording): boolean[] {
  return Array.from({ length: recording.length }, (_, index) => recording.fragment(index)?.bytes !== undefined)
}

// Every fragment a reader yields until it ends.
async function drain(reader: ServedReader): Promise<number[]> {
  const indexes: number[] = []

  for await (const { index } of reader) {
    indexes.push(index)
  }

  return indexes
}

function placeOf(fragment: ServedFragment | undefined): bigint | undefined {
  return fragment?.place
}

// A video level's fragment as its stamp wrote it on a stream the writer given has anchored, at the decode time given and lasting the ticks given, a served
// fragment's unless named, its bytes the block given where one is given.
function levelFragment(writer: ProducerReferenceTimeWriter, decodeTime: bigint, bytes?: Buffer, ticks = FRAGMENT_TICKS): WrittenPacket {
  const written = writer.writeLevel(2, mediaFragment({
    decodeTime,
    defaultDuration: Number(ticks) / SAMPLES,
    samples: SAMPLES,
    trackId: 1,
  }))

  return (bytes === undefined)
    ? written
    : {
        ...written,
        fragments: written.fragments.map(fragment => ({ ...fragment, bytes })),
      }
}

// Adds to a recording the initialization segment of tier 2's level and a fragment of it at the decode time of each served fragment named, which the
// recording hangs it from.
function addLevel(recording: ServedRecording, writer: ProducerReferenceTimeWriter, hangs: number[], bytes?: Buffer): void {
  recording.add(writer.writeLevel(2, initializationSegment(VIDEO)), { tierId: 2 })

  for (const index of hangs) {
    recording.add(levelFragment(writer, BigInt(index) * FRAGMENT_TICKS, bytes), { tierId: 2 })
  }
}

// Which fragments of tier 2's latest level run still hold their bytes.
function levelHeld(recording: ServedRecording): boolean[] {
  return recording.levels.get(2)?.at(-1)?.fragments.map(({ bytes }) => bytes !== undefined) ?? []
}

// The octets a feed counts.
function octetsOf(feed: ServedRecordings): number {
  // @ts-expect-error: private access
  return feed.octets as number
}

describe('servedRecording', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  describe('the timeline', () => {
    it('places the first fragment at its prft time and each later one at the end of the one before, with its bytes, durations and initialization segment', () => {
      const packets = stream(3)
      const recording = recorded(packets)

      expect(recording.length).toBe(3)

      for (let index = 0; index < 3; index++) {
        expect(recording.fragment(index)).toEqual({
          bytes: packets[index + 1].fragments[0].bytes,
          duration: D,
          index,
          place: P0 + BigInt(index) * D,
          runs: [
            { baseMediaDecodeTime: BigInt(index) * FRAGMENT_TICKS, duration: FRAGMENT_TICKS, trackId: 1 },
          ],
          timescaleDuration: FRAGMENT_TICKS,
        })
      }

      expect(recording.run?.initialization).toEqual(packets[0].initialization?.bytes)
    })

    it('keeps each track\'s run of a fragment of picture and sound as the writer read it, its decode time and its duration, and places the fragment by its '
      + 'video run alone', () => {
      const writer = new ProducerReferenceTimeWriter()
      const recording = recorded([
        writer.writePacket(initializationSegment(VIDEO, { handler: 'soun', id: 2, timescale: 48000 }), WALL_CLOCK),
        ...[0n, 1n].map(index => writer.writePacket(mediaFragment(
          {
            decodeTime: index * FRAGMENT_TICKS,
            defaultDuration: SAMPLE_DURATION,
            samples: SAMPLES,
            trackId: 1,
          },
          {
            decodeTime: 960n + index * 192960n,
            defaultDuration: 960,
            samples: 201,
            trackId: 2,
          },
        ), WALL_CLOCK)),
      ])

      expect(recording.fragment(0)?.runs).toEqual([
        { baseMediaDecodeTime: 0n, duration: FRAGMENT_TICKS, trackId: 1 },
        { baseMediaDecodeTime: 960n, duration: 192960n, trackId: 2 },
      ])
      expect(recording.fragment(1)?.runs).toEqual([
        { baseMediaDecodeTime: FRAGMENT_TICKS, duration: FRAGMENT_TICKS, trackId: 1 },
        { baseMediaDecodeTime: 960n + 192960n, duration: 192960n, trackId: 2 },
      ])
      expect(recording.fragment(0)).toMatchObject({ duration: D, place: P0, timescaleDuration: FRAGMENT_TICKS })
      expect(recording.fragment(1)?.place).toBe(P0 + D)
    })

    it('finds a fragment start within half a fragment of a place, inclusive, the earlier when two are, and none outside', () => {
      const recording = recorded(stream(3))

      expect(placeOf(recording.fragmentAt(P0 + D + D / 2n, 'start'))).toBe(P0 + D)
      expect(placeOf(recording.fragmentAt(P0 + D + D / 2n + 1n, 'start'))).toBe(P0 + 2n * D)
      expect(placeOf(recording.fragmentAt(P0 - D / 2n, 'start'))).toBe(P0)
      expect(recording.fragmentAt(P0 - D / 2n - 1n, 'start')).toBeUndefined()
      expect(recording.fragmentAt(P0 + 2n * D + D / 2n + 1n, 'start')).toBeUndefined()
    })

    it('finds a fragment end within half a fragment of a place, and none past the last end\'s reach', () => {
      const recording = recorded(stream(3))

      expect(placeOf(recording.fragmentAt(P0 + D - 10n, 'end'))).toBe(P0)
      expect(placeOf(recording.fragmentAt(P0 + 3n * D + D / 2n, 'end'))).toBe(P0 + 2n * D)
      expect(recording.fragmentAt(P0 + 3n * D + D / 2n + 1n, 'end')).toBeUndefined()
    })

    it('places fragments and finds them across the NTP era\'s wrap', () => {
      const recording = recorded(stream(2, {
        wallClock: Date.parse('2036-02-07T06:28:15.000Z'),
      }))
      const first = 0xFFFFFFFF00000000n

      expect(recording.fragment(0)?.place).toBe(first)
      expect(recording.fragment(1)?.place).toBe(0x300000000n)
      expect(placeOf(recording.fragmentAt(0x300000000n - 1000n, 'start'))).toBe(0x300000000n)
      expect(placeOf(recording.fragmentAt(2n ** 64n - 1n, 'start'))).toBe(first)
      expect(placeOf(recording.fragmentAt(0x300000000n, 'end'))).toBe(first)
    })

    // Half a fragment past the first fragment's start lies past the wrap, where the place restarts from zero.
    it('finds a fragment that starts before the NTP era\'s wrap from a place past it', () => {
      const recording = recorded(stream(2, {
        wallClock: Date.parse('2036-02-07T06:28:15.000Z'),
      }))

      expect(placeOf(recording.fragmentAt(0x100000000n, 'start'))).toBe(0xFFFFFFFF00000000n)
    })

    it('follows a recording live from a fragment and ends at the recording\'s end', async () => {
      const packets = stream(4)
      const recording = recorded(packets.slice(0, 2))
      const reading = drain(recording.read(0))

      await settle()
      recording.add(packets[2])
      await settle()
      recording.add(packets[3])
      recording.end()
      recording.add(stream(1)[1])

      await expect(reading).resolves.toEqual([0, 1, 2])
      expect(recording.length).toBe(3)
    })
  })

  describe('what a recording holds', () => {
    it('keeps every fragment until the first verdict, then from the one before the latest judged, never moving back', () => {
      const recording = recorded(stream(6))

      expect(held(recording)).toEqual([true, true, true, true, true, true])
      expect(recording.judged(P0 + 2n * D, true)).toBe(true)
      expect(held(recording)).toEqual([false, true, true, true, true, true])
      expect(recording.judged(P0 + 3n * D, false)).toBe(true)
      expect(held(recording)).toEqual([false, false, true, true, true, true])
      expect(recording.judged(P0 + D, true)).toBe(true)
      expect(held(recording)).toEqual([false, false, true, true, true, true])
      expect(recording.latestShouldRecord).toBe(2)
      expect(recording.judged(P0 + 5n * D + D / 2n + 1n, true)).toBe(false)
      expect(recording.latestShouldRecord).toBe(2)
      expect(recording.fragmentAt(P0, 'start')).toEqual({
        duration: D,
        index: 0,
        place: P0,
        runs: [
          { baseMediaDecodeTime: 0n, duration: FRAGMENT_TICKS, trackId: 1 },
        ],
        timescaleDuration: FRAGMENT_TICKS,
      })
    })

    it('skips a packet with no reading or with neither initialization nor fragment, and turns unusable at a fragment it cannot place, never throwing', async () => {
      const writer = new ProducerReferenceTimeWriter()
      const packets = stream(2, { writer })
      const recording = recorded(packets)
      const reading = drain(recording.read(0))

      recording.add(writer.writePacket(Buffer.alloc(1), WALL_CLOCK))
      recording.add(writer.writePacket(STYP, WALL_CLOCK))

      expect(recording.closed).toBe(false)

      // A fragment whose video run has no samples has no duration.
      expect(() => recording.add(writer.writePacket(mediaFragment({ decodeTime: 2n * FRAGMENT_TICKS, trackId: 1 }), WALL_CLOCK))).not.toThrow()
      expect(recording.closed).toBe(true)
      await expect(reading).resolves.toEqual([0, 1])

      const orphan = recorded([packets[1]])

      expect(orphan.closed).toBe(true)
      expect(orphan.length).toBe(0)
    })

    it('turns unusable at a fragment whose video run\'s samples sum to no time, reading it as closed, never throwing', async () => {
      const writer = new ProducerReferenceTimeWriter()
      const recording = recorded(stream(2, { writer }))
      const reading = drain(recording.read(0))
      const zeroLength = mediaFragment({
        decodeTime: 2n * FRAGMENT_TICKS,
        defaultDuration: 0,
        samples: SAMPLES,
        trackId: 1,
      })

      expect(() => recording.add(writer.writePacket(zeroLength, WALL_CLOCK))).not.toThrow()
      expect(recording.closed).toBe(true)
      expect(recording.length).toBe(2)
      await expect(reading).resolves.toEqual([0, 1])
    })

    it('keeps every fragment a reader has not reported sent, releasing a sent one once the verdicts pass it, and all it kept once it ends', async () => {
      const packets = stream(6)
      const recording = recorded(packets.slice(0, 1))
      const reader = recording.read(0)

      for (let index = 0; index < 6; index++) {
        recording.add(packets[index + 1])
        recording.judged(P0 + BigInt(index) * D, true)
      }

      expect(held(recording)).toEqual([true, true, true, true, true, true])

      reader.sent(0)
      reader.sent(1)
      reader.sent(4)

      expect(held(recording)).toEqual([false, false, true, true, true, true])

      reader.end()

      expect(held(recording)).toEqual([false, false, false, false, true, true])
      await expect(drain(reader)).resolves.toEqual([])
    })

    it('yields a reader the recording\'s own record of a fragment another reader reported sent and released, with no bytes, and ends it at the '
      + 'recording\'s end', async () => {
      const feed = quietFeed()
      const packets = stream(3)
      const recording = recorded(packets.slice(0, 1), feed)
      const first = recording.read(1)

      recording.add(packets[1])
      recording.add(packets[2])
      recording.add(packets[3])
      first.sent(2)

      expect(held(recording)).toEqual([false, true, false])

      const yielded: ServedFragment[] = []
      const second = recording.read(1)

      recording.end()

      for await (const fragment of second) {
        yielded.push(fragment)
      }

      expect(yielded.map(({ index }) => index)).toEqual([1, 2])
      expect(yielded[1]).toBe(recording.fragment(2))
      expect(yielded[1].bytes).toBeUndefined()
      first.end()
    })

    it('ends a reader made with a signal that has aborted already as it is made, leaving no listener on the signal, and opens one ended through the '
      + 'recording', async () => {
      const recording = recorded(stream(2))
      const signal = AbortSignal.abort()
      const made = new ServedReader(recording, 0, signal)
      const opened = recording.read(0, signal)

      expect([made.done, opened.done, getEventListeners(signal, 'abort').length]).toEqual([true, true, 0])
      await expect(drain(made)).resolves.toEqual([])
      await expect(drain(opened)).resolves.toEqual([])
    })

    it('keeps for a reader bounded at a fragment every one through it not reported sent and none past it, releasing those past it as the bound moves, '
      + 'and needs them again once the bound is lifted', () => {
      const feed = quietFeed()
      const packets = stream(5)
      const recording = recorded(packets.slice(0, 1), feed)
      const reader = recording.read(0)

      for (const packet of packets.slice(1, 5)) {
        recording.add(packet)
      }

      reader.sent(0)

      expect(held(recording)).toEqual([false, true, true, true])

      reader.needThrough(1)

      expect([0, 1, 2, 3].map(index => reader.needs(index))).toEqual([false, true, false, false])
      expect(held(recording)).toEqual([false, true, false, false])

      reader.needThrough()
      recording.add(packets[5])

      expect([0, 1, 2, 3, 4].map(index => reader.needs(index))).toEqual([false, true, true, true, true])
      expect(held(recording)).toEqual([false, true, false, false, true])
      reader.end()
    })

    it('keeps no fragment\'s bytes with no reader while the feed does not hold, and keeps them from the moment it holds', () => {
      const feed = quietFeed()
      const packets = stream(5)
      const recording = recorded(packets.slice(0, 2), feed)

      expect(held(recording)).toEqual([false])

      const reader = recording.read(1)

      recording.add(packets[2])
      recording.add(packets[3])

      expect(held(recording)).toEqual([false, true, true])

      reader.sent(1)

      expect(held(recording)).toEqual([false, false, true])

      feed.holding = true
      recording.add(packets[4])
      reader.end()

      expect(held(recording)).toEqual([false, false, true, true])

      feed.holding = false

      expect(held(recording)).toEqual([false, false, false, false])
    })
  })

  describe('the feed', () => {
    it('begins a recording per stream, finds a start and takes a verdict in an older one a reader reads, and drops every one at a clear', async () => {
      const feed = Object.assign(quietFeed(), { holding: true })
      const older = recorded(stream(2), feed)
      const newer = recorded(stream(2, { wallClock: WALL_CLOCK + 60000 }), feed)
      const reader = older.read(0)
      const reading = drain(reader)

      older.end()

      expect(feed.fragmentAt(P0 + D, 'start')).toEqual({
        fragment: older.fragment(1),
        recording: older,
      })
      expect(feed.judged(P0 + D, true)).toEqual({ index: 1, recording: older })
      expect(older.latestShouldRecord).toBe(1)
      expect(newer.latestShouldRecord).toBeUndefined()
      expect(feed.judged(P0 - D, true)).toBeUndefined()
      await expect(reading).resolves.toEqual([0, 1])

      // The iterator ended with its recording, and the reader keeps what it needs until the clear ends it.
      expect(reader.done).toBe(false)

      feed.clear()

      expect(reader.done).toBe(true)
      expect(feed.fragmentAt(P0 + D, 'start')).toBeUndefined()
      expect([older.closed, newer.closed]).toEqual([true, true])

      newer.add(stream(1)[1])

      expect(newer.length).toBe(0)

      {
        using disposed = Object.assign(quietFeed(), { holding: true })

        recorded(stream(1), disposed).read(0)
      }
    })

    it('finds a start and takes a verdict in the newer of two recordings that hold the same place', () => {
      const feed = Object.assign(quietFeed(), { holding: true })
      const older = recorded(stream(2), feed)
      const newer = recorded(stream(2), feed)

      expect(feed.fragmentAt(P0 + D, 'start')?.recording).toBe(newer)
      expect(feed.judged(P0 + D, true)).toEqual({ index: 1, recording: newer })
      expect([older.latestShouldRecord, newer.latestShouldRecord]).toEqual([undefined, 1])
    })
  })

  describe('the ceiling', () => {
    it('releases the oldest bytes past the ceiling, the older recording\'s first, needed or not, with one alert, and a reader yields their record with no '
      + 'bytes', async () => {
      const { alerts, feed } = alertingFeed()
      const newerPackets = largeStream(5, { wallClock: WALL_CLOCK + 60000 })
      const older = recorded(largeStream(2), feed)
      const iterator = older.read(0)[Symbol.asyncIterator]()
      const newer = recorded(newerPackets.slice(0, 3), feed)

      await expect(iterator.next()).resolves.toMatchObject({
        done: false,
        value: { index: 0 },
      })

      // Four quarters stand at the ceiling, which the store may hold.
      expect([
        held(older),
        held(newer),
      ]).toEqual([
        [true, true],
        [true, true],
      ])
      expect(alerts).toEqual([])

      newer.add(newerPackets[3])

      expect([
        held(older),
        held(newer),
      ]).toEqual([
        [false, true],
        [true, true, true],
      ])

      newer.add(newerPackets[4])

      expect([
        held(older),
        held(newer),
      ]).toEqual([
        [false, false],
        [true, true, true, true],
      ])

      newer.add(newerPackets[5])

      expect([
        held(older),
        held(newer),
      ]).toEqual([
        [false, false],
        [false, true, true, true, true],
      ])
      expect(alerts).toEqual([
        {
          accessoryUUID: CAMERA,
          kind: 'store-full',
          level: 'warning',
          sensorUUID: SENSOR,
          sentence: STORE_FULL,
        },
      ])

      // The reader had yielded the first fragment, and yields the recording's own record of the second, whose bytes the ceiling released, without ending.
      const { done, value } = await iterator.next()

      expect(done).toBe(false)
      expect(value).toBe(older.fragment(1))
      expect(older.fragment(1)?.bytes).toBeUndefined()
      await iterator.return(undefined)
    })

    it('keeps an episode open while the rules keep the bytes it released, ends it once they keep the store under the ceiling, and alerts the next', () => {
      const { alerts, feed } = alertingFeed()
      const packets = largeStream(9)
      const recording = recorded(packets.slice(0, 6), feed)
      const reader = recording.read(0)

      expect(held(recording)).toEqual([false, true, true, true, true])
      expect(alerts).toHaveLength(1)

      // A reading that releases nothing leaves the episode open while the reader still needs the fragment the ceiling released.
      expect(recording.judged(P0, true)).toBe(true)
      recording.add(packets[6])

      expect(held(recording)).toEqual([false, false, true, true, true, true])
      expect(alerts).toHaveLength(1)

      // With the reader gone and the verdicts past them, the rules keep none of what the ceiling released, and three quarters stand under it.
      expect(recording.judged(P0 + 4n * D, true)).toBe(true)
      reader.end()

      expect(held(recording)).toEqual([false, false, false, true, true, true])

      recording.add(packets[7])

      expect(alerts).toHaveLength(1)

      recording.add(packets[8])

      expect(held(recording)).toEqual([
        false,
        false,
        false,
        false,
        true,
        true,
        true,
        true,
      ])
      expect(alerts).toHaveLength(2)
    })

    it('ends an episode at a clear, the next store past the ceiling raising its own problem', () => {
      const { alerts, feed } = alertingFeed()

      recorded(largeStream(5), feed)
      feed.clear()
      recorded(largeStream(5), feed)

      expect(alerts).toHaveLength(2)
    })
  })

  describe('the grace', () => {
    it('keeps an ended recording for the grace, a reader holding it until the grace after its end, the last of two readers arming it', () => {
      vi.useFakeTimers()

      const feed = Object.assign(quietFeed(), { holding: true })
      const recording = recorded(stream(2), feed)

      recording.end()
      vi.advanceTimersByTime(SERVED_RECORDING_GRACE - 1)

      expect(feed.fragmentAt(P0 + D, 'start')?.recording).toBe(recording)
      expect(feed.judged(P0 + D, true)).toEqual({ index: 1, recording })

      const first = recording.read(1)
      const second = recording.read(1)

      vi.advanceTimersByTime(SERVED_RECORDING_GRACE)
      first.end()

      expect(vi.getTimerCount()).toBe(0)

      second.end()
      vi.advanceTimersByTime(SERVED_RECORDING_GRACE - 1)

      expect(feed.fragmentAt(P0 + D, 'start')?.recording).toBe(recording)

      vi.advanceTimersByTime(1)

      expect(feed.fragmentAt(P0 + D, 'start')).toBeUndefined()
      expect(recording.length).toBe(0)
    })

    it('leaves no timer after a clear with a reader open on an ended recording, or after disposal', () => {
      vi.useFakeTimers()

      const feed = Object.assign(quietFeed(), { holding: true })
      const read = recorded(stream(1), feed)

      read.read(0)
      read.end()
      recorded(stream(1), feed).end()

      expect(vi.getTimerCount()).toBe(1)

      feed.clear()

      expect(vi.getTimerCount()).toBe(0)

      {
        using disposed = quietFeed()

        recorded(stream(1), disposed).end()

        expect(vi.getTimerCount()).toBe(1)
      }

      expect(vi.getTimerCount()).toBe(0)
    })
  })

  describe('a real muxer\'s boxes', () => {
    it('places the skeleton\'s fragments by their durations from the first fragment\'s box', () => {
      const writer = new ProducerReferenceTimeWriter()
      const recording = recorded(skeletonPackets().map(packet => writer.writePacket(packet, WALL_CLOCK)))

      expect(recording.length).toBe(2)
      expect(recording.fragment(0)?.place).toBe(P0)
      expect(recording.fragment(1)?.place).toBe(P0 + (62424n << 32n) / 15360n)
      expect(recording.run?.sampleEntries.get(1)).toEqual({
        codec: 'avc1.4d400a',
        height: 36,
        type: 'avc1',
        width: 64,
      })
    })
  })

  describe('video levels', () => {
    // One block every large level fragment's bytes view, an eighth of the store's ceiling.
    const EIGHTH = QUARTER.subarray(0, SERVED_RECORDINGS_CEILING / 8)

    // Each fragment of tier 2's latest level run the recording placed: the served fragment it hangs from and its decode time.
    function placedOf(recording: ServedRecording): [number, bigint][] {
      return (recording.levels.get(2)?.at(-1)?.fragments ?? []).map(({ decodeTime, hangsFrom }) => [hangsFrom, decodeTime])
    }

    // The settled mark of tier 2's latest level run.
    function settledOf(recording: ServedRecording): number | undefined {
      return recording.levels.get(2)?.at(-1)?.settled
    }

    // Adds the initialization segment of tier 2's level, on the track given, the served video's unless named.
    function openLevel(recording: ServedRecording, writer: ProducerReferenceTimeWriter, track: TrackFixture = VIDEO): void {
      recording.add(writer.writeLevel(2, initializationSegment(track)), { tierId: 2 })
    }

    // Ends tier 2's level run at the end given, with the packet that carries no bytes.
    function endLevel(recording: ServedRecording, writer: ProducerReferenceTimeWriter, end: bigint): void {
      recording.add(writer.writeLevel(2, Buffer.alloc(0)), { end, tierId: 2 })
    }

    // A recording on the feed given of one served fragment beside a level whose one fragment waits past it, and the writer of its stream.
    function waitingOn(feed: ServedRecordings): { recording: ServedRecording, writer: ProducerReferenceTimeWriter } {
      const writer = new ProducerReferenceTimeWriter()
      const recording = recorded(stream(1, { writer }), feed)

      openLevel(recording, writer)
      recording.add(levelFragment(writer, FRAGMENT_TICKS), { tierId: 2 })

      return { recording, writer }
    }

    // Each level-fragment-dropped debug event a row heard, as its cause, its tier and its length in seconds, or none where it names no length.
    function droppedOf(events: readonly Partial<Record<string, unknown>>[]): unknown[][] {
      return events.filter(({ kind }) => kind === 'level-fragment-dropped').map(event => [
        event.cause,
        event.tierId,
        Object.hasOwn(event, 'seconds')
          ? event.seconds
          : 'none',
      ])
    }

    it('keeps each level\'s fragment on the served fragment it hangs from, its bytes tallied, and releases them with that fragment by the release rule', () => {
      const feed = Object.assign(quietFeed(), { holding: true })
      const writer = new ProducerReferenceTimeWriter()
      const recording = recorded(stream(3, { writer }), feed)
      const served = octetsOf(feed)

      addLevel(recording, writer, [0, 1, 2])

      const level = recording.levels.get(2)![0]
      const octets = level.fragments.map(({ bytes }) => bytes!.length)

      expect(level.fragments.map(({ decodeTime, hangsFrom, timescaleDuration }) => [hangsFrom, decodeTime, timescaleDuration])).toEqual([
        [0, 0n, FRAGMENT_TICKS],
        [1, FRAGMENT_TICKS, FRAGMENT_TICKS],
        [2, 2n * FRAGMENT_TICKS, FRAGMENT_TICKS],
      ])
      expect(octetsOf(feed)).toBe(served + octets[0] + octets[1] + octets[2])

      // A verdict on the third fragment keeps the one before it on, and the first goes with its level's fragment.
      expect(recording.judged(P0 + 2n * D, true)).toBe(true)
      expect([
        held(recording),
        levelHeld(recording),
      ]).toEqual([
        [false, true, true],
        [false, true, true],
      ])
      expect(octetsOf(feed)).toBe(served * 2 / 3 + octets[1] + octets[2])
    })

    it('releases a level\'s bytes with its served fragment past the ceiling, oldest first, a level\'s add past it releasing at once, with one alert', () => {
      const { alerts, feed } = alertingFeed()
      const writer = new ProducerReferenceTimeWriter()
      const recording = recorded(largeStream(3, { writer }), feed)

      // Three quarters served and two eighths of levels stand at the ceiling, and a third eighth passes it.
      addLevel(recording, writer, [0, 1], EIGHTH)

      expect([
        held(recording),
        levelHeld(recording),
        alerts,
      ]).toEqual([
        [true, true, true],
        [true, true],
        [],
      ])

      recording.add(levelFragment(writer, 2n * FRAGMENT_TICKS, EIGHTH), { tierId: 2 })

      expect([
        held(recording),
        levelHeld(recording),
        octetsOf(feed),
        alerts.map(({ kind }) => kind),
      ]).toEqual([
        [false, true, true],
        [false, true, true],
        SERVED_RECORDINGS_CEILING * 3 / 4,
        ['store-full'],
      ])
    })

    it('keeps one episode open while the rules keep the level bytes the ceiling released with their served fragment, alerting once', () => {
      const { alerts, feed } = alertingFeed()
      const writer = new ProducerReferenceTimeWriter()
      const packets = largeStream(4, { writer })
      const recording = recorded(packets.slice(0, 4), feed)

      recording.read(0)
      addLevel(recording, writer, [0, 1, 2], EIGHTH)

      // The ceiling released the first fragment with its level's, which the reader still needs: a reading that releases nothing leaves the episode open,
      // the store three quarters and the owed bytes three eighths.
      recording.add(packets[4])
      recording.add(levelFragment(writer, 3n * FRAGMENT_TICKS, EIGHTH), { tierId: 2 })

      expect([
        held(recording),
        levelHeld(recording),
        alerts.map(({ kind }) => kind),
      ]).toEqual([
        [false, false, true, true],
        [false, false, true, true],
        ['store-full'],
      ])
    })

    it('drops a level\'s fragment for a served fragment whose bytes are released, counting it nowhere', () => {
      const feed = quietFeed()
      const writer = new ProducerReferenceTimeWriter()
      const recording = recorded(stream(2, { writer }), feed)

      addLevel(recording, writer, [0, 1])

      expect([
        held(recording),
        recording.levels.get(2)![0].fragments,
        octetsOf(feed),
      ]).toEqual([
        [false, false],
        [],
        0,
      ])
    })

    it('keeps with no bytes and counting nowhere a level\'s fragment whose served fragment the ceiling released while a reader needs it, keeps waiting one '
      + 'that starts past the served fragments placed, its bytes counted, and drops one whose served fragment the release rule released', () => {
      const feed = Object.assign(quietFeed(), { holding: true })
      const writer = new ProducerReferenceTimeWriter()
      const recording = recorded(stream(2, { writer }), feed)

      // A reader needs every fragment, and the ceiling takes the first, which the release rule still keeps.
      recording.read(0)
      recording.releaseOldest()

      const octets = octetsOf(feed)

      addLevel(recording, writer, [0])

      // A level fragment of a served fragment the recording has not placed, as a close's drain can hand one, which waits for it.
      const waiting = levelFragment(writer, 2n * FRAGMENT_TICKS)

      recording.add(waiting, { tierId: 2 })

      // A recording whose feed does not hold and which no reader reads releases each served fragment by the rule as it arrives.
      const ruleWriter = new ProducerReferenceTimeWriter()
      const released = recorded(stream(1, { writer: ruleWriter }), quietFeed())

      addLevel(released, ruleWriter, [0])

      expect([
        held(recording),
        recording.levels.get(2)![0].fragments.map(({ bytes, decodeTime, hangsFrom, timescaleDuration }) => [
          hangsFrom,
          decodeTime,
          timescaleDuration,
          bytes,
        ]),
        octetsOf(feed) - octets,
        held(released),
        released.levels.get(2)![0].fragments,
      ]).toEqual([
        [false, true],
        [
          [0, 0n, FRAGMENT_TICKS, undefined],
        ],
        waiting.fragments[0].bytes.length,
        [false],
        [],
      ])
    })

    it('keeps no record of a level\'s fragment whose served fragment the release rule released, though the rule keeps that fragment by the time the '
      + 'level\'s arrives: as the feed starts holding, and as a reader opens at it', () => {
      // A recording whose feed does not hold and which no reader reads releases its served fragment by the rule as it arrives, and the feed then holds.
      const feed = quietFeed()
      const writer = new ProducerReferenceTimeWriter()
      const recording = recorded(stream(1, { writer }), feed)

      feed.holding = true
      addLevel(recording, writer, [0])

      // A reader opens at the first fragment of a recording the rule released both fragments of.
      const readWriter = new ProducerReferenceTimeWriter()
      const read = recorded(stream(2, { writer: readWriter }), quietFeed())

      read.read(0)
      addLevel(read, readWriter, [0, 1])

      expect([
        held(recording),
        recording.levels.get(2)![0].fragments,
        held(read),
        read.levels.get(2)![0].fragments,
      ]).toEqual([
        [false],
        [],
        [false, false],
        [],
      ])
    })

    it('hangs a level\'s fragment from the served fragment whose video span holds its first decode time, each span turned into the level\'s timescale by '
      + 'one division toward zero, and one that starts at a span\'s end from the next', () => {
      const writer = new ProducerReferenceTimeWriter()
      // Served fragments from 1000 ticks at 90 kHz, whose spans on a level's 12800 ticks start at 142, 51342 and 102542, the division dropping a part.
      const recording = recorded(stream(3, { decodeStart: 1000n, writer }))

      openLevel(recording, writer, { handler: 'vide', id: 1, timescale: 12800 })

      for (const decodeTime of [142n, 51341n, 51342n, 102542n]) {
        recording.add(writer.writeLevel(2, mediaFragment({
          decodeTime,
          defaultDuration: 100,
          samples: 4,
          trackId: 1,
        })), { tierId: 2 })
      }

      expect(placedOf(recording)).toEqual([
        [0, 142n],
        [0, 51341n],
        [1, 51342n],
        [2, 102542n],
      ])
    })

    it('keeps waiting, its bytes counted, a level\'s fragment that starts at the newest served fragment\'s end and a later one behind it, and places each '
      + 'in order as the served fragment that holds it is added, before the add wakes a reader\'s wait', () => {
      const feed = Object.assign(quietFeed(), { holding: true })
      const writer = new ProducerReferenceTimeWriter()
      const packets = stream(3, { writer })
      const recording = recorded(packets.slice(0, 2), feed)
      const reconcile = recording.reconcile.bind(recording)
      // What the recording had placed each time it woke its waiters.
      const woken: [number, bigint][][] = []

      vi.spyOn(recording, 'reconcile').mockImplementation(() => {
        woken.push(placedOf(recording))
        reconcile()
      })
      openLevel(recording, writer)

      const served = octetsOf(feed)
      const levels = [1n, 2n].map(index => levelFragment(writer, index * FRAGMENT_TICKS))
      const octets = levels.reduce((total, { fragments }) => total + fragments[0].bytes.length, 0)

      for (const level of levels) {
        recording.add(level, { tierId: 2 })
      }

      const waiting = [
        placedOf(recording),
        octetsOf(feed) - served,
      ]

      woken.length = 0
      recording.add(packets[2])
      recording.add(packets[3])

      expect([
        waiting,
        woken,
        octetsOf(feed) - served - packets[2].fragments[0].bytes.length - packets[3].fragments[0].bytes.length,
      ]).toEqual([
        [[], octets],
        [
          [
            [1, FRAGMENT_TICKS],
          ],
          [
            [1, FRAGMENT_TICKS],
            [2, 2n * FRAGMENT_TICKS],
          ],
        ],
        octets,
      ])
    })

    it('releases past the ceiling the first waiting level fragment to arrive that holds bytes where no served fragment holds any, which waits on with '
      + 'none, its octets owed at the index the recording places next and then under the index it hangs from, and is placed as a record with no bytes, '
      + 'the record a clip lists as a gap', () => {
      const feed = Object.assign(quietFeed(), { holding: true })
      const writer = new ProducerReferenceTimeWriter()
      const packets = stream(2, { writer })
      const recording = recorded(packets.slice(0, 2), feed)
      // The octets the ceiling released that the recording owes, by the index it owes them at.
      // @ts-expect-error: private access
      const cut = (): [number, number][] => [...(recording.cut as Map<number, number>)]
      const served = packets[1].fragments[0].bytes.length

      openLevel(recording, writer)

      const levels = [1n, 2n].map(index => levelFragment(writer, index * FRAGMENT_TICKS))
      const [first, second] = levels.map(({ fragments }) => fragments[0].bytes.length)

      for (const level of levels) {
        recording.add(level, { tierId: 2 })
      }

      // The ceiling takes the served fragment first, then the first waiting level fragment, the second keeping its bytes.
      recording.releaseOldest()
      recording.releaseOldest()

      const waiting = [
        cut(),
        recording.owed(),
        octetsOf(feed),
      ]

      recording.add(packets[2])

      expect([
        waiting,
        cut(),
        recording.owed(),
        recording.levels.get(2)![0].fragments.map(({ bytes, hangsFrom }) => [hangsFrom, bytes]),
      ]).toEqual([
        [
          [
            [0, served],
          ],
          served + first,
          second,
        ],
        [
          [0, served],
          [1, first],
        ],
        served + first,
        [
          [1, undefined],
        ],
      ])
    })

    it('works out a level run\'s settled mark from how far it reaches: none before its first fragment, the leading served fragments whose spans end at '
      + 'or before its reach, moved at a served add, and Infinity at its end packet once none of its fragments waits', () => {
      const writer = new ProducerReferenceTimeWriter()
      const packets = stream(3, { writer })
      const recording = recorded(packets.slice(0, 3))
      const marks: (number | undefined)[] = []

      openLevel(recording, writer)
      marks.push(settledOf(recording))

      // Fragments reaching half a served fragment in, one and a half, then three: the last waits on no served fragment, since it starts inside the second.
      for (const [start, ticks] of [
        [0n, FRAGMENT_TICKS / 2n],
        [FRAGMENT_TICKS / 2n, FRAGMENT_TICKS],
        [3n * FRAGMENT_TICKS / 2n, 3n * FRAGMENT_TICKS / 2n],
      ]) {
        recording.add(levelFragment(writer, start, undefined, ticks), { tierId: 2 })
        marks.push(settledOf(recording))
      }

      recording.add(packets[3])
      marks.push(settledOf(recording))
      endLevel(recording, writer, 3n * FRAGMENT_TICKS)
      marks.push(settledOf(recording))

      expect(marks).toEqual([0, 0, 1, 2, 3, Infinity])
    })

    it('drops at a level run\'s end packet its waiting fragments that start at or after the end it names, no longer counted, keeps those before it waiting '
      + 'until they are placed, and drops a level packet with no run to reach', () => {
      const feed = Object.assign(quietFeed(), { holding: true })
      const writer = new ProducerReferenceTimeWriter()
      const packets = stream(2, { writer })
      const recording = recorded(packets.slice(0, 2), feed)

      openLevel(recording, writer)

      const levels = [1n, 2n].map(index => levelFragment(writer, index * FRAGMENT_TICKS))

      for (const level of levels) {
        recording.add(level, { tierId: 2 })
      }

      const before = octetsOf(feed)

      endLevel(recording, writer, 2n * FRAGMENT_TICKS)

      const ended = [
        octetsOf(feed) - before,
        settledOf(recording),
      ]
      const after = octetsOf(feed)

      // A fragment of the run its end packet ended, and one of a tier whose run never began, have no run to reach.
      recording.add(levelFragment(writer, 3n * FRAGMENT_TICKS), { tierId: 2 })
      recording.add(levelFragment(writer, 0n), { tierId: 3 })

      const unreached = octetsOf(feed) - after

      recording.add(packets[2])

      expect([
        ended,
        unreached,
        [
          ...recording.levels.keys(),
        ],
        placedOf(recording),
        settledOf(recording),
      ]).toEqual([
        [-levels[1].fragments[0].bytes.length, 1],
        0,
        [2],
        [
          [1, FRAGMENT_TICKS],
        ],
        Infinity,
      ])
    })

    it('drops every waiting level fragment, no longer counted, and settles every run at the recording\'s end, its unusability and its drop', () => {
      const feed = Object.assign(quietFeed(), { holding: true })
      const ended = waitingOn(feed)
      const unusable = waitingOn(feed)
      const dropped = waitingOn(feed)
      const runs = dropped.recording.levels.get(2)!

      ended.recording.end()
      unusable.recording.add(unusable.writer.writePacket(mediaFragment({ decodeTime: FRAGMENT_TICKS, trackId: 1 }), WALL_CLOCK))
      dropped.recording.drop()

      expect([
        octetsOf(feed),
        [ended, unusable].map(({ recording }) => [
          recording.closed,
          settledOf(recording),
          placedOf(recording),
        ]),
        [
          runs.map(({ settled }) => settled),
          dropped.recording.levels.size,
        ],
      ]).toEqual([
        [ended, unusable].reduce((total, { recording }) => total + recording.fragment(0)!.bytes!.length, 0),
        [
          [true, Infinity, []],
          [true, Infinity, []],
        ],
        [
          [Infinity],
          0,
        ],
      ])
    })

    it('keeps one episode open while the release rule keeps the octets the ceiling released of a waiting level fragment, alerting once, and ends it once '
      + 'the rule keeps them no longer, the next store past the ceiling raising its own problem', () => {
      const { alerts, feed } = alertingFeed()
      const writer = new ProducerReferenceTimeWriter()
      const recording = recorded(largeStream(1, { writer }), feed)
      const reader = recording.read(0)

      openLevel(recording, writer)

      // Five waiting quarters beside the served one pass the ceiling twice: the served fragment goes first, then the first waiting level fragment.
      for (const index of [1n, 2n, 3n, 4n, 5n]) {
        recording.add(levelFragment(writer, index * FRAGMENT_TICKS, QUARTER), { tierId: 2 })
      }

      const kept = [
        alerts.length,
        recording.owed(),
      ]

      // With the reader gone and the feed no longer holding, the rule keeps none of what the ceiling released, which ends the episode.
      reader.end()
      feed.holding = false
      recording.add(levelFragment(writer, 6n * FRAGMENT_TICKS, QUARTER), { tierId: 2 })

      expect([
        kept,
        alerts.map(({ kind }) => kind),
      ]).toEqual([
        [1, SERVED_RECORDINGS_CEILING / 2],
        ['store-full', 'store-full'],
      ])
    })

    it('releases a waiting level fragment\'s bytes with the served fragment it is placed on, by the release rule', () => {
      const feed = Object.assign(quietFeed(), { holding: true })
      const writer = new ProducerReferenceTimeWriter()
      const packets = stream(4, { writer })
      const recording = recorded(packets.slice(0, 2), feed)

      openLevel(recording, writer)
      recording.add(levelFragment(writer, FRAGMENT_TICKS), { tierId: 2 })

      for (const packet of packets.slice(2)) {
        recording.add(packet)
      }

      const placed = [
        placedOf(recording),
        levelHeld(recording),
      ]

      // A verdict on the fourth fragment keeps the one before it on, and the second goes with the level's fragment placed on it.
      expect(recording.judged(P0 + 3n * D, true)).toBe(true)
      expect([
        placed,
        held(recording),
        levelHeld(recording),
        octetsOf(feed),
      ]).toEqual([
        [
          [
            [1, FRAGMENT_TICKS],
          ],
          [true],
        ],
        [false, false, true, true],
        [false],
        packets[3].fragments[0].bytes.length + packets[4].fragments[0].bytes.length,
      ])
    })

    it('drops, counting it nowhere, a level\'s fragment that falls in no served span and starts before the newest one\'s end', () => {
      const feed = Object.assign(quietFeed(), { holding: true })
      const writer = new ProducerReferenceTimeWriter()
      // Served fragments from 4 seconds on, which leave a level's fragment at 0 before every span.
      const recording = recorded(stream(2, { decodeStart: FRAGMENT_TICKS, writer }), feed)
      const octets = octetsOf(feed)

      addLevel(recording, writer, [0])

      expect([
        placedOf(recording),
        octetsOf(feed) - octets,
        settledOf(recording),
      ]).toEqual([
        [],
        0,
        0,
      ])
    })

    it('keeps a level run whose end packet arrives while its fragments wait its tier\'s open run, its mark below Infinity, until they are placed, which '
      + 'is how a clip\'s track list made in between reads it', () => {
      const writer = new ProducerReferenceTimeWriter()
      const packets = stream(2, { writer })
      const recording = recorded(packets.slice(0, 2))
      // The tiers a clip's track list takes: each whose latest run's mark is not Infinity.
      const open = (): number[] => [
        ...recording.levels.values(),
      ].map(runs => runs.at(-1)!).filter(({ settled }) => settled !== Infinity).map(({ tierId }) => tierId)

      openLevel(recording, writer)
      recording.add(levelFragment(writer, FRAGMENT_TICKS), { tierId: 2 })
      endLevel(recording, writer, 2n * FRAGMENT_TICKS)

      const ended = [
        open(),
        settledOf(recording),
      ]

      recording.add(packets[2])

      expect([
        ended,
        open(),
        placedOf(recording),
        settledOf(recording),
      ]).toEqual([
        [
          [2],
          1,
        ],
        [],
        [
          [1, FRAGMENT_TICKS],
        ],
        Infinity,
      ])
    })

    it('tells level-fragment-dropped of cause released, naming its tier and its seconds, for each level fragment whose served fragment the release rule '
      + 'released', () => {
      const events = captureDebugEvents('HAP-NodeJS:Camera:ServedRecording')
      const writer = new ProducerReferenceTimeWriter()
      // A recording whose feed does not hold and which no reader reads releases each served fragment by the rule as it arrives.
      const recording = recorded(stream(2, { writer }), quietFeed())

      addLevel(recording, writer, [0, 1])

      expect([
        droppedOf(events),
        events.at(-1)?.sentence,
      ]).toEqual([
        [
          ['released', 2, 4],
          ['released', 2, 4],
        ],
        'A served recording dropped a fragment of the video level of tier 2, 4.000 seconds long: its served fragment\'s video was released.',
      ])
    })

    it('tells level-fragment-dropped of cause past-run-end for each waiting level fragment its run\'s end packet drops, and nothing of the one it placed', () => {
      const events = captureDebugEvents('HAP-NodeJS:Camera:ServedRecording')
      const writer = new ProducerReferenceTimeWriter()
      const recording = recorded(stream(2, { writer }))

      // The first fragment hangs from the second served fragment, and the second waits past it, at the end the end packet names.
      openLevel(recording, writer)

      for (const index of [1n, 2n]) {
        recording.add(levelFragment(writer, index * FRAGMENT_TICKS), { tierId: 2 })
      }

      endLevel(recording, writer, 2n * FRAGMENT_TICKS)

      expect(droppedOf(events)).toEqual([
        ['past-run-end', 2, 4],
      ])
    })

    it('tells level-fragment-dropped of cause recording-ended for each level fragment still waiting as the recording ends', () => {
      const events = captureDebugEvents('HAP-NodeJS:Camera:ServedRecording')
      const { recording } = waitingOn(Object.assign(quietFeed(), { holding: true }))

      recording.end()
      recording.end()

      expect(droppedOf(events)).toEqual([
        ['recording-ended', 2, 4],
      ])
    })

    it('tells level-fragment-dropped of cause recording-unusable for each level fragment still waiting as the recording turns unusable', () => {
      const events = captureDebugEvents('HAP-NodeJS:Camera:ServedRecording')
      const { recording, writer } = waitingOn(Object.assign(quietFeed(), { holding: true }))

      recording.add(writer.writePacket(mediaFragment({ decodeTime: FRAGMENT_TICKS, trackId: 1 }), WALL_CLOCK))

      expect(droppedOf(events)).toEqual([
        ['recording-unusable', 2, 4],
      ])
    })

    it('tells level-fragment-dropped of cause recording-dropped for each level fragment still waiting as the recording is dropped, and nothing more at '
      + 'its end after', () => {
      const events = captureDebugEvents('HAP-NodeJS:Camera:ServedRecording')
      const { recording } = waitingOn(Object.assign(quietFeed(), { holding: true }))

      recording.drop()
      recording.end()

      expect(droppedOf(events)).toEqual([
        ['recording-dropped', 2, 4],
      ])
    })

    it('tells level-fragment-dropped of cause no-run, naming no length, for each level fragment with no run to reach, of a tier whose run never began '
      + 'and after its run\'s end packet', () => {
      const events = captureDebugEvents('HAP-NodeJS:Camera:ServedRecording')
      const writer = new ProducerReferenceTimeWriter()
      const recording = recorded(stream(2, { writer }))

      openLevel(recording, writer)
      recording.add(levelFragment(writer, 0n), { tierId: 3 })
      endLevel(recording, writer, 0n)
      recording.add(levelFragment(writer, 0n), { tierId: 2 })

      expect([
        droppedOf(events),
        events[0]?.sentence,
      ]).toEqual([
        [
          ['no-run', 3, 'none'],
          ['no-run', 2, 'none'],
        ],
        'A served recording dropped a fragment of the video level of tier 3: it reached no run of its level.',
      ])
    })

    it('tells level-fragment-dropped of cause untimed for a level fragment whose video run states no decode time, naming its seconds, and one that '
      + 'states no length either, naming none', () => {
      const events = captureDebugEvents('HAP-NodeJS:Camera:ServedRecording')
      const writer = new ProducerReferenceTimeWriter()
      const recording = recorded(stream(2, { writer }))

      openLevel(recording, writer)

      const written = levelFragment(writer, 0n)
      // The level's fragment as no stamp writes it, its video run's fields given left out, which a direct add alone can hand the recording.
      const untimed = (fields: Partial<Mp4TrackFragment>): WrittenPacket => ({
        ...written,
        fragments: written.fragments.map(fragment => ({
          ...fragment,
          runs: fragment.runs.map(run => ({
            ...run,
            ...fields,
          })),
        })),
      })

      recording.add(untimed({ baseMediaDecodeTime: undefined }), { tierId: 2 })
      recording.add(untimed({ baseMediaDecodeTime: undefined, duration: undefined }), { tierId: 2 })

      expect(droppedOf(events)).toEqual([
        ['untimed', 2, 4],
        ['untimed', 2, 'none'],
      ])
    })

    it('tells level-fragment-dropped of cause outside for a level fragment that falls in no served span before the newest one\'s end, as it arrives and '
      + 'as a waiting one falls before the span of the served fragment added after it', () => {
      const events = captureDebugEvents('HAP-NodeJS:Camera:ServedRecording')
      const writer = new ProducerReferenceTimeWriter()
      // One served fragment from 4 seconds to 8, which leaves a level's fragment at 0 before every span, and a level's fragment at 8 waiting until the
      // next served fragment arrives from 12 seconds.
      const recording = recorded(stream(1, { decodeStart: FRAGMENT_TICKS, writer }))

      openLevel(recording, writer)
      recording.add(levelFragment(writer, 0n), { tierId: 2 })
      recording.add(levelFragment(writer, 2n * FRAGMENT_TICKS), { tierId: 2 })

      const waiting = droppedOf(events)

      recording.add(writer.writePacket(mediaFragment({
        decodeTime: 3n * FRAGMENT_TICKS,
        defaultDuration: SAMPLE_DURATION,
        samples: SAMPLES,
        trackId: 1,
      }), WALL_CLOCK))

      expect([
        waiting,
        droppedOf(events),
      ]).toEqual([
        [
          ['outside', 2, 4],
        ],
        [
          ['outside', 2, 4],
          ['outside', 2, 4],
        ],
      ])
    })
  })

  describe('a camera of more than one sensor', () => {
    // Synthetic recorded sensors of a camera, in the sensors' order, as many as given.
    const sensorsOf = (count: number): string[] => Array.from({ length: count }, (_, index) => `${index}a2b3c4d-0000-4000-8000-00000000000a`)

    // A span of NTP units of the nanoseconds or milliseconds given, rounded down, as a hub's time stands from a stamp.
    const nanoseconds = (count: number): bigint => (BigInt(count) << 32n) / 1000000000n
    const milliseconds = (count: number): bigint => (BigInt(count) << 32n) / 1000n

    // Each recorded sensor's recording, its fragments stamped by a writer of its own offset, every sensor's stream cutting on the same instants: an
    // initialization segment and then fragments of the samples given at 90 kHz, from one wall clock.
    function recordingsOf(feed: ServedRecordings, sensors: readonly string[], count: number, samples = SAMPLES): ServedRecording[] {
      return sensors.map((sensor) => {
        const recording = feed.begin(sensor)
        const writer = new ProducerReferenceTimeWriter(recording.offset)

        recording.add(writer.writePacket(initializationSegment(VIDEO), WALL_CLOCK))

        for (let index = 0; index < count; index++) {
          recording.add(writer.writePacket(mediaFragment({
            decodeTime: BigInt(index * samples * SAMPLE_DURATION),
            defaultDuration: SAMPLE_DURATION,
            samples,
            trackId: 1,
          }), WALL_CLOCK))
        }

        return recording
      })
    }

    it.each([2, 3, 4])('gives the recordings of each of %i sensors the offset of its place times a millisecond over the number recorded, which the first '
      + 'stamp adds to its whole millisecond, and reads a time a whole number of milliseconds on from a stamp, 64 nanoseconds before it or 700 after, as '
      + 'that stamp\'s sensor', (count) => {
      const sensors = sensorsOf(count)
      const feed = new ServedRecordings({
        reporter: detachedReporter(),
        sensors,
      })
      const recordings = recordingsOf(feed, sensors, 1)
      const offsets = sensors.map((_, index) => (BigInt(index) << 32n) / (1000n * BigInt(count)))

      expect(recordings.map(({ offset }) => offset)).toEqual(offsets)
      expect(recordings.map(recording => recording.fragment(0)!.place)).toEqual(offsets.map(offset => ntpTime(WALL_CLOCK) + offset))

      for (const [index, recording] of recordings.entries()) {
        const stamp = recording.fragment(0)!.place

        for (const step of [0, 4669, 298669]) {
          for (const stray of [
            -nanoseconds(64),
            nanoseconds(700),
          ]) {
            expect(feed.sensorAt(BigInt.asUintN(64, stamp + milliseconds(step) + stray))).toBe(sensors[index])
          }
        }
      }
    })

    it('finds a verdict\'s and a Start\'s fragment among the recordings of the sensor its time names, on two streams that cut on the same instants every '
      + '4666.667 milliseconds, each hub time standing on whole milliseconds from its recording\'s first stamp, 64 nanoseconds before it, as the hubs\' do', () => {
      const sensors = sensorsOf(2)
      const feed = Object.assign(new ServedRecordings({
        reporter: detachedReporter(),
        sensors,
      }), { holding: true })
      // Fragments of 420000 ticks at 90 kHz, 4666.667 milliseconds, and the hub's whole milliseconds from its first Start to each fragment's: 4669 to the
      // second, then 4667, 4666 and 4667 over and over, each 0.539 milliseconds before to 0.128 after the fragment's own place.
      const recordings = recordingsOf(feed, sensors, 8, 140)
      const steps = [
        0,
        4669,
        4667,
        4666,
        4667,
        4667,
        4666,
        4667,
      ]
      const hubTimes = (recording: ServedRecording): bigint[] => {
        let elapsed = 0

        return steps.map((step) => {
          elapsed += step

          return BigInt.asUintN(64, recording.fragment(0)!.place - nanoseconds(64) + milliseconds(elapsed))
        })
      }

      // The second sensor's recording is the newest, which a lookup across every recording would find first for either sensor's time.
      expect(recordings.map(recording => hubTimes(recording).map(time => feed.fragmentAt(time, 'start')))).toEqual(recordings.map(recording => steps.map((_, index) => ({
        fragment: recording.fragment(index),
        recording,
      }))))
      expect(recordings.map(recording => hubTimes(recording).map(time => feed.judged(time, true)?.recording)))
        .toEqual(recordings.map(recording => steps.map(() => recording)))
    })

    it('names the sensor of the recording that gave up its bytes first in the store-full problem, the oldest recording\'s', () => {
      const sensors = sensorsOf(2)
      const { problems: alerts, reporter } = problemsOf(CAMERA)
      const feed = Object.assign(new ServedRecordings({ reporter, sensors }), { holding: true })
      const older = feed.begin(sensors[1])
      const newer = feed.begin(sensors[0])

      for (const packet of largeStream(3)) {
        older.add(packet)
      }

      for (const packet of largeStream(3, { wallClock: WALL_CLOCK + 60000 })) {
        newer.add(packet)
      }

      expect(alerts).toEqual([
        expect.objectContaining({ kind: 'store-full', sensorUUID: sensors[1] }),
      ])
    })
  })
})
