import type { Mock, MockInstance } from 'vitest'

import type { FrameOptions, ScriptedTierDelegate } from '../../test-utils/cameraFixtures.js'
import type { Deferred } from '../../test-utils/settle.js'
import type { CameraReporter } from './diagnostics/CameraReporter.js'
import type { CameraProblem } from './diagnostics/problems.js'
import type { Mp4StreamSample } from './mp4/Mp4StreamReader.js'
import type { CameraKeyframe, MultiTierStreamingDelegate, SensorStreamTiers, StreamTierMedium, TierDemandReason, TierStream } from './StreamingOptions.js'
import type { KeyframeAnswer, PacketConsumer, StartAnswer, Tier, TierDemand, TierHold, TierHolder } from './TierTable.js'

import { Buffer } from 'node:buffer'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  disposableFor,
  disposedOf,
  endsOf,
  FIRST_VIDEO_SENSOR,
  frames,
  idleStreaming,
  openingStamp,
  pendingStart,
  recordedAlone,
  recordingUses,
  scriptedTierDelegate,
  signalOf,
  streamsOf,
  tierSetOf,
} from '../../test-utils/cameraFixtures.js'
import { buildEmitterConnection } from '../../test-utils/connectionFixtures.js'
import { captureDebug } from '../../test-utils/engineDebug.js'
import {
  pictureSample,
  soundSample,
  TIER_STREAM_PARAMETER_SETS,
  tierPicture,
  tierStreamFragment,
  tierStreamInitialization,
} from '../../test-utils/mp4Fixtures.js'
import { detachedReporter, problemsOf } from '../../test-utils/reporterFixtures.js'
import { deferred, fakeTimeoutSignals, settle } from '../../test-utils/settle.js'
import { ntpTime } from '../util/ntp.js'
import { TierBuffer } from './buffer/CameraBuffer.js'
import { Mp4StreamReader } from './mp4/Mp4StreamReader.js'
import { ClockRun } from './rtp/RTPClock.js'
import { DELEGATE_CALL_TIMEOUT } from './session/settleWithin.js'
import { bestStreamTier, validateVideoSensors } from './StreamingOptions.js'
import { TierPacer } from './TierPacer.js'
import { DemandHalf, TierTable } from './TierTable.js'

// The fixture's tiers of its first video sensor.
const TIERS = tierSetOf(FIRST_VIDEO_SENSOR)

// The ticks of a millisecond on the picture's 90 kHz track and on the sound's 48 kHz track.
const PICTURE_TICKS = 90
const SOUND_TICKS = 48

// One Opus packet of 20 ms, its table-of-contents octet stating that length.
const SOUND = Buffer.from([0xFC, 0x01, 0x02])

// A fragment of a tier's stream, every time and length in milliseconds: its pictures from a decode time, each of the length given and of the octets given,
// the picture fixture's own where a row gives none, the first a keyframe carrying its parameter sets when asked, and its sounds of 20 ms each from a decode
// time of their own.
interface FragmentFixture {
  readonly keyframe?: boolean
  readonly octets?: number
  readonly pictureAt?: number
  readonly pictures?: readonly number[]
  readonly soundAt?: number
  readonly sounds?: number
}

function fragment({ keyframe = false, octets, pictureAt = 0, pictures = [], soundAt = 0, sounds = 0 }: FragmentFixture): Buffer {
  return tierStreamFragment({
    picture: pictures.map((length, index) => ({
      ...tierPicture({ inBand: true, keyframe: keyframe && (index === 0), octets }),
      duration: Math.round(length * PICTURE_TICKS),
    })),
    pictureTime: BigInt(Math.round(pictureAt * PICTURE_TICKS)),
    sound: Array.from({ length: sounds }, () => soundSample(SOUND)),
    soundTime: BigInt(Math.round(soundAt * SOUND_TICKS)),
  })
}

// What the debug event of a demand a reset withdrew says became of it.
const WITHDRAWAL = 'when its service ended every session: the demand is withdrawn and every join waiting on it is refused'

// One frame a viewer was handed: the moment of its release, in milliseconds from the row's start, its time in milliseconds, whether it opened a run, and
// the timestamp it was handed at, whole.
interface Release {
  readonly at: number
  readonly opensRun: boolean
  readonly time: number
  readonly timestamp: number
}

interface Rig {
  readonly delegate: ScriptedTierDelegate
  readonly table: TierTable
  // The fixture's video tier 1, whose buffer the table made.
  readonly tier: Tier
  // The stream the delegate was handed for the tier's latest demand.
  readonly stream: () => TierStream
  // Moves the mock clock to a moment of the row's own timeline, in milliseconds from its start, each timer due by then running at its own moment.
  readonly at: (moment: number) => Promise<void>
  // Joins a viewer that keeps every frame of a medium it is handed, with the moment of its release.
  readonly view: (medium?: StreamTierMedium) => { readonly hold: TierHold, readonly holder: TierHolder & { tierFailed: Mock<() => void> }, readonly releases: Release[] }
}

function scriptedHolder(): TierHolder & { tierFailed: Mock<() => void> } {
  return {
    tierFailed: vi.fn<() => void>(),
  }
}

// A table of the fixture's tiers on mock timers, each video tier holding a buffer, whose timeline starts at the moment it is made, reporting to a scripted
// delegate unless a row hands one of its own, made from the fixture's tier set unless a row hands one of its own, and reporting its problems through a
// reporter of no camera unless a row hands one of its own.
function rig(delegate: ScriptedTierDelegate = scriptedTierDelegate(), tiers: SensorStreamTiers = TIERS, reporter: CameraReporter = detachedReporter()): Rig {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'performance'],
  })

  const table = new TierTable(delegate, tiers, options => new TierBuffer(options), reporter)
  const tier = table.videoTiers.get(1)!
  const zero = performance.now()

  return {
    at: async (moment) => {
      await vi.advanceTimersByTimeAsync(zero + moment - performance.now())
    },
    delegate,
    stream: () => delegate.tierDemandStarted.mock.calls.at(-1)![0],
    table,
    tier,
    view: (medium = 'video') => {
      const holder = scriptedHolder()
      const releases: Release[] = []
      const hold = table.joinFrames(tier, medium, holder, {
        take: (frame, timestamp, opensRun) => {
          releases.push({
            at: performance.now() - zero,
            opensRun,
            time: Math.round(frame.time / 1000),
            timestamp,
          })
        },
      })

      return { hold, holder, releases }
    },
  }
}

/* The start delays a viewer's pictures read over fragments of one picture each, as Mp4FrameFeed's asking rows read them: each fragment arrives at a moment
 * of the row's own timeline with a picture of the length given, each in milliseconds, its decode time the sum of the lengths before it since the stream's
 * last initialization segment, which a fragment written as null stands for, and each run's first picture a keyframe, which the viewer is sent first. Each
 * delay is the picture's release less its fragment's arrival.
 */
async function delaysOver(arrivals: readonly (readonly [number, number] | null)[]): Promise<number[]> {
  const { at, stream, view } = rig()
  const { releases } = view()
  const arrived: number[] = []
  let decoded = 0
  let moment = 0

  stream().write(tierStreamInitialization())

  for (const arrival of arrivals) {
    if (arrival === null) {
      stream().write(tierStreamInitialization())
      decoded = 0
      continue
    }

    const [time, length] = arrival

    moment = time
    await at(moment)
    stream().write(fragment({
      keyframe: decoded === 0,
      pictureAt: decoded,
      pictures: [length],
    }))
    arrived.push(moment)
    decoded += length
  }

  await at(moment + 1000)

  expect(releases).toHaveLength(arrived.length)

  return releases.map(({ at: released }, index) => released - arrived[index])
}

/* The moments a viewer's pictures are released at over a pile of the length given, handed over as a live stream hands a pile: pictures 100 ms long from a
 * keyframe, each written a millisecond after the one before, and a picture written 100 ms after the pile's last, each moment in milliseconds of the row's
 * own timeline. The writes fall on whole milliseconds because the mock clock runs a timer at a whole millisecond and carries a tick's fraction into the
 * moment a release reads, which would put that fraction in every reading.
 */
async function releasesOverPile(pile: number): Promise<number[]> {
  const { at, stream, view } = rig()
  const { releases } = view()

  stream().write(tierStreamInitialization())

  for (let index = 0; index < pile; index++) {
    await at(index)
    stream().write(fragment({
      keyframe: index === 0,
      pictureAt: index * 100,
      pictures: [100],
    }))
  }

  await at(pile + 99)
  stream().write(fragment({
    pictureAt: pile * 100,
    pictures: [100],
  }))
  await at(pile + 2000)

  return releases.map(({ at: released }) => released)
}

// A session at home as the table sees it, one packet consumer of a medium joined through a holder of its own: its consumer, whose room a row sets and each
// packet sent takes one of, and the timestamp of each packet it was sent.
interface Session {
  readonly consumer: PacketConsumer & { free: number }
  readonly hold: TierHold
  readonly holder: TierHolder & { tierFailed: Mock<() => void> }
  readonly stamps: number[]
}

// One medium's half of a session at home: its packet consumer and the timestamp of each packet it was sent.
type SessionHalf = Pick<Session, 'consumer' | 'stamps'>

function sessionHalf(free: number): SessionHalf {
  const stamps: number[] = []
  const consumer = {
    capacity: Number.POSITIVE_INFINITY,
    free,
    send: (packet: Buffer): boolean => {
      stamps.push(packet.readUInt32BE(4))
      consumer.free--

      return true
    },
  }

  return { consumer, stamps }
}

function session(table: TierTable, tier: Tier, free: number, medium: StreamTierMedium = 'video'): Session {
  const holder = scriptedHolder()
  const half = sessionHalf(free)
  const hold = table.join(tier, holder, buildEmitterConnection(), [medium], () => half.consumer)

  return {
    ...half,
    hold,
    holder,
  }
}

// A session at home of the picture and the sound, joined in one step through a holder of its own, each half's room given.
function sessionOfBoth(table: TierTable, tier: Tier, free: Readonly<Record<StreamTierMedium, number>>): Record<StreamTierMedium, SessionHalf> {
  const halves = {
    audio: sessionHalf(free.audio),
    video: sessionHalf(free.video),
  }

  table.join(tier, scriptedHolder(), buildEmitterConnection(), ['video', 'audio'], medium => halves[medium].consumer)

  return halves
}

// A frame consumer of a medium, the picture unless the row names the sound, joined before a row writes anything, which keeps the time in milliseconds of
// each frame it is handed by the timestamp the frame was placed at. A row reads a session's packets by the frames they carry. A frame consumer is handed
// that timestamp whole and a packet carries it in 32 bits, which is why each is kept as a packet carries it, whatever offset the sensor's clock drew.
function placements(table: TierTable, tier: Tier, medium: StreamTierMedium = 'video'): Map<number, number> {
  const placed = new Map<number, number>()

  table.joinFrames(tier, medium, scriptedHolder(), {
    take: (frame, timestamp) => {
      placed.set(timestamp % 0x100000000, Math.round(frame.time / 1000))
    },
  })

  return placed
}

// The timestamp a placements consumer recorded for the picture of a time, in milliseconds, as a packet carries it.
function stampOf(placed: ReadonlyMap<number, number>, time: number): number {
  return [...placed].find(([, placedTime]) => placedTime === time)![0]
}

// The highest timestamp a viewer of the live releases was handed by a moment of the row's timeline, the highest its tier's picture was placed at by then.
function highestBy(live: readonly Release[], moment: number): number {
  return Math.max(...live.filter(({ at }) => at <= moment).map(({ timestamp }) => timestamp))
}

// The moment of the first release a viewer of the live releases was handed whose timestamp stands at or above a given one, the turn whose release the live
// edge first reaches that timestamp in.
function reachedAt(live: readonly Release[], timestamp: number): number | undefined {
  return live.find(release => release.timestamp >= timestamp)?.at
}

/* The pictures of an opening of a stream of pictures a thirtieth of a second apart, from the keyframe of the index given to the picture before the other
 * index given, as the rule hands them to a viewer of the picture: each at its timestamp past the highest placed as the opening took its keyframe, in the
 * turn whose release first reaches that timestamp, and with the run-opening flag unset.
 */
function stretch(live: readonly Release[], highest: number, from: number, to: number): Release[] {
  return Array.from({ length: to - from }, (_picture, index) => {
    const timestamp = openingStamp(highest, index * 100 / 3)

    return {
      at: reachedAt(live, timestamp)!,
      opensRun: false,
      time: Math.round((from + index) * 100 / 3),
      timestamp,
    }
  })
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('tierPacer', () => {
  describe('the rule of Mp4FrameFeed', () => {
    it('holds each fragment\'s first picture to a target that rises at once to a later arrival, and holds the fragments after it as it falls', async () => {
      // A 500 ms picture on its own time, then a 600 ms picture arriving 100 ms late, which raises the target to 100 at once, and then 500 ms pictures on
      // their own time again, each held to the target as it falls 1 ms in each half second between arrivals.
      expect(await delaysOver([
        [0, 500],
        [600, 600],
        [1100, 500],
        [1600, 500],
      ])).toEqual([0, 0, 99, 98])
    })

    it('lets the target fall 2 ms for each second between arrivals and never below the arrival in hand', async () => {
      // A picture arriving 100 ms late raises the target to 100. The next two, on their own time a second apart, are held to 98 and 96. The one after
      // arrives 95 ms late, above the 94 the target would fall to, which means it is held to nothing and sets 95. The next is held to 93.
      expect(await delaysOver([
        [100, 1100],
        [1100, 1000],
        [2100, 905],
        [3100, 1095],
        [4100, 1000],
      ])).toEqual([0, 98, 96, 0, 93])
    })

    it('holds no picture of a stall past the ceiling, and holds the next to the ceiling, a second above the floor, less a second\'s fall', async () => {
      expect(await delaysOver([
        [0, 500],
        [1700, 1900],
        [2700, 1000],
      ])).toEqual([0, 0, 698])
    })

    it('fades a target the ceiling holds back to the arrivals\' own lateness at its rate of fall', async () => {
      const delays = await delaysOver([
        [0, 500],
        [1700, 1900],
        ...Array.from({ length: 351 }, (_, second): [number, number] => [2700 + 1000 * second, 1000]),
      ])

      expect(delays).toEqual([
        0,
        0,
        ...Array.from({ length: 351 }, (_, second) => Math.max(698 - 2 * second, 0)),
      ])
    })

    it.each([
      { counted: 'still sets the floor', delay: 100, gap: 1999 },
      { counted: 'has left the floor\'s window', delay: 399, gap: 2000 },
    ])('reads an arrival $gap ms before the newest as one that $counted', async ({ delay, gap }) => {
      // A picture on its own time, then a stall the gap after it, 1299 ms late at 1999 ms and 1300 ms late at 2000 ms, and half a second on a picture 899 or
      // 900 ms late, held to the target the stall left less half a second's fall.
      expect(await delaysOver([
        [0, 700],
        [gap, 900],
        [gap + 500, 500],
      ])).toEqual([0, 0, delay])
    })

    it('starts the target, the floor and the run\'s first decode time afresh at an initialization segment', async () => {
      // A second-long picture on its own time and a new initialization segment after it; 1200 ms later a picture 1200 ms late on the new stream's time; and
      // a second after it a picture 50 ms less late, held to that picture's lateness less a second's fall. A rule kept across the segment would hold the
      // target to the ceiling above the first arrival, and the last picture would be held to nothing.
      expect(await delaysOver([
        [0, 1000],
        null,
        [1200, 1050],
        [2200, 1000],
      ])).toEqual([0, 0, 48])
    })

    it('starts the floor afresh at an initialization segment after a quiet gap', async () => {
      expect(await delaysOver([
        [0, 100],
        null,
        [1050, 550],
        [1550, 550],
      ])).toEqual([0, 0, 49])
    })

    it('reads every fragment the plugin\'s stream delivers into the target and the floor, a hold of 299.5 ms read at the next whole millisecond', async () => {
      // The second picture arrives 100 ms late, and half a second on the third, 600 ms early, is held to that lateness less half a second's fall. Half a
      // second later the fourth, 1400 ms early, puts that lateness in the floor and holds the target to the ceiling a second above it, 400 ms early, which
      // holds the picture the whole second. Half a second on the fifth, 1100 ms early, is held to that target less half a second's fall. The sixth, 350 ms
      // early, arrives past the ceiling. The seventh, 700 ms early a quarter second on, is held to the ceiling the fourth's lateness still sets, less a
      // quarter second's fall.
      expect(await delaysOver([
        [0, 1000],
        [1100, 1200],
        [1600, 1300],
        [2100, 200],
        [2600, 100],
        [3450, 600],
        [3700, 500],
      ])).toEqual([0, 0, 699, 1000, 699, 0, 300])
    })

    it('paces a pile within the ceiling whole, and holds the stream after it that far behind', async () => {
      expect(await releasesOverPile(7)).toEqual([0, 100, 200, 300, 400, 500, 600, 700])
    })

    it('paces a pile past the ceiling for its first second, and sends each picture past it a second after it arrived', async () => {
      expect(await releasesOverPile(15)).toEqual([
        0,
        100,
        200,
        300,
        400,
        500,
        600,
        700,
        800,
        900,
        1000,
        1011,
        1012,
        1013,
        1014,
        1114,
      ])
    })
  })

  describe('the schedule', () => {
    it('sends a fragment\'s later pictures at their decode times\' distance from its first, its sound at its own distance or at its start, and what a '
      + 'fragment has left at the next fragment\'s start', async () => {
      const { at, stream, view } = rig()
      const pictures = view('video').releases
      const sounds = view('audio').releases

      // A keyframe with its sound on their own time. At 1.9 s, 1800 ms late and past the ceiling, a fragment of pictures a frame apart from 1.1 s with sound
      // from 1.08 s, the first sound timed before the fragment's first picture; and 50 ms after it, the next fragment, whose start falls before the last of
      // those pictures is due.
      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictureAt: 1000,
        pictures: [100],
        soundAt: 1000,
        sounds: 1,
      }))
      await at(1900)
      stream().write(fragment({
        pictureAt: 1100,
        pictures: [100 / 3, 100 / 3, 100 / 3],
        soundAt: 1080,
        sounds: 4,
      }))
      await at(1950)
      stream().write(fragment({
        pictureAt: 1200,
        pictures: [100],
      }))
      await at(2900)

      expect(pictures.map(({ at: released, time }) => [time, released])).toEqual([
        [1000, 0],
        [1100, 1900],
        [1133, 1934],
        [1167, 1950],
        [1200, 1950],
      ])
      expect(sounds.map(({ at: released, time }) => [time, released])).toEqual([
        [1000, 0],
        [1080, 1900],
        [1100, 1900],
        [1120, 1920],
        [1140, 1940],
      ])
    })

    it('releases nothing of a fragment written in pieces before its end, and holds the fragment after it to the target its end\'s arrival set', async () => {
      const { at, stream, view } = rig()
      const { releases } = view()
      const spread = fragment({
        pictureAt: 100 / 3,
        pictures: [100 / 3],
        soundAt: 100 / 3,
        sounds: 1,
      })

      // A fragment of a keyframe whole at 0 ms, one whose picture arrives whole at 33 ms and whose sound, the rest of it, at 133 ms, and one whole at 140 ms.
      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [100 / 3],
      }))
      await at(33)
      stream().write(spread.subarray(0, spread.length - SOUND.length))
      await at(132)

      expect(releases.map(({ at: released }) => released)).toEqual([0])

      await at(133)
      stream().write(spread.subarray(spread.length - SOUND.length))
      await at(140)
      stream().write(fragment({
        pictureAt: 200 / 3,
        pictures: [100 / 3],
      }))
      await at(1000)

      // The spread fragment's end arrived 99.7 ms late: the next picture, arriving 73.3 ms late 7 ms after it, is held to that target less what it
      // falls in those 7 ms, and leaves at 166.3 ms.
      expect(releases.map(({ at: released }) => released)).toEqual([0, 133, 167])
    })

    it.each([
      { end: 'an initialization segment', marked: false },
      { end: 'a mark inside a fragment\'s media', marked: true },
    ])('starts the rule afresh at $end, what the ended run left leaving first in the next turn and none of it lost', async ({ marked }) => {
      const { at, stream, view } = rig()
      const { releases } = view()
      const cut = fragment({
        pictureAt: 1000,
        pictures: [1000 / 3, 1000 / 3],
      })

      // A fragment of pictures a third of a second apart from a keyframe, whose last is due at 667 ms when its run ends at 500 ms. With the mark, the next
      // fragment has handed on its first picture alone when the plugin marks the discontinuity inside its media data.
      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [1000 / 3, 1000 / 3, 1000 / 3],
      }))

      if (marked) {
        await at(400)
        stream().write(cut.subarray(0, cut.length - tierPicture().data.length))
      }

      await at(500)

      if (marked) {
        stream().discontinuity()
      } else {
        stream().write(tierStreamInitialization())
      }

      // The new run opens with a keyframe 1200 ms late on its own time, and a second later a picture 50 ms less late is held to that lateness less a
      // second's fall. A rule kept across the run's end would hold the target to the ceiling above the ended run's first arrival, and the last picture
      // would be held to nothing.
      await at(1200)
      stream().write(fragment({
        keyframe: true,
        pictures: [1050],
      }))
      await at(2200)
      stream().write(fragment({
        pictureAt: 1050,
        pictures: [1000],
      }))
      await at(3000)

      expect(releases.map(({ at: released, opensRun, time }) => [time, released, opensRun])).toEqual([
        [0, 0, true],
        [333, 334, false],
        [667, 500, false],
        ...(marked
          ? [
              [1000, 500, false],
            ]
          : []),
        [0, 1200, true],
        [1050, 2248, false],
      ])
    })

    it('sends a viewer the samples a mark inside a fragment\'s media cuts and what their run has left in the next turn after the mark, with nothing '
      + 'written after it, and opens a run at a fragment written later', async () => {
      const { at, stream, view } = rig()
      const { releases } = view()
      const cut = fragment({
        pictureAt: 1000,
        pictures: [1000 / 3, 1000 / 3],
      })

      // A fragment of pictures a third of a second apart from a keyframe, whose last is due at 667 ms; the next fragment's first picture handed on at 400
      // ms; and a mark inside that fragment's media data at 500 ms, after which the stream writes nothing until 2 s, when the next run opens on a keyframe.
      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [1000 / 3, 1000 / 3, 1000 / 3],
      }))
      await at(400)
      stream().write(cut.subarray(0, cut.length - tierPicture().data.length))
      await at(500)
      stream().discontinuity()
      await at(1500)

      expect(releases.map(({ at: released, opensRun, time }) => [time, released, opensRun])).toEqual([
        [0, 0, true],
        [333, 334, false],
        [667, 500, false],
        [1000, 500, false],
      ])

      await at(2000)
      stream().write(fragment({
        keyframe: true,
        pictures: [1000 / 3],
      }))
      await at(2100)

      expect(releases.slice(4).map(({ at: released, opensRun, time }) => [time, released, opensRun])).toEqual([
        [0, 2000, true],
      ])
    })

    it('sends a viewer what its run has left in the next turn after an initialization segment, with nothing written after it', async () => {
      const { at, stream, view } = rig()
      const { releases } = view()

      // A fragment of pictures a third of a second apart from a keyframe, whose last is due at 667 ms when a new initialization segment ends its run at 500
      // ms.
      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [1000 / 3, 1000 / 3, 1000 / 3],
      }))
      await at(500)
      stream().write(tierStreamInitialization())
      await at(600)

      expect(releases.map(({ at: released, time }) => [time, released])).toEqual([
        [0, 0],
        [333, 334],
        [667, 500],
      ])
    })

    it('holds a fragment whose start falls before the leaving of the fragment before it to that leaving, its later pictures due from there', async () => {
      const { at, stream, view } = rig()
      const { releases } = view()

      // A keyframe of 100 ms arriving 100 ms late raises the target to 100, and a fragment of three pictures a tick apart, on its own time in the same moment,
      // leaves at 200 ms. The next fragment, a tick after them, arrives at 199 ms 99 ms late: its start, 199.8 ms, falls before that leaving, and its
      // second picture, 1.1 ms after its first, is due 1.1 ms after 200 ms, at the turn of 202 ms.
      stream().write(tierStreamInitialization())
      await at(100)
      stream().write(fragment({
        keyframe: true,
        pictures: [100],
      }))
      stream().write(fragment({
        pictureAt: 100,
        pictures: [1 / 90, 1 / 90, 1 / 90],
      }))
      await at(199)
      stream().write(fragment({
        pictureAt: 9003 / 90,
        pictures: [1.1, 1.1],
      }))
      await at(1000)

      expect(releases.map(({ at: released, time }) => [time, released])).toEqual([
        [0, 100],
        [100, 200],
        [100, 200],
        [100, 200],
        [100, 200],
        [101, 202],
      ])
    })

    it('reads no fragment of sound alone into the rule, sending its sound on the schedule of the last fragment of its run that held a picture, or in the '
      + 'next turn before any picture of its run', async () => {
      const { at, stream, view } = rig()
      const pictures = view('video').releases
      const sounds = view('audio').releases

      // A stream cut by duration: a first fragment of a keyframe alone; a fragment of sound alone 30 ms late; and a picture with its sound on its own time.
      // Read into the rule, the late fragment of sound would hold the next picture about 23 ms.
      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [100 / 3],
      }))
      await at(30)
      stream().write(fragment({ soundAt: 0, sounds: 2 }))
      await at(40)
      stream().write(fragment({
        pictureAt: 100 / 3,
        pictures: [100 / 3],
        soundAt: 40,
        sounds: 1,
      }))
      await at(100)

      // A discontinuity, and a run that opens with a fragment of sound alone, sent in the next turn, and a keyframe after it.
      stream().discontinuity()
      stream().write(fragment({ soundAt: 1000, sounds: 1 }))
      await at(110)
      stream().write(fragment({
        keyframe: true,
        pictureAt: 1000,
        pictures: [100 / 3],
      }))
      await at(1000)

      expect(pictures.map(({ at: released, time }) => [time, released])).toEqual([
        [0, 0],
        [33, 40],
        [1000, 110],
      ])
      expect(sounds.map(({ at: released, opensRun, time }) => [time, released, opensRun])).toEqual([
        [0, 30, true],
        [20, 30, false],
        [40, 47, false],
        [1000, 100, true],
      ])
    })

    it('answers the buffer where the pictures it holds back begin, its first picture not yet due, and Infinity where it waits on nothing and once halted',
      async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined)
        const { at, stream, tier, view } = rig()

        view()

        const pacer = tier.demand!.pacer
        const answers = [
          pacer.heldFrom(),
        ]

        // A fragment of three pictures written at once falls due at its pictures' decode times from its arrival: the picture at 100 ms waits at the write,
        // the one at 200 ms at 150 ms, and none at 300 ms.
        stream().write(tierStreamInitialization())
        stream().write(fragment({
          keyframe: true,
          pictures: [100, 100, 100],
        }))

        const orders = tier.buffer.samples.map(({ order }) => order)

        answers.push(pacer.heldFrom())
        await at(150)
        answers.push(pacer.heldFrom())
        await at(300)
        answers.push(pacer.heldFrom())

        // A fragment written at 300 ms falls due from its arrival, its keyframe at once and its picture at 400 ms waiting, and the demand's failure halts the
        // pacer, which lets go what waits.
        stream().write(fragment({
          keyframe: true,
          pictureAt: 300,
          pictures: [100, 100],
        }))

        const later = tier.buffer.samples.map(({ order }) => order)

        answers.push(pacer.heldFrom())
        stream().fail('a synthetic failure')
        answers.push(pacer.heldFrom())

        expect(answers).toEqual([
          Number.POSITIVE_INFINITY,
          orders[1],
          orders[2],
          Number.POSITIVE_INFINITY,
          later[1],
          Number.POSITIVE_INFINITY,
        ])
      })
  })

  describe('a restart the plugin marks', () => {
    it('ends the demand\'s run once at a restart that opens with a fragment of sound alone where the buffer holds no run of sound, and hands a viewer '
      + 'joining before the restart\'s keyframe is released no keyframe of the run before it', async () => {
      const { at, stream, view } = rig()
      const ends = vi.spyOn(ClockRun.prototype, 'end')

      view()
      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [100 / 3],
      }))
      stream().write(fragment({
        pictureAt: 100 / 3,
        pictures: [100 / 3],
      }))
      await at(100)

      // The stream carried no sound before the restart, which opens with a fragment of sound alone, sent in the next turn, and a keyframe written later.
      stream().discontinuity()
      stream().write(fragment({ sounds: 1 }))
      await at(110)

      const late = view()

      await at(120)
      stream().write(fragment({
        keyframe: true,
        pictures: [100 / 3],
      }))
      await at(300)

      expect(ends).toHaveBeenCalledOnce()
      expect(late.releases.map(({ at: released, opensRun, time }) => [time, released, opensRun])).toEqual([
        [0, 120, true],
      ])
    })

    it('ends the buffer\'s run at the first sample its format check lets through after a restart whose first sample it refuses', async () => {
      const { at, stream, tier, view } = rig()
      const told: string[] = []

      view()
      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [100 / 3],
      }))
      stream().write(fragment({
        pictureAt: 100 / 3,
        pictures: [100 / 3],
      }))
      await at(100)
      tier.buffer.takePlace({
        displaced: () => undefined,
        ending: () => {
          told.push('end')
        },
        taken: ({ time }) => {
          told.push(`picture ${Math.round(time / 1000)}`)
        },
      })

      // The restart's first fragment opens with a picture whose lengths do not tile it, which the format check refuses, and a picture after it.
      stream().discontinuity()
      stream().write(tierStreamFragment({
        picture: [
          pictureSample(Buffer.alloc(3, 0xA5)),
          tierPicture(),
        ],
      }))

      expect(told).toEqual(['end', 'picture 33'])
      expect(tier.buffer.samples).toEqual([])
    })
  })

  describe('viewers and the timer', () => {
    it('arms no timer while no viewer is joined, letting go each sample as it falls due, and arms one for a viewer that joins', async () => {
      const { at, stream, table, tier, view } = rig()
      // The demand's silence clock, which runs from its first picture beside whatever timer the pacer arms.
      const silence = 1

      // A picture let go as it falls due while the library alone holds the tier, and a keyframe that falls due after a viewer joins, its first picture.
      table.hold(tier, scriptedHolder(), 'recording')
      stream().write(tierStreamInitialization())
      stream().write(fragment({
        pictures: [100 / 3],
      }))
      stream().write(fragment({
        keyframe: true,
        pictureAt: 100 / 3,
        pictures: [100 / 3],
      }))

      expect(vi.getTimerCount()).toBe(silence)

      await at(10)
      const { releases } = view()

      expect(vi.getTimerCount()).toBe(silence + 1)

      await at(100)

      expect(releases.map(({ at: released, time }) => [time, released])).toEqual([
        [33, 34],
      ])
      expect(vi.getTimerCount()).toBe(silence)
    })

    it('lets each sample of a tier only the library holds go at a fragment\'s end as it falls due: a viewer that joins later is handed the next picture '
      + 'where a run opened at the first fragment\'s arrival places it', async () => {
      const { at, stream, table, tier } = rig()
      const zero = performance.now()
      const stamps: number[] = []

      // Pictures a third of a second long on their own time: the first two, neither a keyframe, arrive while the library alone holds the tier, which is why a viewer
      // joining at 500 ms joins the live releases. The third, a keyframe, arrives after the join.
      table.hold(tier, scriptedHolder(), 'recording')
      stream().write(tierStreamInitialization())
      stream().write(fragment({
        pictures: [1000 / 3],
      }))
      await at(1000 / 3)
      stream().write(fragment({
        pictureAt: 1000 / 3,
        pictures: [1000 / 3],
      }))
      await at(500)
      table.joinFrames(tier, 'video', scriptedHolder(), {
        take: (_frame, timestamp) => {
          stamps.push(timestamp)
        },
      })
      await at(2000 / 3)
      stream().write(fragment({
        keyframe: true,
        pictureAt: 2000 / 3,
        pictures: [1000 / 3],
      }))
      await at(1000)

      expect(stamps).toEqual([
        tier.context.clock.timestamp('video', zero) + 60000,
      ])
    })

    it('paces a viewer joining a tier the library has held by the target the arrivals before its join set, a late one among them', async () => {
      const { at, stream, table, tier, view } = rig()

      // A second-long picture on its own time and a picture 100 ms late while the library alone holds the tier, neither a keyframe, then a viewer, and a
      // keyframe on its own time, held to the late one's target less 0.9 s of fall.
      table.hold(tier, scriptedHolder(), 'recording')
      stream().write(tierStreamInitialization())
      stream().write(fragment({
        pictures: [1000],
      }))
      await at(1100)
      stream().write(fragment({
        pictureAt: 1000,
        pictures: [1000],
      }))
      await at(1500)
      const { releases } = view()
      await at(2000)
      stream().write(fragment({
        keyframe: true,
        pictureAt: 2000,
        pictures: [1000],
      }))
      await at(3000)

      expect(releases.map(({ at: released, time }) => [time, released])).toEqual([
        [2000, 2099],
      ])
    })

    it('sends a viewer joining a tier the library has held no sample that fell due before its join', async () => {
      const { at, stream, table, tier, view } = rig()

      // Pictures that are no keyframe, each with its sound, fall due while the library alone holds the tier, and a keyframe with its sound arrives after a
      // viewer of the picture and the sound joins. The sound, which waits for no keyframe, reads what the join let go as the picture does.
      table.hold(tier, scriptedHolder(), 'recording')
      stream().write(tierStreamInitialization())
      stream().write(fragment({
        pictures: [100 / 3],
        sounds: 1,
      }))
      stream().write(fragment({
        pictureAt: 100 / 3,
        pictures: [100 / 3],
        soundAt: 100 / 3,
        sounds: 1,
      }))
      await at(50)
      const pictures = view('video').releases
      const sounds = view('audio').releases
      await at(60)
      stream().write(fragment({
        keyframe: true,
        pictureAt: 200 / 3,
        pictures: [100 / 3],
        soundAt: 200 / 3,
        sounds: 1,
      }))
      await at(1000)

      expect({
        pictures: pictures.map(({ time }) => time),
        sounds: sounds.map(({ time }) => time),
      }).toEqual({
        pictures: [67],
        sounds: [67],
      })
    })

    it('leaves a sample that fell due before a viewer joins beside one already joined to the turn that releases it, which sends it to both', async () => {
      const { at, stream, view } = rig()
      const first = view('audio')

      // Pictures a third of a second apart from a keyframe, with sounds of 20 ms from the first picture's time, and a second viewer of the sound, which joins
      // the live releases at once, joining in the moment the first sound falls due as it arrives and before the pacer's turn that releases it. A viewer of
      // the picture joining in that moment would open from the keyframe that has fallen due, which is why the sound is the medium the turn alone decides.
      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [1000 / 3, 1000 / 3, 1000 / 3],
        sounds: 3,
      }))
      const second = view('audio')
      await at(1000)

      expect([first, second].map(({ releases }) => releases.map(({ at: released, time }) => [time, released]))).toEqual([
        [
          [0, 0],
          [20, 20],
          [40, 40],
        ],
        [
          [0, 0],
          [20, 20],
          [40, 40],
        ],
      ])
    })

    it('takes off a packet consumer whose send throws in a release, ending its holder alone, logging it once and throwing nothing from the turn', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { at, stream, table, tier } = rig()
      const throwing = scriptedHolder()
      const sending = scriptedHolder()
      const sent: number[] = []
      const send = vi.fn((): boolean => {
        throw new Error('The session\'s socket failed.')
      })

      table.join(tier, throwing, buildEmitterConnection(), ['video'], () => ({
        capacity: Number.POSITIVE_INFINITY,
        free: Number.POSITIVE_INFINITY,
        send,
      }))
      table.join(tier, sending, buildEmitterConnection(), ['video'], () => ({
        capacity: Number.POSITIVE_INFINITY,
        free: Number.POSITIVE_INFINITY,
        send: (packet) => {
          sent.push(packet.length)

          return true
        },
      }))
      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [100 / 3],
      }))
      stream().write(fragment({
        pictureAt: 100 / 3,
        pictures: [100 / 3],
      }))
      await at(100)

      expect(send).toHaveBeenCalledOnce()
      expect(sent).toHaveLength(2)
      expect(throwing.tierFailed).toHaveBeenCalledOnce()
      expect(sending.tierFailed).not.toHaveBeenCalled()
      expect(error).toHaveBeenCalledOnce()
      expect(error.mock.calls[0][0]).toContain('A packet consumer of the picture of the video tier 1')
    })

    it('sends a viewer nothing after its hold\'s release, and leaves no timer after the demand\'s end', async () => {
      const { at, delegate, stream, table, tier, view } = rig()
      const library = table.hold(tier, scriptedHolder(), 'recording')
      const { hold, releases } = view()

      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [100 / 3],
      }))
      stream().write(fragment({
        pictureAt: 100 / 3,
        pictures: [100 / 3],
      }))
      await at(10)
      hold.release()

      // The pacer arms nothing for the library's hold, and the one timer left is the demand's silence clock, which the demand's end stops.
      expect(vi.getTimerCount()).toBe(1)

      await at(100)
      library.release()
      await at(200)

      expect(releases.map(({ time }) => time)).toEqual([0])
      expect(endsOf(delegate)).toBe(1)
      expect(vi.getTimerCount()).toBe(0)
    })

    it.each([
      { end: 'a withdrawal of its pending start' },
      { end: 'a start refused after a write inside' },
    ])('leaves no timer and no place on the tier\'s buffer after $end', async ({ end }) => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { at, delegate, stream, table, tier, view } = rig()
      const pending = deferred()
      const fragmentEnds = vi.spyOn(TierPacer.prototype, 'fragmentEnd')

      delegate.tierDemandStarted.mockImplementationOnce(async (written) => {
        written.write(tierStreamInitialization())
        written.write(fragment({
          pictures: [100 / 3],
        }))
        written.write(fragment({
          pictureAt: 100 / 3,
          pictures: [100 / 3],
        }))

        if (end.startsWith('a withdrawal')) {
          return pending.promise
        }

        throw new Error('The plugin refused the tier.')
      })

      const { hold, releases } = view()
      const first = stream()

      if (end.startsWith('a withdrawal')) {
        table.withdraw('so the row withdraws it')
      }

      await settle()

      expect(tier.demand).toBeUndefined()
      expect(vi.getTimerCount()).toBe(0)

      await at(100)
      hold.release()

      // A later demand on the tier finds no place of the pacer before it on the tier's buffer, and that pacer is told of nothing more.
      view()
      stream().write(tierStreamInitialization())
      stream().write(fragment({
        pictures: [100 / 3],
      }))

      expect(stream()).not.toBe(first)
      expect(fragmentEnds.mock.contexts).toHaveLength(3)
      expect(fragmentEnds.mock.contexts[2]).not.toBe(fragmentEnds.mock.contexts[0])
      expect(releases).toEqual([])
    })

    it('releases nothing from its demand\'s failure on, letting go what waits, and keeps nothing the plugin writes after its own fail', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { at, stream, tier, view } = rig()
      const { holder, releases } = view()

      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [100 / 3],
      }))
      stream().write(fragment({
        keyframe: true,
        pictureAt: 100 / 3,
        pictures: [100 / 3],
      }))
      await at(10)
      stream().fail('a synthetic failure')
      stream().write(fragment({
        keyframe: true,
        pictureAt: 200 / 3,
        pictures: [100 / 3],
      }))

      expect(vi.getTimerCount()).toBe(0)

      await at(200)

      expect(holder.tierFailed).toHaveBeenCalledOnce()
      expect(releases.map(({ time }) => time)).toEqual([0])
      expect(tier.buffer.samples.map(({ time }) => Math.round(time / 1000))).toEqual([33])
    })

    it('fails its demand once the tier\'s buffer takes its place off at a throw, ending each view through its route with no stream-failed problem, and '
      + 'a later view raises a fresh demand', async () => {
      const { problems, reporter } = problemsOf()
      const { at, delegate, stream, tier, view } = rig(scriptedTierDelegate(), TIERS, reporter)
      const first = view()
      const second = view()
      const fragmentEnd = vi.spyOn(tier.demand!.pacer, 'fragmentEnd').mockImplementationOnce(() => {
        throw new Error('The pacer failed to take the buffer\'s step.')
      })

      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [100 / 3],
      }))
      await at(100)

      expect(fragmentEnd).toHaveBeenCalledOnce()
      expect([first.holder.tierFailed.mock.calls.length, second.holder.tierFailed.mock.calls.length]).toEqual([1, 1])
      expect(tier.demand?.serving).toBe(false)
      expect(problems.map(({ kind }) => kind)).toEqual(['library-failure'])

      first.hold.release()
      second.hold.release()
      view()

      expect(delegate.tierDemandStarted).toHaveBeenCalledTimes(2)
    })
  })

  describe('a viewer\'s first picture', () => {
    /* A viewer of the picture from away and one at home, a frame consumer and a session's packet consumer joined in one moment, and what each was handed
     * by the time of each picture in milliseconds: the frame consumer's frames by their own times, and the session's packets, one a picture, by the time of
     * the picture the demand placed at each packet's timestamp, live or in the opening the frame consumer was handed.
     */
    function viewers({ table, tier, view }: Rig): () => { readonly frames: number[], readonly packets: number[] } {
      const place = vi.spyOn(ClockRun.prototype, 'place')
      const away = view()
      const home = session(table, tier, Number.POSITIVE_INFINITY)

      return () => {
        const times = new Map<number, number>()

        for (const [index, [medium, time]] of place.mock.calls.entries()) {
          const timestamp = place.mock.results[index].value

          if ((medium === 'video') && (timestamp !== undefined)) {
            times.set(timestamp >>> 0, Math.round(time / 1000))
          }
        }

        for (const { time, timestamp } of away.releases) {
          times.set(timestamp >>> 0, time)
        }

        return {
          frames: away.releases.map(({ time }) => time),
          packets: home.stamps.map(stamp => times.get(stamp)!),
        }
      }
    }

    it('hands a viewer joined before the stream\'s first write, whose first pictures are no keyframe, the first keyframe first and every picture after '
      + 'it', async () => {
      const live = rig()
      const { at, stream } = live
      const handed = viewers(live)

      stream().write(tierStreamInitialization())
      stream().write(fragment({
        pictures: [100 / 3, 100 / 3],
      }))
      stream().write(fragment({
        keyframe: true,
        pictureAt: 200 / 3,
        pictures: [100 / 3, 100 / 3],
      }))
      await at(1000)

      expect(handed()).toEqual({
        frames: [67, 100],
        packets: [67, 100],
      })
    })

    it('hands a viewer joining once the stream\'s first keyframe has arrived none of the pictures before it the pacer has yet to release', async () => {
      const held = rig()
      const { at, stream, table, tier } = held

      // While the library alone holds the tier, its first picture falls due as it arrives and opens the run, and the keyframe arrives behind pictures
      // the pacer still holds when the viewers join.
      table.hold(tier, scriptedHolder(), 'recording')
      stream().write(tierStreamInitialization())
      stream().write(fragment({
        pictures: [100 / 3, 100 / 3, 100 / 3, 100 / 3],
      }))
      stream().write(fragment({
        keyframe: true,
        pictureAt: 400 / 3,
        pictures: [100 / 3, 100 / 3],
      }))
      await at(10)
      const handed = viewers(held)
      await at(1000)

      expect(handed()).toEqual({
        frames: [133, 167],
        packets: [133, 167],
      })
    })

    it.each([
      { restart: 'a mark', start: 0 },
      { restart: 'an initialization segment', start: 0 },
      { restart: 'a jump', start: 10000 },
    ])('hands a live viewer none of a restart\'s pictures before its keyframe at $restart, and every picture from that keyframe on', async ({ restart, start }) => {
      const live = rig()
      const { at, stream } = live
      const handed = viewers(live)

      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [100 / 3, 100 / 3],
      }))
      await at(100)

      if (restart === 'a mark') {
        stream().discontinuity()
      } else if (restart === 'an initialization segment') {
        stream().write(tierStreamInitialization())
      }

      // The restart's run opens on pictures that are no keyframe, behind the keyframe the viewers were sent in the run before.
      stream().write(fragment({
        pictureAt: start,
        pictures: [100 / 3, 100 / 3],
      }))
      stream().write(fragment({
        keyframe: true,
        pictureAt: start + 200 / 3,
        pictures: [100 / 3, 100 / 3],
      }))
      await at(1000)

      const restarted = [start + 200 / 3, start + 100].map(time => Math.round(time))

      expect(handed()).toEqual({
        frames: [0, 33, ...restarted],
        packets: [0, 33, ...restarted],
      })
    })

    it('hands a viewer joining in the middle of a run whose buffer keeps no keyframe the pacer has released none of the run\'s pictures before its next '
      + 'keyframe', async () => {
      const held = rig()
      const { at, stream, table, tier } = held

      // While the library alone holds the tier, a run of pictures that are no keyframe, the second still held when the viewers join, and the next keyframe
      // after the join.
      table.hold(tier, scriptedHolder(), 'recording')
      stream().write(tierStreamInitialization())
      stream().write(fragment({
        pictures: [100 / 3, 100 / 3],
      }))
      await at(20)
      const handed = viewers(held)
      await at(50)
      stream().write(fragment({
        keyframe: true,
        pictureAt: 200 / 3,
        pictures: [100 / 3],
      }))
      await at(1000)

      expect(handed()).toEqual({
        frames: [67],
        packets: [67],
      })
    })

    it('sends a viewer of both media each sound the pacer releases while its picture waits for a keyframe', async () => {
      const { at, stream, table, tier, view } = rig()
      const away = view('audio').releases

      view('video')

      const home = sessionOfBoth(table, tier, { audio: Number.POSITIVE_INFINITY, video: Number.POSITIVE_INFINITY })

      // Pictures that are no keyframe with their sounds, and a keyframe and more sounds after them, which means each viewer's picture waits through the first sounds.
      stream().write(tierStreamInitialization())
      stream().write(fragment({
        pictures: [100 / 3, 100 / 3],
        sounds: 3,
      }))
      stream().write(fragment({
        keyframe: true,
        pictureAt: 200 / 3,
        pictures: [100 / 3],
        soundAt: 60,
        sounds: 2,
      }))
      await at(1000)

      expect(away.map(({ time }) => time)).toEqual([0, 20, 40, 60, 80])
      expect(home.audio.stamps).toEqual(away.map(({ timestamp }) => timestamp >>> 0))
    })

    it('hands a viewer opened from the buffer and level with the live releases each live picture after its opening, none withheld', async () => {
      const held = rig()
      const { at, stream, table, tier } = held

      // A keyframe and the pictures after it fall due while the library alone holds the tier. The viewers open from that keyframe, and more pictures
      // follow live once their openings are level.
      table.hold(tier, scriptedHolder(), 'recording')
      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [100 / 3, 100 / 3, 100 / 3],
      }))
      await at(80)
      const handed = viewers(held)
      await at(100)
      stream().write(fragment({
        pictureAt: 100,
        pictures: [100 / 3, 100 / 3],
      }))
      await at(1000)

      expect(handed()).toEqual({
        frames: [0, 33, 67, 100, 133],
        packets: [0, 33, 67, 100, 133],
      })
    })

    it('answers a viewer waiting for its first keyframe whose request lands in the turn that keyframe falls due from it, and hands it every live picture '
      + 'once its opening is level, none withheld', async () => {
      const { at, stream, table, tier, view } = rig()

      // While the library alone holds the tier, pictures that are no keyframe arrive. The viewer joins and waits, and its request comes in the turn the keyframe
      // arrives, which falls due on its arrival: the answer opens it from that keyframe before the keyframe's own live release.
      table.hold(tier, scriptedHolder(), 'recording')
      stream().write(tierStreamInitialization())
      stream().write(fragment({
        pictures: [100 / 3, 100 / 3],
      }))
      await at(50)
      const viewer = view()
      await at(200 / 3)
      stream().write(fragment({
        keyframe: true,
        pictureAt: 200 / 3,
        pictures: [100 / 3],
      }))
      const answer = viewer.hold.answerKeyframeRequest()
      await at(100)
      stream().write(fragment({
        pictureAt: 100,
        pictures: [100 / 3, 100 / 3, 100 / 3],
      }))
      await at(1000)

      expect({
        answer,
        handed: viewer.releases.map(({ time }) => time),
      }).toEqual({
        answer: 'answered',
        handed: [67, 100, 133, 167],
      })
    })

    it('hands a live viewer no picture of a restart whose run a fragment of sound alone opens before that run\'s keyframe', async () => {
      const { at, stream, view } = rig()
      const viewer = view()

      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [100 / 3, 100 / 3],
      }))
      await at(100)

      // The mark's run opens on sound: its first pictures, which are no keyframe, are the picture half's first of a run it did not open.
      stream().discontinuity()
      stream().write(fragment({
        soundAt: 0,
        sounds: 2,
      }))
      await at(110)
      stream().write(fragment({
        pictureAt: 40,
        pictures: [100 / 3, 100 / 3],
      }))
      stream().write(fragment({
        keyframe: true,
        pictureAt: 40 + 200 / 3,
        pictures: [100 / 3],
      }))
      await at(1000)

      expect(viewer.releases.map(({ time }) => time)).toEqual([0, 33, 107])
    })
  })

  describe('a shared sensor\'s sound', () => {
    // The fixture's first video sensor with its audio shared: its sound tier is the tier the camera records, its best, tier 1.
    const SHARED_TIERS = tierSetOf({
      ...FIRST_VIDEO_SENSOR,
      audio: {
        ...FIRST_VIDEO_SENSOR.audio,
        source: 'shared',
      },
    })

    it('hands a consumer of the sound of a tier other than the sound tier nothing while that tier\'s stream carries Opus, its buffer describing no sound '
      + 'and its statistics counting none, and a consumer of the sound tier\'s sound each sound', async () => {
      const { at, delegate, table, view } = rig(scriptedTierDelegate(), SHARED_TIERS)
      const sounds = view('audio').releases
      const other = table.videoTiers.get(2)!
      const ignored: number[] = []

      table.joinFrames(other, 'audio', scriptedHolder(), {
        take: (frame) => {
          ignored.push(Math.round(frame.time / 1000))
        },
      })

      const home = session(table, other, Number.POSITIVE_INFINITY, 'audio')

      await at(0)

      // Each tier's stream carries a keyframe, the pictures after it and the sounds beside them, its own Opus track among its tracks.
      for (const tierId of [1, 2]) {
        const stream = streamsOf(delegate, tierId)[0]

        stream.write(tierStreamInitialization())
        stream.write(fragment({
          keyframe: true,
          pictures: [100 / 3, 100 / 3, 100 / 3],
          sounds: 5,
        }))
      }

      await at(1000)

      expect(sounds.map(({ time }) => time)).toEqual([0, 20, 40, 60, 80])
      expect(table.videoTiers.get(1)!.buffer.tracks?.audio).toBeDefined()
      expect(ignored).toEqual([])
      expect(home.stamps).toEqual([])
      expect(other.buffer.tracks?.video).toBeDefined()
      expect(other.buffer.tracks?.audio).toBeUndefined()
      expect(streamsOf(delegate, 2)[0].statistics()).toEqual({
        bytes: 0,
        consumers: 2,
        drops: 0,
        packets: 0,
      })
    })

    it('raises one stream-fault problem for a demand of the sound tier whose stream carries no Opus track, none at a second such initialization segment '
      + 'of that demand, and one again for its next demand', async () => {
      const { problems, reporter } = problemsOf()
      const delegate = scriptedTierDelegate()
      const table = new TierTable(delegate, SHARED_TIERS, options => new TierBuffer(options), reporter)
      const soundTier = table.videoTiers.get(1)!
      const silent = tierStreamInitialization({ sound: false })
      const { sensorUUID } = SHARED_TIERS
      const fault = expect.objectContaining({
        kind: 'stream-fault',
        level: 'warning',
        sensorUUID,
        sentence: `The stream of the video tier 1 of the video sensor "${sensorUUID}" carries no Opus track, though every view of its sensor takes its sound `
          + 'from that stream: no view of its sensor and no recording of the tier has sound.',
        tierId: 1,
      })
      const first = table.hold(soundTier, scriptedHolder(), 'recording')

      await settle()
      streamsOf(delegate, 1)[0].write(silent)
      streamsOf(delegate, 1)[0].write(silent)

      expect(problems).toEqual([fault])

      first.release()
      table.hold(soundTier, scriptedHolder(), 'recording')
      await settle()
      streamsOf(delegate, 1)[1].write(silent)

      expect(problems).toEqual([fault, fault])
    })

    it.each([
      { tier: 'the shared sensor\'s other tier', tierId: 2, tiers: SHARED_TIERS },
      { tier: 'a tier of a sensor stating \'tier\'', tierId: 1, tiers: TIERS },
    ])('raises no problem for $tier whose stream carries no Opus track', async ({ tierId, tiers }) => {
      const { problems, reporter } = problemsOf()
      const delegate = scriptedTierDelegate()
      const table = new TierTable(delegate, tiers, options => new TierBuffer(options), reporter)

      table.hold(table.videoTiers.get(tierId)!, scriptedHolder(), 'recording')
      await settle()
      streamsOf(delegate, tierId)[0].write(tierStreamInitialization({ sound: false }))
      await settle()

      expect(problems).toEqual([])
    })
  })

  it('reads no sound from the stream of a tier whose use is \'record\' and which is not served under a sensor whose audio states \'tier\', its buffer '
    + 'describing none, and reads the served tier\'s own', async () => {
    // The form's example, its tier 4 on demand: the camera serves its buffered tier 2, and nothing reads the sound of its tier 4, which no viewer is offered.
    const { at, delegate, table } = rig(scriptedTierDelegate(), validateVideoSensors([
      {
        ...FIRST_VIDEO_SENSOR,
        tiers: [
          ...recordingUses([2, 3], [3]),
          recordedAlone(true),
        ],
      },
    ], idleStreaming(), false, { prebuffer: true }).tierSets[0])

    for (const tierId of [2, 4]) {
      table.hold(table.videoTiers.get(tierId)!, scriptedHolder(), 'recording')
    }

    await at(0)

    for (const tierId of [2, 4]) {
      streamsOf(delegate, tierId)[0].write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS, sound: true }))
    }

    expect([2, 4].map(tierId => table.videoTiers.get(tierId)!.buffer.tracks?.audio === undefined)).toEqual([false, true])
  })

  describe('a view opening from the buffer', () => {
    it('opens a viewer joining a tier viewers hold, or one only the library has held, from the latest keyframe released, up to the first picture the pacer '
      + 'holds, then sends it each release', async () => {
      for (const held of ['a viewer', 'the library'] as const) {
        const { at, stream, table, tier, view } = rig()
        const zero = performance.now()

        if (held === 'a viewer') {
          view()
        } else {
          table.hold(tier, scriptedHolder(), 'recording')
        }

        stream().write(tierStreamInitialization())
        stream().write(fragment({
          keyframe: true,
          pictures: [100 / 3],
        }))
        stream().write(fragment({
          pictureAt: 100 / 3,
          pictures: [100 / 3],
        }))
        stream().write(fragment({
          pictureAt: 200 / 3,
          pictures: [100 / 3],
        }))
        await at(50)
        const { releases } = view()
        await at(100)

        // The keyframe and the picture after it fell due before the join. The opening takes its start past the second picture's timestamp in the pacer's
        // turn a millisecond on, and the last picture's release reaches every picture of the stretch, which the opening hands with that last picture,
        // each at its distance from the keyframe over the opening's speed and with the run-opening flag unset.
        const highest = tier.context.clock.timestamp('video', zero) + Math.round(100 / 3 * PICTURE_TICKS)

        expect({
          held,
          releases: releases.map(({ at: released, opensRun, time, timestamp }) => [time, released, opensRun, timestamp]),
        }).toEqual({
          held,
          releases: [0, 100 / 3, 200 / 3].map(time => [
            Math.round(time),
            67,
            false,
            openingStamp(highest, time),
          ]),
        })
      }
    })

    it('joins a viewer finding a keyframe whose release has not fallen due to the live releases, and sends it that keyframe at its release',
      async () => {
        const { at, stream, view } = rig()

        view()
        stream().write(tierStreamInitialization())

        // A second-long picture on its own time and one 100 ms late raise the target, and a keyframe on its own time is held 98 ms past its arrival.
        stream().write(fragment({
          pictures: [1000],
        }))
        await at(1100)
        stream().write(fragment({
          pictureAt: 1000,
          pictures: [1000],
        }))
        await at(2000)
        stream().write(fragment({
          keyframe: true,
          pictureAt: 2000,
          pictures: [1000],
        }))
        await at(2050)
        const { releases } = view()
        await at(2200)

        expect(releases.map(({ at: released, time }) => [time, released])).toEqual([
          [2000, 2099],
        ])
      })

    it('hands a frame consumer joining a tier whose buffer keeps seconds of pictures since its latest keyframe released those pictures across the live '
      + 'releases that follow, each at the opening\'s timestamp for it and in the turn whose release first reaches that timestamp', async () => {
      const { at, stream, view } = rig()
      const live = view()
      // A picture a thirtieth of a second long, written at its own time, the stream's first and the one at a second each a keyframe.
      const picture = async (index: number): Promise<void> => {
        await at(index * 100 / 3)
        stream().write(fragment({
          keyframe: (index === 0) || (index === 30),
          pictureAt: index * 100 / 3,
          pictures: [100 / 3],
        }))
      }

      stream().write(tierStreamInitialization())

      for (let index = 0; index < 90; index++) {
        await picture(index)
      }

      await at(2980)
      const { releases } = view()

      for (let index = 90; index < 93; index++) {
        await picture(index)
      }

      await at(3100)

      // The stretch from the keyframe is nearly two seconds: the release at 3000 ms reaches its earlier part alone and the one after it the rest, the
      // pictures released by then among them, past which the consumer is level and is handed the live releases.
      const opened = stretch(live.releases, highestBy(live.releases, 2981), 30, 92)

      expect(releases).toEqual([
        ...opened,
        ...live.releases.slice(92),
      ])
      expect([
        ...new Set(opened.map(({ at: released }) => Math.round(released))),
      ]).toEqual([3000, 3034])
    })

    it('joins a frame consumer of the sound to the live releases while one of the picture opens behind, and the sound meets the pictures at the live edge',
      async () => {
        const { at, stream, table, tier, view } = rig()

        table.hold(tier, scriptedHolder(), 'recording')
        stream().write(tierStreamInitialization())

        for (let index = 0; index < 10; index++) {
          await at(index * 100)
          stream().write(fragment({
            keyframe: index === 0,
            pictureAt: index * 100,
            pictures: [100],
            soundAt: index * 100,
            sounds: 5,
          }))
        }

        await at(950)
        const pictures = view()
        const sounds = view('audio')
        await at(1000)
        stream().write(fragment({
          pictureAt: 1000,
          pictures: [100],
          soundAt: 1000,
          sounds: 5,
        }))
        await at(1100)

        // The pictures open from the keyframe at the release of the picture written after the join, the stretch with it, and the sound takes only what
        // falls due from its join on, the sounds from 960 ms.
        expect(pictures.releases.map(({ at: released, time }) => [time, released])).toEqual(Array.from({ length: 11 }, (_picture, index) => [index * 100, 1000]))
        expect(sounds.releases.map(({ at: released, time }) => [time, released])).toEqual([
          [960, 960],
          [980, 980],
          [1000, 1000],
          [1020, 1020],
          [1040, 1040],
          [1060, 1060],
          [1080, 1080],
        ])
      })

    it('opens a viewer of a tier with a prebuffer from its latest keyframe released, not from the head the prebuffer holds', async () => {
      const { at, stream, table, tier, view } = rig()

      table.hold(tier, scriptedHolder(), 'recording')
      tier.buffer.span = 5000
      stream().write(tierStreamInitialization())

      for (let index = 0; index < 3; index++) {
        await at(index * 1000)
        stream().write(fragment({
          keyframe: true,
          pictureAt: index * 1000,
          pictures: [1000],
        }))
      }

      await at(2500)
      const { releases } = view()
      await at(3000)
      stream().write(fragment({
        pictureAt: 3000,
        pictures: [1000],
      }))
      await at(3100)

      // The picture written after the join moves the live edge, whose release hands the opening its keyframe and that picture.
      expect(Math.round(tier.buffer.head!.time / 1000)).toBe(0)
      expect(releases.map(({ at: released, time }) => [time, released])).toEqual([
        [2000, 3000],
        [3000, 3000],
      ])
    })

    it('hands each of two viewers opening in one turn every picture of its opening once, and each release after it once', async () => {
      const { at, stream, table, tier, view } = rig()

      table.hold(tier, scriptedHolder(), 'recording')
      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [100 / 3],
      }))
      stream().write(fragment({
        pictureAt: 100 / 3,
        pictures: [100 / 3],
      }))
      stream().write(fragment({
        pictureAt: 200 / 3,
        pictures: [100 / 3],
      }))
      await at(50)
      const views = [
        view(),
        view(),
      ]
      await at(100)

      // Each opening takes its start in the turn a millisecond after the joins, and the release of the last picture reaches the whole stretch.
      for (const { releases } of views) {
        expect(releases.map(({ at: released, time }) => [time, released])).toEqual([
          [0, 67],
          [33, 67],
          [67, 67],
        ])
      }
    })

    it('carries a session behind the live releases on from the new head keyframe once its release has fallen due as the head moves past its own', async () => {
      const { at, stream, table, tier } = rig()
      const placed = placements(table, tier)

      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [100 / 3],
      }))
      stream().write(fragment({
        pictureAt: 100 / 3,
        pictures: [100 / 3],
      }))
      await at(50)

      // A session with no room stays behind, and a keyframe on its own time moves the head past the session's keyframe and falls due as it arrives.
      const behind = session(table, tier, 0)

      await at(67)
      stream().write(fragment({
        keyframe: true,
        pictureAt: 200 / 3,
        pictures: [100 / 3],
      }))
      await at(70)

      expect(behind.stamps).toEqual([])

      // The opening took its start afresh past the new keyframe as it carried on to it: the picture written after it moves the live edge past the keyframe and itself.
      behind.consumer.free = 10
      await at(100)
      stream().write(fragment({
        pictureAt: 100,
        pictures: [100 / 3],
      }))
      await at(110)

      expect(behind.stamps).toEqual([200 / 3, 100].map(time => openingStamp(stampOf(placed, 67), time - 200 / 3) % 0x100000000))
    })

    it('keeps a session behind the live releases on its keyframe as the head moves past it to one not yet released, and given room before that '
      + 'keyframe\'s release hands it its own stretch through that keyframe on its own timestamps at the release', async () => {
      const { at, stream, table, tier } = rig()
      const placed = placements(table, tier)

      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [100 / 3],
      }))
      stream().write(fragment({
        pictureAt: 100 / 3,
        pictures: [100 / 3],
      }))
      await at(50)

      // A session with no room stays behind, and a keyframe timed ahead of its arrival moves the head past the session's keyframe before it falls due at
      // 67 ms. The pacer holds that keyframe back at its fragment's end, which keeps the session's keyframe and the picture at 33 ms apart before the
      // head, and the opening stays on its keyframe: its start stands a step past the picture at 33 ms, which the live edge has not passed, and the room
      // given at 60 ms finds nothing it has reached.
      const behind = session(table, tier, 0)

      await at(55)
      stream().write(fragment({
        keyframe: true,
        pictureAt: 200 / 3,
        pictures: [100 / 3],
      }))
      await at(60)
      behind.consumer.free = 10
      await at(66)

      expect(behind.stamps).toEqual([])

      // The new keyframe's release at 67 ms moves the live edge past the whole stretch, which the walk from the session's keyframe reads through that new
      // keyframe: the opening is handed the three pictures on its own timestamps and is level, and the picture written after it is sent among the live
      // releases. The pictures before the head go at the end of that picture's fragment, the first to end after the release.
      await at(100)
      stream().write(fragment({
        pictureAt: 100,
        pictures: [100 / 3],
      }))
      await at(110)

      expect(behind.stamps).toEqual([
        ...[0, 100 / 3, 200 / 3].map(time => openingStamp(stampOf(placed, 33), time) % 0x100000000),
        stampOf(placed, 100),
      ])
    })

    it('hands a session of both media handed its keyframe alone the rest of the stretch it opened on once given room, the head having moved to a keyframe '
      + 'not yet released, its sound joining the live releases, and sends its picture that keyframe among the live releases', async () => {
      const { at, stream, table, tier } = rig()
      const pictures = placements(table, tier)
      const sounds = placements(table, tier, 'audio')

      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [100 / 3],
        sounds: 2,
      }))
      stream().write(fragment({
        pictureAt: 100 / 3,
        pictures: [100 / 3],
        soundAt: 40,
        sounds: 1,
      }))
      await at(45)

      // The session's picture has room for its keyframe alone and its sound for nothing, which a live release sends all the same. A picture of the stretch
      // timed ahead of its arrival falls due at 67 ms with a sound at 80 ms, and its release reaches the whole stretch, of which the session's room takes
      // the keyframe alone before it stops the opening at the picture at 33 ms. A keyframe timed ahead of its arrival moves the head past the session's
      // keyframe at 70 ms and falls due at 100 ms with its sounds, and the pacer holds it back at its fragment's end, which keeps the session's stretch
      // apart before the head and the opening on its keyframe.
      const behind = sessionOfBoth(table, tier, { audio: 0, video: 1 })

      await at(50)
      stream().write(fragment({
        pictureAt: 200 / 3,
        pictures: [100 / 3],
        soundAt: 80,
        sounds: 1,
      }))
      await at(70)
      stream().write(fragment({
        keyframe: true,
        pictureAt: 100,
        pictures: [100 / 3],
        soundAt: 100,
        sounds: 2,
      }))
      await at(75)
      behind.video.consumer.free = 10
      behind.audio.consumer.free = 10

      // An opening its room holds back runs a turn a millisecond on while the buffer keeps its keyframe, and the turn after the room is given hands it the
      // pictures at 33 and 67 ms on its own timestamps from its start a step past the picture at 33 ms, which the live edge at 67 ms has passed: it is
      // level before the new keyframe, which is sent at its release among the live releases, and so is the picture written after it.
      await at(110)
      stream().write(fragment({
        pictureAt: 400 / 3,
        pictures: [100 / 3],
      }))
      await at(200)

      expect(behind.video.stamps).toEqual([
        ...[0, 100 / 3, 200 / 3].map(time => openingStamp(stampOf(pictures, 33), time) % 0x100000000),
        stampOf(pictures, 100),
        stampOf(pictures, 133),
      ])
      expect(behind.audio.stamps.map(stamp => sounds.get(stamp))).toEqual([80, 100, 120])
    })

    it('runs no turn of its own for a session that has its start before the release that reaches its stretch, and a turn a millisecond on from that '
      + 'release while its room holds it back and the buffer keeps its keyframe before a head not yet released', async () => {
      const { at, stream, table, tier, view } = rig()
      const zero = performance.now()

      view()
      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [100 / 3],
      }))
      stream().write(fragment({
        pictureAt: 100 / 3,
        pictures: [100 / 3],
      }))
      await at(50)

      // The session's opening takes its start in the turn a millisecond after its join, at 51 ms, and is handed nothing, since no picture is released after
      // that turn before the head moves past its keyframe. A picture of its stretch falls due at 67 ms, and a keyframe timed ahead of its arrival moves the
      // head past the session's keyframe at 56 ms and falls due at 100 ms. The pacer holds that keyframe back at its fragment's end, which keeps the
      // session's keyframe apart before the head, and the session waits for no keyframe's release: a session waits for one only where a run's end or a
      // ceiling leaves the buffer no keyframe released, which this stream does not bring. No turn runs before 67 ms, where the release reaches the
      // session's keyframe, handed with room for that frame alone, and the room then stops it at the picture at 33 ms. While the buffer keeps its keyframe
      // each turn runs a millisecond after the one before, through the new keyframe's release at 100 ms, since no write after it comes to let that
      // keyframe go.
      session(table, tier, 1)
      await at(55)
      stream().write(fragment({
        pictureAt: 200 / 3,
        pictures: [100 / 3],
      }))
      await at(56)
      stream().write(fragment({
        keyframe: true,
        pictureAt: 100,
        pictures: [100 / 3],
      }))
      await at(57)

      const turns: number[] = []

      while (performance.now() - zero < 100) {
        await vi.advanceTimersToNextTimerAsync()
        turns.push(Math.round(performance.now() - zero))
      }

      expect(turns).toEqual(Array.from({ length: 34 }, (_turn, index) => 67 + index))
    })

    it('sends a session nothing after it leaves between two turns of its opening, nor after a failure, and at a mark until the restart\'s first keyframe opens it',
      async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined)

        for (const cut of ['a leave', 'a failure', 'a mark'] as const) {
          const { at, stream, table, tier } = rig()
          const placed = placements(table, tier)

          stream().write(tierStreamInitialization())

          for (let index = 0; index < 3; index++) {
            stream().write(fragment({
              keyframe: index === 0,
              pictureAt: index * 100 / 3,
              pictures: [100 / 3],
            }))
          }

          await at(90)

          // The session's room takes one picture until the row gives it more, and a picture timed ahead of its arrival moves the live edge at 100 ms.
          const behind = session(table, tier, 1)
          const opened = openingStamp(stampOf(placed, 67), 0) % 0x100000000

          await at(95)
          stream().write(fragment({
            pictureAt: 100,
            pictures: [100 / 3],
          }))
          await at(101)

          expect(behind.stamps).toEqual([opened])

          if (cut === 'a leave') {
            behind.hold.release()
          } else if (cut === 'a failure') {
            stream().fail('a synthetic failure')
          } else {
            stream().discontinuity()
            stream().write(fragment({
              pictureAt: 1000,
              pictures: [100 / 3],
            }))
          }

          behind.consumer.free = 10
          await at(110)

          // What the session was sent while it waits through a restart.
          let waiting: number[] | undefined
          let reopened: number[] = []

          if (cut === 'a mark') {
            // The restart opens with pictures that are no keyframe, through which the session is sent nothing, and its first keyframe opens the session
            // at its release, its timestamps starting afresh, which the picture written after it moves the live edge to.
            await at(150)
            stream().write(fragment({
              pictureAt: 1000 + 100 / 3,
              pictures: [100 / 3],
            }))
            await at(200)
            waiting = [...behind.stamps]
            stream().write(fragment({
              keyframe: true,
              pictureAt: 1000 + 200 / 3,
              pictures: [100 / 3],
            }))
            await at(250)
            stream().write(fragment({
              pictureAt: 1100,
              pictures: [100 / 3],
            }))
            await at(400)
            reopened = [0, 100 / 3].map(distance => openingStamp(stampOf(placed, 1067), distance) % 0x100000000)
          }

          expect({
            cut,
            waiting,
            sent: behind.stamps,
            failed: behind.holder.tierFailed.mock.calls.length,
          }).toEqual({
            cut,
            waiting: (cut === 'a mark')
              ? [opened]
              : undefined,
            sent: [opened, ...reopened],
            failed: (cut === 'a failure')
              ? 1
              : 0,
          })
          // The pacer leaves no timer, and the demand's silence clock stands while it serves the viewer it keeps, a failure stopping it.
          expect(vi.getTimerCount()).toBe((cut === 'a failure')
            ? 0
            : 1)
        }
      })

    it('keeps a session of both media handed part of its stretch behind, sending its picture nothing more once a ceiling leaves the buffer no keyframe, '
      + 'however many turns pass, while its sound joins the live releases, and opens its picture from the next keyframe at its release', async () => {
      const { at, stream, table, tier } = rig()
      const pictures = placements(table, tier)
      const sounds = placements(table, tier, 'audio')
      // A fragment of one picture that is no keyframe, half a second long, and its sound, written at its own time.
      const picture = async (time: number): Promise<void> => {
        await at(time)
        stream().write(fragment({
          pictureAt: time,
          pictures: [500],
          soundAt: time,
          sounds: 1,
        }))
      }

      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [500],
        sounds: 1,
      }))
      await picture(500)
      await picture(1000)
      await at(1050)

      // The session's picture is handed the keyframe alone of the three pictures released, at the release of the first picture written after its join,
      // and its sound joins the live releases. The picture of 10.5 seconds carries the buffer past its reach ceiling, which drops every sample, the
      // session's keyframe among them.
      const behind = sessionOfBoth(table, tier, { audio: 0, video: 1 })
      const opened = openingStamp(stampOf(pictures, 1000), 0) % 0x100000000

      for (let time = 1500; time <= 10500; time += 500) {
        await picture(time)
      }

      expect(tier.buffer.samples).toEqual([])

      behind.video.consumer.free = 10
      behind.audio.consumer.free = 10

      // More than a second passes after the drop, the turns of its pictures reading the session's opening.
      for (let time = 11000; time <= 12000; time += 500) {
        await picture(time)
      }

      await at(12100)

      // Each sound the session was sent from its join on, by its time in milliseconds.
      const sent = (until: number): number[] => Array.from({ length: (until - 1500) / 500 + 1 }, (_sound, index) => 1500 + index * 500)

      expect([
        behind.video.stamps,
        behind.audio.stamps.map(stamp => sounds.get(stamp)),
      ]).toEqual([
        [opened],
        sent(12000),
      ])

      // The next keyframe opens the picture at its release, its timestamps starting afresh, and the picture written after it moves the live edge past the
      // keyframe and itself.
      await at(12500)
      stream().write(fragment({
        keyframe: true,
        pictureAt: 12500,
        pictures: [500],
        soundAt: 12500,
        sounds: 1,
      }))
      await picture(13000)
      await at(13100)

      expect([
        behind.video.stamps,
        behind.audio.stamps.map(stamp => sounds.get(stamp)),
      ]).toEqual([
        [
          opened,
          ...[0, 500].map(distance => openingStamp(stampOf(pictures, 12500), distance) % 0x100000000),
        ],
        sent(13000),
      ])
    })

    it('takes off a packet consumer and a frame consumer that each throw in an opening, ending each holder alone, logging each once, handing the '
      + 'consumers beside them their openings and throwing nothing from the turn', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { at, stream, table, tier, view } = rig()
      const placed = placements(table, tier)
      const packets = scriptedHolder()
      const frames = scriptedHolder()

      stream().write(tierStreamInitialization())

      for (let index = 0; index < 3; index++) {
        stream().write(fragment({
          keyframe: index === 0,
          pictureAt: index * 100 / 3,
          pictures: [100 / 3],
        }))
      }

      await at(100)

      // Each consumer joins behind the live releases, a throwing one of each kind before one that takes what it is handed.
      table.join(tier, packets, buildEmitterConnection(), ['video'], () => ({
        capacity: Number.POSITIVE_INFINITY,
        free: Number.POSITIVE_INFINITY,
        send: () => {
          throw new Error('The session\'s socket failed.')
        },
      }))
      table.joinFrames(tier, 'video', frames, {
        take: () => {
          throw new Error('The engine\'s session failed.')
        },
      })

      const beside = session(table, tier, 10)
      const { releases } = view()

      // A picture written after the joins moves the live edge to every opening's stretch.
      await at(150)
      stream().write(fragment({
        pictureAt: 150,
        pictures: [100 / 3],
      }))

      await expect(at(200)).resolves.toBeUndefined()

      expect([packets.tierFailed.mock.calls.length, frames.tierFailed.mock.calls.length]).toEqual([1, 1])
      expect(error.mock.calls.map(([line]) => String(line).split(' of the ')[0])).toEqual(['A packet consumer', 'A frame consumer'])
      expect(beside.stamps).toEqual([0, 100 / 3, 200 / 3, 150].map(time => openingStamp(stampOf(placed, 67), time) % 0x100000000))
      expect(releases.map(({ time }) => time)).toEqual([0, 33, 67, 150])
    })

    it('opens nothing for a session joining a failed demand its viewers still hold, sending it nothing', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { at, stream, table, tier, view } = rig()
      const { holder } = view()

      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [100 / 3],
      }))
      stream().write(fragment({
        pictureAt: 100 / 3,
        pictures: [100 / 3],
      }))
      await at(50)
      stream().fail('a synthetic failure')

      expect(holder.tierFailed).toHaveBeenCalledOnce()

      const late = session(table, tier, 10)
      const frames = view()
      await at(200)

      expect(await late.hold.answer()).toBe('refused')
      expect(late.stamps).toEqual([])
      expect(frames.releases).toEqual([])
    })

    it('stamps a view\'s opening past the highest timestamp its tier has placed, at home and from away, each picture at its distance from the keyframe '
      + 'over the opening\'s speed and handed once the live edge reaches it, the first live picture after it standing above them all', async () => {
      const { at, stream, table, tier, view } = rig()
      const zero = performance.now()
      const live = view()
      const sent: { readonly at: number, readonly stamp: number }[] = []
      // A picture a tenth of a second long written at its own time, the first a keyframe and the third presented 50 ms after its decode time.
      const picture = async (index: number): Promise<void> => {
        await at(index * 100)
        stream().write(tierStreamFragment({
          picture: [
            {
              ...tierPicture({ inBand: true, keyframe: index === 0 }),
              compositionOffset: (index === 2)
                ? 50 * PICTURE_TICKS
                : 0,
              duration: 100 * PICTURE_TICKS,
            },
          ],
          pictureTime: BigInt(index * 100 * PICTURE_TICKS),
        }))
      }

      stream().write(tierStreamInitialization())

      for (let index = 0; index < 4; index++) {
        await picture(index)
      }

      await at(350)
      table.join(tier, scriptedHolder(), buildEmitterConnection(), ['video'], () => ({
        capacity: Number.POSITIVE_INFINITY,
        free: Number.POSITIVE_INFINITY,
        send: (packet) => {
          sent.push({
            at: performance.now() - zero,
            stamp: packet.readUInt32BE(4),
          })

          return true
        },
      }))

      const { releases } = view()

      await picture(4)
      await picture(5)
      await at(600)

      // Each opening takes its start in its turn a millisecond after the joins, past the picture released at 300 ms, and the release at 400 ms reaches its
      // whole stretch, that picture with it, which is why each consumer is handed the stretch in that turn and then the live releases.
      const highest = highestBy(live.releases, 351)
      const opened = [0, 100, 250, 300, 400].map((time): Release => {
        const timestamp = openingStamp(highest, time)

        return {
          at: reachedAt(live.releases, timestamp)!,
          opensRun: false,
          time,
          timestamp,
        }
      })
      const following = live.releases[5]

      expect(releases).toEqual([...opened, following])
      expect(sent).toEqual([...opened, following].map(({ at: released, timestamp }) => ({ at: released, stamp: timestamp % 0x100000000 })))
      expect(releases.slice(0, opened.length).every(({ at: released, timestamp }) => timestamp <= highestBy(live.releases, released))).toBe(true)
      expect(following.timestamp).toBeGreaterThan(Math.max(...opened.map(({ timestamp }) => timestamp)))
    })

    it('joins the sound of a session of both media and a frame consumer of the sound to the live releases at once while the session\'s picture opens, '
      + 'sending each its sound from its join on and none of the sound the buffer kept', async () => {
      const { at, stream, table, tier, view } = rig()
      const pictures = placements(table, tier)
      const sounds = placements(table, tier, 'audio')

      table.hold(tier, scriptedHolder(), 'recording')
      stream().write(tierStreamInitialization())

      for (let index = 0; index < 10; index++) {
        await at(index * 100)
        stream().write(fragment({
          keyframe: index === 0,
          pictureAt: index * 100,
          pictures: [100],
          soundAt: index * 100,
          sounds: 5,
        }))
      }

      await at(950)
      const both = sessionOfBoth(table, tier, { audio: 100, video: 100 })
      const frames = view('audio')
      await at(1000)
      stream().write(fragment({
        pictureAt: 1000,
        pictures: [100],
        soundAt: 1000,
        sounds: 5,
      }))
      await at(1100)

      // The sound falls due 20 ms apart, which means each consumer of it is sent the sound from 960 ms, the first to fall due after the joins. The session's
      // picture opens from the keyframe at the release of the picture written after the joins.
      const fromJoin = [960, 980, 1000, 1020, 1040, 1060, 1080]

      expect(both.audio.stamps.map(stamp => sounds.get(stamp))).toEqual(fromJoin)
      expect(frames.releases.map(({ time }) => time)).toEqual(fromJoin)
      expect(both.video.stamps).toEqual(Array.from({ length: 11 }, (_picture, index) => openingStamp(stampOf(pictures, 900), index * 100) % 0x100000000))
    })

    it('carries an opening on from a keyframe that arrives inside it on a tier with no prebuffer, at that keyframe\'s release, its timestamps starting '
      + 'afresh past the highest timestamp placed then and no picture of the older stretch sent after it', async () => {
      const { at, stream, view } = rig()
      const live = view()
      // A picture a thirtieth of a second long, written at its own time, the first and the one at two seconds keyframes.
      const picture = async (index: number): Promise<void> => {
        await at(index * 100 / 3)
        stream().write(fragment({
          keyframe: (index % 60) === 0,
          pictureAt: index * 100 / 3,
          pictures: [100 / 3],
        }))
      }

      stream().write(tierStreamInitialization())

      for (let index = 0; index < 59; index++) {
        await picture(index)
      }

      await at(1950)
      const { releases } = view()

      for (let index = 59; index < 63; index++) {
        await picture(index)
      }

      await at(2100)

      // The release at 1967 ms reaches the earlier part of the opening's stretch alone. The keyframe at two seconds moves the buffer's head past the
      // opening's keyframe as it arrives: the opening carries on from it at its release, its start taken past that keyframe's own timestamp, and the
      // picture after it moves the live edge past the keyframe and itself.
      const older = stretch(live.releases, highestBy(live.releases, 1951), 0, 60).filter(({ at: released }) => released < 2000)
      const carried = highestBy(live.releases, live.releases.find(({ time }) => time === 2000)!.at)
      const newer = [0, 100 / 3].map((distance): Release => {
        const timestamp = openingStamp(carried, distance)

        return {
          at: reachedAt(live.releases, timestamp)!,
          opensRun: false,
          time: Math.round(2000 + distance),
          timestamp,
        }
      })

      expect(older.length).toBeGreaterThan(0)
      expect(releases).toEqual([
        ...older,
        ...newer,
        live.releases[62],
      ])
    })

    it('opens a view again from the restart\'s keyframe at its release after a mark inside its opening, sending nothing of the old run after the mark, its '
      + 'timestamps starting afresh past the highest timestamp placed then and each above every one it was sent before', async () => {
      const { at, stream, view } = rig()
      const live = view()
      // A picture a thirtieth of a second long, written at its own time, the first a keyframe.
      const picture = async (index: number): Promise<void> => {
        await at(index * 100 / 3)
        stream().write(fragment({
          keyframe: index === 0,
          pictureAt: index * 100 / 3,
          pictures: [100 / 3],
        }))
      }

      stream().write(tierStreamInitialization())

      for (let index = 0; index < 59; index++) {
        await picture(index)
      }

      await at(1950)
      const { releases } = view()

      // A picture whose release at 1967 ms reaches the earlier part of the opening's stretch alone, a mark after it, and a restart whose times fall back to
      // half a second, its keyframe and a picture after it.
      await picture(59)
      await at(1980)
      stream().discontinuity()
      await at(1990)
      stream().write(fragment({
        keyframe: true,
        pictureAt: 500,
        pictures: [100 / 3],
      }))
      await at(2030)
      stream().write(fragment({
        pictureAt: 500 + 100 / 3,
        pictures: [100 / 3],
      }))
      await at(2200)

      const older = stretch(live.releases, highestBy(live.releases, 1951), 0, 60).filter(({ at: released }) => released < 1980)
      const restart = live.releases.findLast(({ time }) => time === 500)!
      const carried = highestBy(live.releases, restart.at)

      expect(older.length).toBeGreaterThan(0)
      expect(releases.map(({ at: released, time, timestamp }) => [time, timestamp, released >= 1980])).toEqual([
        ...older.map(({ time, timestamp }) => [time, timestamp, false]),
        [
          500,
          openingStamp(carried, 0),
          true,
        ],
        [
          533,
          openingStamp(carried, 100 / 3),
          true,
        ],
      ])
      expect(releases.every(({ timestamp }, index) => (index === 0) || (timestamp > releases[index - 1].timestamp))).toBe(true)
    })

    it('runs one turn a millisecond after an opening is made and no other for a frame consumer\'s, its turns after it at the samples\' due moments alone, '
      + 'and a turn a millisecond on after each of a session\'s that its room holds back', async () => {
      const opens = vi.spyOn(DemandHalf.prototype, 'open')

      for (const kind of ['frames', 'packets'] as const) {
        const { at, stream, table, tier, view } = rig()
        const zero = performance.now()

        opens.mockClear()
        table.hold(tier, scriptedHolder(), 'recording')
        stream().write(tierStreamInitialization())
        stream().write(fragment({
          keyframe: true,
          pictures: [100],
        }))
        await at(100)
        stream().write(fragment({
          pictureAt: 100,
          pictures: [100],
        }))
        await at(150)

        // A frame consumer, or a session with room for one picture until the row gives it more at 205 ms, and pictures written at their own time, falling
        // due at 200 and 300 ms.
        const behind = (kind === 'packets')
          ? session(table, tier, 1)
          : view()
        const { video } = tier.demand!.halves

        await at(200)
        stream().write(fragment({
          pictureAt: 200,
          pictures: [100],
        }))
        await at(205)

        if ('consumer' in behind) {
          behind.consumer.free = 10
        }

        await at(300)
        stream().write(fragment({
          pictureAt: 300,
          pictures: [100],
        }))
        await at(400)

        // The moment of each turn that handed the picture's openings, read from the half's calls.
        const turns = opens.mock.contexts.flatMap((half, index) => (half === video)
          ? [
              Math.round(opens.mock.calls[index][0] - zero),
            ]
          : [])

        expect({ kind, turns }).toEqual({
          kind,
          turns: (kind === 'packets')
            ? [
                151,
                200,
                201,
                202,
                203,
                204,
                205,
                206,
                300,
              ]
            : [151, 200, 300],
        })
      }
    })

    it('opens a viewer joining a fresh demand between its first keyframe\'s due moment and the turn that releases it on finite timestamps, the first one '
      + 'millisecond past that keyframe\'s own', async () => {
      const { at, stream, view } = rig()
      const first = view()

      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [100 / 3],
      }))

      // The keyframe has fallen due and the pacer's turn has not yet released it. The demand's run has placed no picture.
      const second = view()

      await at(100 / 3)
      stream().write(fragment({
        pictureAt: 100 / 3,
        pictures: [100 / 3],
      }))
      await at(100)

      expect(second.releases.every(({ timestamp }) => Number.isFinite(timestamp))).toBe(true)
      expect(second.releases.map(({ time, timestamp }) => [time, timestamp])).toEqual([
        [
          0,
          openingStamp(first.releases[0].timestamp, 0),
        ],
        [
          33,
          openingStamp(first.releases[0].timestamp, 100 / 3),
        ],
      ])
    })

    it('hands an opening its keyframe in the turn that releases the first picture written after its join, one millisecond past the highest timestamp '
      + 'placed before that picture, and nothing while no picture follows its join', async () => {
      for (const written of [true, false]) {
        const { at, stream, view } = rig()
        const live = view()

        stream().write(tierStreamInitialization())
        stream().write(fragment({
          keyframe: true,
          pictures: [100 / 3],
        }))
        stream().write(fragment({
          pictureAt: 100 / 3,
          pictures: [100 / 3],
        }))
        await at(50)
        const { releases } = view()
        await at(60)

        if (written) {
          stream().write(fragment({
            pictureAt: 200 / 3,
            pictures: [100 / 3],
          }))
        }

        await at(200)

        expect({
          written,
          first: releases.slice(0, 1).map(({ at: released, time, timestamp }) => [time, released, timestamp]),
        }).toEqual({
          written,
          first: written
            ? [
                [
                  0,
                  live.releases[2].at,
                  openingStamp(highestBy(live.releases, 50), 0),
                ],
              ]
            : [],
        })
      }
    })

    it('opens a viewer joining a tier with no prebuffer while the pacer holds its newest keyframe back at once from the keyframe before it, its first '
      + 'picture that keyframe at the next live release', async () => {
      const { at, stream, tier, view } = rig()
      // Pictures of 100 ms, a keyframe each second, the first second and a half written as a pile a millisecond apart and the rest 100 ms apart.
      const moment = (index: number): number => (index < 15)
        ? index
        : 114 + (index - 15) * 100
      const write = async (from: number, to: number): Promise<void> => {
        for (let index = from; index < to; index++) {
          await at(moment(index))
          stream().write(fragment({
            keyframe: index % 10 === 0,
            pictureAt: index * 100,
            pictures: [100],
          }))
        }
      }

      view()
      stream().write(tierStreamInitialization())
      await write(0, 44)
      await at(2950)

      const head = tier.buffer.head!.time / 1000
      const { releases } = view()

      await write(44, 50)
      await at(4000)

      // The pile leaves the stream about a second behind its arrivals: the keyframe at 3 seconds is released at 2611 ms, and the keyframe at 4 seconds
      // arrives at 2614 ms, moves the head past it and falls due at 3609 ms. The join at 2950 ms finds that newest keyframe held back and the one before it
      // kept apart before the head, and opens from it, its start a step past the picture at 3.3 seconds. The release of the picture at 3.4 seconds at
      // 3010 ms reaches the stretch up to it, which the opening is handed whole, level, and the picture at 3.5 seconds comes at its release.
      expect([
        head,
        releases.slice(0, 6).map(({ at: released, time }) => [time, released]),
      ]).toEqual([
        4000,
        [
          [3000, 3010],
          [3100, 3010],
          [3200, 3010],
          [3300, 3010],
          [3400, 3010],
          [3500, 3110],
        ],
      ])
    })

    it('opens a viewer joining after every picture before the newest keyframe has fallen due, that keyframe\'s fragment ended and its release not yet due, '
      + 'from the keyframe before it', async () => {
      const { at, stream, view } = rig()
      const live = view()

      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [100],
      }))
      await at(100)
      stream().write(fragment({
        pictureAt: 100,
        pictures: [100],
      }))
      await at(150)
      stream().write(fragment({
        keyframe: true,
        pictureAt: 200,
        pictures: [100],
      }))
      await at(170)

      const { releases } = view()

      await at(300)
      stream().write(fragment({
        pictureAt: 300,
        pictures: [100],
      }))
      await at(400)

      // The keyframe at 200 ms, timed ahead of its arrival at 150 ms, falls due at 200 ms. The buffer asks the pacer at that keyframe's fragment's end,
      // once the pacer has scheduled it, and keeps the keyframe at 0 ms apart before the head with the picture at 100 ms, released at 100 ms. The join at
      // 170 ms opens from that keyframe, its start a step past the picture at 100 ms, and the new keyframe's release reaches the whole stretch, which the
      // opening is handed on its own timestamps; the picture at 300 ms comes at its release.
      const highest = highestBy(live.releases, 170)

      expect(releases.map(({ at: released, time, timestamp }) => [time, released, timestamp])).toEqual([
        [
          0,
          200,
          openingStamp(highest, 0),
        ],
        [
          100,
          200,
          openingStamp(highest, 100),
        ],
        [
          200,
          200,
          openingStamp(highest, 200),
        ],
        [300, 300, live.releases.at(-1)!.timestamp],
      ])
    })

    it('opens a second viewer joining before the second keyframe\'s release from the first, at a start that brings two keyframes at once', async () => {
      const { at, stream, view } = rig()
      const first = view()

      // The stream's first write brings two fragments, each of a keyframe and a picture, which the pacer releases at their decode times from that write.
      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [100, 100],
      }))
      stream().write(fragment({
        keyframe: true,
        pictureAt: 200,
        pictures: [100, 100],
      }))
      await at(50)

      const second = view()

      await at(500)

      // The second keyframe moves the head past the first as it arrives, and the pacer holds it back, which keeps the first keyframe and the picture at
      // 100 ms apart before the head. The join at 50 ms opens from the first keyframe, its start a step past that keyframe's own timestamp, and the release
      // of the picture at 100 ms reaches both, handed on the opening's timestamps; the second keyframe and the picture after it come at their releases.
      const highest = highestBy(first.releases, 50)

      expect(second.releases.map(({ at: released, time, timestamp }) => [time, released, timestamp])).toEqual([
        [
          0,
          100,
          openingStamp(highest, 0),
        ],
        [
          100,
          100,
          openingStamp(highest, 100),
        ],
        [200, 200, first.releases[2].timestamp],
        [300, 300, first.releases[3].timestamp],
      ])
    })
  })

  describe('a viewer\'s keyframe request', () => {
    it('opens nothing, adds nothing and throws nothing at a hold\'s keyframe entry after the hold\'s release, after its demand\'s failure, or for a '
      + 'consumer taken off after a throw whose hold is not yet released', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      vi.spyOn(console, 'error').mockImplementation(() => undefined)

      for (const cut of ['a release', 'a failure', 'a throw'] as const) {
        const { at, stream, table, tier } = rig()
        const take = vi.fn((): void => {
          if (cut === 'a throw') {
            throw new Error('The viewer\'s stream failed.')
          }
        })

        table.hold(tier, scriptedHolder(), 'recording')

        const hold = table.joinFrames(tier, 'video', scriptedHolder(), { take })

        stream().write(tierStreamInitialization())
        stream().write(fragment({
          keyframe: true,
          pictures: [100 / 3],
        }))
        await at(50)

        if (cut === 'a release') {
          hold.release()
        } else if (cut === 'a failure') {
          stream().fail('a synthetic failure')
        }

        // The consumer took the keyframe live, or threw at it and was taken off, before the entry is called, and a picture written after it would move the
        // live edge past an opening the entry made.
        const consumers = tier.demand?.statistics().consumers
        const taken = take.mock.calls.length

        expect(() => hold.answerKeyframeRequest()).not.toThrow()

        stream().write(fragment({
          pictureAt: 100,
          pictures: [100 / 3],
        }))
        await at(200)

        expect({ cut, consumers: tier.demand?.statistics().consumers, taken: take.mock.calls.length - taken }).toEqual({ cut, consumers, taken: 0 })
      }
    })

    it('calls no requestKeyframe a delegate still carries at a picture join into a running tier whose buffer keeps no keyframe, at an opening whose '
      + 'keyframe the buffer lets go with none kept, or at a viewer\'s request with no keyframe released, each picture starting at the stream\'s next keyframe',
    async () => {
      for (const cut of ['a join', 'an opening', 'a request'] as const) {
        // A delegate that still carries a requestKeyframe method, held as a plain object, since the delegate's interface names none.
        const requestKeyframe = vi.fn<(sensorUUID: string, tierId: number) => void>()
        const delegate = {
          ...scriptedTierDelegate(),
          requestKeyframe,
        }
        const { at, stream, table, tier, view } = rig(delegate)
        let handed: number[]
        let expected: number[]

        if (cut === 'an opening') {
          // A session with room for one picture opens from a keyframe, which a picture timed ahead of its arrival moves the live edge to, and a mark
          // whose restart opens with pictures that are no keyframe leaves the buffer none. The opening waits until the restart's keyframe opens it.
          const placed = placements(table, tier)

          stream().write(tierStreamInitialization())

          for (let index = 0; index < 3; index++) {
            stream().write(fragment({
              keyframe: index === 0,
              pictureAt: index * 100 / 3,
              pictures: [100 / 3],
            }))
          }

          await at(90)
          const behind = session(table, tier, 1)
          await at(95)
          stream().write(fragment({
            pictureAt: 100,
            pictures: [100 / 3],
          }))
          await at(101)
          stream().discontinuity()
          stream().write(fragment({
            pictureAt: 1000,
            pictures: [100 / 3],
          }))
          behind.consumer.free = 10
          await at(150)
          stream().write(fragment({
            pictureAt: 1000 + 100 / 3,
            pictures: [100 / 3],
          }))
          await at(200)
          stream().write(fragment({
            keyframe: true,
            pictureAt: 1000 + 200 / 3,
            pictures: [100 / 3],
          }))
          await at(250)
          stream().write(fragment({
            pictureAt: 1100,
            pictures: [100 / 3],
          }))
          await at(400)
          handed = behind.stamps
          expected = [
            openingStamp(stampOf(placed, 67), 0) % 0x100000000,
            ...[0, 100 / 3].map(distance => openingStamp(stampOf(placed, 1067), distance) % 0x100000000),
          ]
        } else {
          // The library holds the tier, whose stream has started and written a picture that is no keyframe, let go as it falls due before the viewer
          // joins, and the viewer, joined to the live releases, makes its request before the stream's next keyframe.
          table.hold(tier, scriptedHolder(), 'recording')
          await settle()
          stream().write(tierStreamInitialization())
          stream().write(fragment({
            pictures: [100 / 3],
          }))
          await at(10)
          const { hold, releases } = view()

          if (cut === 'a request') {
            hold.answerKeyframeRequest()
          }

          await at(100 / 3)
          stream().write(fragment({
            keyframe: true,
            pictureAt: 100 / 3,
            pictures: [100 / 3],
          }))
          await at(200 / 3)
          stream().write(fragment({
            pictureAt: 200 / 3,
            pictures: [100 / 3],
          }))
          await at(200)
          handed = releases.map(({ time }) => time)
          expected = [33, 67]
        }

        expect({ cut, asked: requestKeyframe.mock.calls.length, handed }).toEqual({ cut, asked: 0, handed: expected })
      }
    })

    it('answers what each request came to: answered, answered from this keyframe already, in an opening, no keyframe kept, and stopped for a released '
      + 'hold, a hold with no picture join, a consumer taken off and a stopped pacer', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      vi.spyOn(console, 'error').mockImplementation(() => undefined)

      // A viewer of the live releases, joined while the buffer keeps nothing, a hold alone, a consumer of the picture that throws at the first picture it
      // takes, which takes it off with its hold left unreleased, and a viewer whose hold is released.
      const { at, stream, table, tier, view } = rig()
      const live = view()
      const alone = table.hold(tier, scriptedHolder(), 'recording')
      const thrown = table.joinFrames(tier, 'video', scriptedHolder(), {
        take: () => {
          throw new Error('The viewer\'s stream failed.')
        },
      })
      const released = view()

      released.hold.release()

      const unkept = live.hold.answerKeyframeRequest()

      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [100 / 3],
      }))
      await at(50)

      // A viewer that joins once the keyframe is released opens on it, and its opening waits on a live picture nobody writes: the buffer keeps a
      // released keyframe neither it nor the consumer taken off was answered from.
      const behind = view()

      await at(60)

      const answers = {
        alone: alone.answerKeyframeRequest(),
        behind: behind.hold.answerKeyframeRequest(),
        live: [
          live.hold.answerKeyframeRequest(),
          live.hold.answerKeyframeRequest(),
        ],
        released: released.hold.answerKeyframeRequest(),
        thrown: thrown.answerKeyframeRequest(),
        unkept,
      }

      stream().fail('a synthetic failure')

      expect({
        ...answers,
        failed: behind.hold.answerKeyframeRequest(),
      }).toEqual({
        alone: 'stopped',
        behind: 'in an opening',
        failed: 'stopped',
        live: [
          'answered',
          'answered from this keyframe already',
        ],
        released: 'stopped',
        thrown: 'stopped',
        unkept: 'no keyframe kept',
      })
    })

    it('answers a request made while the pacer holds the newest keyframe back from the keyframe before it, sending the stretch from that keyframe again '
      + 'on fresh timestamps', async () => {
      const { at, stream, view } = rig()
      const live = view()

      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [100],
      }))
      await at(100)
      stream().write(fragment({
        pictureAt: 100,
        pictures: [100],
      }))
      await at(150)
      stream().write(fragment({
        keyframe: true,
        pictureAt: 200,
        pictures: [100],
      }))
      await at(170)

      // The keyframe at 200 ms falls due at 200 ms and the buffer keeps the keyframe at 0 ms apart before the head, which the request at 170 ms opens the
      // viewer again from: the release of the new keyframe reaches the stretch, handed again on timestamps from a step past the picture at 100 ms, and the
      // picture at 300 ms comes at its release.
      const answer = live.hold.answerKeyframeRequest()

      await at(300)
      stream().write(fragment({
        pictureAt: 300,
        pictures: [100],
      }))
      await at(400)

      const highest = highestBy(live.releases, 170)

      expect([
        answer,
        live.releases.map(({ at: released, time }) => [time, released]),
        live.releases.slice(2, 5).map(({ timestamp }) => timestamp),
      ]).toEqual([
        'answered',
        [
          [0, 0],
          [100, 100],
          [0, 200],
          [100, 200],
          [200, 200],
          [300, 300],
        ],
        [0, 100, 200].map(time => openingStamp(highest, time)),
      ])
    })
  })

  describe('what a start registers and its signal', () => {
    // The sentence a start's settled value other than undefined is logged under, and the one a failed cleanup is logged under.
    const VALUE_LINE = `MultiTierStreamingDelegate answered tierDemandStarted for the video tier 1 of the video sensor "${TIERS.sensorUUID}" with a value, which `
      + 'HAP-NodeJS does not read, and nothing is released for it.'
    const END_FAILURE = 'MultiTierStreamingDelegate failed to end a tier demand: '

    // The lines a log took under a sentence.
    const linesUnder = (log: MockInstance, sentence: string): number => log.mock.calls.filter(([line]) => String(line).startsWith(sentence)).length

    // A start that answers a value, which the delegate's type refuses and a plugin written in JavaScript can still do.
    const answering = (value: unknown): MultiTierStreamingDelegate['tierDemandStarted'] => (async () => value) as MultiTierStreamingDelegate['tierDemandStarted']

    it('releases what a start registered once in the end its last hold\'s release makes, inside that release, the demand ended in the cleanup while its tier '
      + 'still holds it and its buffer keeps its sample, and nothing more at a later release or reset', async () => {
      const { delegate, stream, table, tier, view } = rig()
      const inside: unknown[] = []

      delegate.tierDemandStarted.mockImplementationOnce(async (written) => {
        written.defer(() => {
          inside.push([(written as TierDemand).state, tier.demand === written, tier.buffer.samples.length])
        })
      })

      const { hold } = view()

      await settle()
      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [100 / 3],
      }))

      expect(tier.buffer.samples).toHaveLength(1)

      hold.release()

      expect(inside).toEqual([
        [
          'ended',
          true,
          1,
        ],
      ])

      await settle()
      hold.release()
      table.withdraw(WITHDRAWAL)
      await settle()

      expect([inside.length, tier.demand, tier.buffer.samples.length]).toEqual([1, undefined, 0])
    })

    it('releases what a pending start registered once its holds have all left and it settles, and nothing for an ending demand a join takes back until '
      + 'that join\'s release', async () => {
      const { delegate, stream, view } = rig()
      const read = (): [string, number] => [
        (stream() as TierDemand).state,
        disposedOf(delegate, stream()),
      ]

      // Every hold leaves while the start is pending, and the start then settles.
      const ending = pendingStart(delegate)

      view().hold.release()
      await settle()

      expect(read()).toEqual(['ending', 0])

      ending.resolve()
      await settle()

      expect(read()).toEqual(['ended', 1])

      // An ending demand a join takes back, which starts and then ends at that join's release.
      const pending = pendingStart(delegate)

      view().hold.release()

      const joining = view()

      pending.resolve()
      await settle()

      expect(read()).toEqual(['started', 0])

      joining.hold.release()
      await settle()

      expect(read()).toEqual(['ended', 1])
    })

    it.each([
      { refusal: 'rejects' },
      { refusal: 'throws' },
    ])('releases what a start registered before it $refusal once, in its refusal, the demand ended in the cleanup while its tier still holds it, and refuses '
      + 'its hold', async ({ refusal }) => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { delegate, stream, tier, view } = rig()
      const inside: unknown[] = []
      const failing = deferred()

      // A start that throws does so in its own call, before any wait, and one that rejects does so once the row rejects its wait.
      delegate.tierDemandStarted.mockImplementationOnce((written) => {
        written.defer(() => {
          inside.push([(written as TierDemand).state, tier.demand === written])
        })

        if (refusal === 'throws') {
          throw new Error('The encoder would not start.')
        }

        return failing.promise
      })

      const { hold } = view()

      if (refusal === 'rejects') {
        failing.reject(new Error('The encoder would not start.'))
      }

      await settle()

      expect([
        inside,
        hold.started,
        (stream() as TierDemand).state,
        tier.demand,
      ]).toEqual([
        [
          [
            'ended',
            true,
          ],
        ],
        false,
        'ended',
        undefined,
      ])
    })

    it.each([
      { cut: 'its bound' },
      { cut: 'a reset' },
    ])('aborts a start still pending at $cut and then releases what it registered, in that one withdrawal, the abort before the release', async ({ cut }) => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { at, delegate, stream, table, view } = rig()

      fakeTimeoutSignals()
      pendingStart(delegate)
      view()

      const withdrawn = stream()

      await at(DELEGATE_CALL_TIMEOUT - 1)

      expect([
        disposedOf(delegate, withdrawn),
        signalOf(delegate, withdrawn).aborted,
      ]).toEqual([0, false])

      if (cut === 'a reset') {
        table.withdraw(WITHDRAWAL)
      } else {
        await at(DELEGATE_CALL_TIMEOUT)
      }

      const [aborted] = delegate.aborts.get(withdrawn)!.mock.invocationCallOrder
      const [released] = delegate.disposals.get(withdrawn)!.mock.invocationCallOrder

      expect([
        (withdrawn as TierDemand).state,
        delegate.aborts.get(withdrawn)!.mock.calls.length,
        disposedOf(delegate, withdrawn),
        aborted < released,
      ]).toEqual(['ended', 1, 1, true])
    })

    it('releases in a microtask of its own what a start withdrawn while pending registers after, the line after the registration first, releases nothing '
      + 'more at its settling, and logs the value it settles with once', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { delegate, table, view } = rig()
      const pending = deferred()
      const order: string[] = []
      const early = vi.fn<() => void>(() => {
        order.push('early released')
      })
      const late = vi.fn<() => void>(() => {
        order.push('late released')
      })

      delegate.tierDemandStarted.mockImplementationOnce((async (written: TierStream) => {
        written.defer(early)
        await pending.promise
        written.defer(late)
        order.push('late registered')

        return 7
      }) as unknown as MultiTierStreamingDelegate['tierDemandStarted'])
      view()
      table.withdraw(WITHDRAWAL)

      expect(order).toEqual(['early released'])

      pending.resolve()
      await settle()

      expect([
        order,
        early.mock.calls.length,
        late.mock.calls.length,
        error.mock.calls,
      ]).toEqual([
        ['early released', 'late registered', 'late released'],
        1,
        1,
        [
          [VALUE_LINE],
        ],
      ])
    })

    it('releases nothing more for a start that rejects after its withdrawal released what it registered', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { delegate, stream, table, view } = rig()
      const pending = pendingStart(delegate)

      view()
      table.withdraw(WITHDRAWAL)

      expect(disposedOf(delegate, stream())).toBe(1)

      pending.reject(new Error('The encoder would not start.'))
      await settle()

      expect([
        (stream() as TierDemand).state,
        disposedOf(delegate, stream()),
      ]).toEqual(['ended', 1])
    })

    it.each([
      { cut: 'its bound' },
      { cut: 'a reset' },
    ])('releases once what a start withdrawn at $cut registered, its later settling releasing nothing more and touching no later start of the tier', async ({ cut }) => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { at, delegate, stream, table, tier, view } = rig()

      fakeTimeoutSignals()

      const pending = pendingStart(delegate)
      const { hold } = view()
      const withdrawn = stream()

      if (cut === 'a reset') {
        table.withdraw(WITHDRAWAL)
      } else {
        await at(DELEGATE_CALL_TIMEOUT)
      }

      hold.release()

      // A later start of the tier, made before the withdrawn start's answer arrives.
      view()
      await settle()

      const later = stream()

      expect(later).not.toBe(withdrawn)

      pending.resolve()
      await settle()

      expect([
        (withdrawn as TierDemand).state,
        disposedOf(delegate, withdrawn),
        signalOf(delegate, withdrawn).aborted,
      ]).toEqual(['ended', 1, true])
      expect([
        (later as TierDemand).state,
        tier.demand,
        disposedOf(delegate, later),
        signalOf(delegate, later).aborted,
      ]).toEqual(['started', later, 0, false])
    })

    it('releases nothing at a stream\'s failure and what its start registered once the last of its holds releases', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { delegate, stream, view } = rig()
      const first = view()
      const second = view()

      await settle()
      stream().fail('The encoder crashed.')
      await settle()

      expect(disposedOf(delegate, stream())).toBe(0)

      first.hold.release()
      await settle()

      expect(disposedOf(delegate, stream())).toBe(0)

      second.hold.release()
      await settle()

      expect([
        (stream() as TierDemand).state,
        disposedOf(delegate, stream()),
      ]).toEqual(['ended', 1])
    })

    it('logs a start\'s settled value of null, 7, a plain object or a disposable once each as its call\'s one argument, starts and serves each demand and '
      + 'releases nothing for the value, and logs nothing for a start that answers undefined', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { at, delegate, stream, view } = rig()
      const dispose = vi.fn<() => void>()
      let moment = 0

      for (const answer of [
        null,
        7,
        { encoder: 'running' },
        { [Symbol.dispose]: dispose },
        undefined,
      ]) {
        delegate.tierDemandStarted.mockImplementationOnce(answering(answer))

        const { hold, releases } = view()

        await settle()

        expect(hold.started).toBe(true)

        stream().write(tierStreamInitialization())
        stream().write(fragment({
          keyframe: true,
          pictures: [100 / 3],
        }))
        moment += 1000
        await at(moment)

        expect(releases).toHaveLength(1)

        hold.release()
        await settle()
      }

      expect([error.mock.calls, dispose.mock.calls.length]).toEqual([
        [
          [VALUE_LINE],
          [VALUE_LINE],
          [VALUE_LINE],
          [VALUE_LINE],
        ],
        0,
      ])
    })

    it('awaits a start\'s answer that has a then as the start\'s promise, logs the value it settles with once, and releases what the start registered at '
      + 'the demand\'s end', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { delegate, stream, view } = rig()
      const settling = deferred()

      delegate.tierDemandStarted.mockImplementationOnce(((written: TierStream) => {
        written.use(disposableFor(delegate, written))

        return {
          then: (settled: (value: unknown) => void): void => {
            void settling.promise.then(() => settled(7))
          },
        }
      }) as unknown as MultiTierStreamingDelegate['tierDemandStarted'])

      const { hold } = view()

      await settle()

      expect([hold.waiting, error.mock.calls.length]).toEqual([true, 0])

      settling.resolve()
      await settle()

      expect([
        hold.started,
        error.mock.calls,
        disposedOf(delegate, stream()),
      ]).toEqual([
        true,
        [
          [VALUE_LINE],
        ],
        0,
      ])

      hold.release()
      await settle()

      expect(disposedOf(delegate, stream())).toBe(1)
    })

    it('meets the ended demand in a cleanup that holds the same tier through the table, its hold settled and not serving, calling no start during the '
      + 'release, and still calls the older cleanup', async () => {
      const { delegate, table, tier, view } = rig()
      const inside: unknown[] = []
      const order: string[] = []

      delegate.tierDemandStarted.mockImplementationOnce(async (written) => {
        written.defer(() => {
          order.push('older')
        })
        written.defer(() => {
          const held = table.hold(tier, scriptedHolder(), 'recording')

          inside.push([held.waiting, held.started, delegate.tierDemandStarted.mock.calls.length])
          order.push('newer')
          held.release()
        })
      })

      const { hold } = view()

      await settle()
      hold.release()

      expect([
        inside,
        order,
        delegate.tierDemandStarted.mock.calls.length,
        tier.demand,
      ]).toEqual([
        [
          [
            false,
            false,
            1,
          ],
        ],
        ['newer', 'older'],
        1,
        undefined,
      ])
    })

    it('logs a cleanup that throws and one that rejects once each, and starts and ends the tier\'s next demand as before', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { delegate, stream, view } = rig()

      delegate.tierDemandStarted.mockImplementationOnce(async (written) => {
        written.defer(async () => {
          throw new Error('The feed would not close.')
        })
        written.defer(() => {
          throw new Error('The encoder would not stop.')
        })
      })

      const first = view()

      await settle()
      first.hold.release()
      await settle()

      expect(linesUnder(error, END_FAILURE)).toBe(2)

      const { hold } = view()

      await settle()

      expect(hold.started).toBe(true)

      hold.release()
      await settle()

      expect([
        disposedOf(delegate, stream()),
        linesUnder(error, END_FAILURE),
        error.mock.calls.length,
      ]).toEqual([1, 2, 2])
    })

    it('hands each demand\'s stream its tier\'s settled entry, its sensor\'s UUID in lowercase and frozen, the same object for two demands of one tier',
      async () => {
        const { stream, tier, view } = rig()
        const first = view()

        await settle()

        const entry = stream().tier

        first.hold.release()
        await settle()
        view()
        await settle()

        expect(entry).toEqual({
          ...TIERS.tiers.get(1),
          sensorUUID: FIRST_VIDEO_SENSOR.uuid.toLowerCase(),
        })
        expect(entry.sensorUUID).toBe(FIRST_VIDEO_SENSOR.uuid.toLowerCase())
        expect(Object.isFrozen(entry)).toBe(true)
        expect(stream().tier).toBe(entry)
        expect(entry).toBe(tier.entry)
      })

    it('aborts a pending start\'s signal once at a reset, its listener reading the demand ended and still its tier\'s and changing nothing by a write or a '
      + 'fail, and never a resolved or a rejected start\'s', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { delegate, stream, table, tier, view } = rig()
      const inside: unknown[] = []

      pendingStart(delegate)

      const { holder } = view()
      const listener = vi.fn<() => void>(() => {
        const written = stream() as TierDemand
        const warned = warn.mock.calls.length

        written.write(tierStreamInitialization())
        written.write(fragment({
          keyframe: true,
          pictures: [100 / 3],
        }))
        written.fail('The encoder crashed.')
        inside.push([
          written.state,
          tier.demand === written,
          tier.buffer.samples.length,
          warn.mock.calls.length - warned,
          holder.tierFailed.mock.calls.length,
        ])
      })

      signalOf(delegate, stream()).addEventListener('abort', listener)
      table.withdraw(WITHDRAWAL)
      table.withdraw(WITHDRAWAL)
      await settle()

      expect(listener).toHaveBeenCalledOnce()
      expect(inside).toEqual([
        [
          'ended',
          true,
          0,
          0,
          0,
        ],
      ])

      // A start that resolved and one that rejected, each through its demand's end, a reset and a destroy, each of which withdraws through the table.
      for (const settles of ['resolves', 'rejects'] as const) {
        if (settles === 'rejects') {
          delegate.tierDemandStarted.mockImplementationOnce(async () => {
            throw new Error('The plugin refused the tier.')
          })
        }

        const { hold } = view()

        await settle()
        hold.release()
        table.withdraw(WITHDRAWAL)
        table.withdraw(WITHDRAWAL)
        await settle()

        expect({ settles, aborted: signalOf(delegate, stream()).aborted }).toEqual({ settles, aborted: false })
      }
    })

    it('logs a start that rejects before any withdrawal once, and one that rejects after its withdrawal not at all', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { delegate, table, view } = rig()
      const failure = 'MultiTierStreamingDelegate failed to start a tier demand: '

      for (const withdrawn of [false, true]) {
        const pending = pendingStart(delegate)
        const { hold } = view()

        if (withdrawn) {
          table.withdraw(WITHDRAWAL)
        }

        pending.reject(new Error('The encoder would not start.'))
        await settle()
        hold.release()
        await settle()

        expect({
          withdrawn,
          lines: linesUnder(error, failure),
        }).toEqual({ withdrawn, lines: 1 })
      }
    })
  })

  describe('the start\'s bound', () => {
    // The warning of a demand its start's bound withdrew.
    const BOUND_WARNING = 'MultiTierStreamingDelegate did not settle tierDemandStarted for the video tier 1 of the video sensor '
      + `"${FIRST_VIDEO_SENSOR.uuid.toLowerCase()}" within 30 seconds: the demand is withdrawn and every join waiting on it is refused.`

    it('withdraws a start still pending 30 seconds from its call once, its signal aborted and each of two holds joined 20 seconds apart refused then and '
      + 'not before, and no start that resolves or rejects at 29 seconds', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { at, delegate, stream, view } = rig()

      fakeTimeoutSignals()
      pendingStart(delegate)

      const answers: StartAnswer[] = []
      const first = view()

      void first.hold.answer().then(answer => answers.push(answer))
      await at(20000)

      const second = view()

      void second.hold.answer().then(answer => answers.push(answer))
      await at(29999)

      expect([answers, warn.mock.calls.length, signalOf(delegate, stream()).aborted]).toEqual([[], 0, false])

      await at(30000)

      expect([
        answers,
        warn.mock.calls.map(([line]) => line),
        delegate.aborts.get(stream())!.mock.calls.length,
      ]).toEqual([
        ['cut', 'cut'],
        [BOUND_WARNING],
        1,
      ])

      first.hold.release()
      second.hold.release()
      await settle()

      // A start that resolves 29 seconds from its call and one that rejects then, each read past the moment its bound would fall.
      let now = 30000

      for (const settles of ['resolves', 'rejects'] as const) {
        const pending = pendingStart(delegate)
        const { hold } = view()
        const settling = stream()

        now += 29000
        await at(now)

        if (settles === 'resolves') {
          pending.resolve()
        } else {
          pending.reject(new Error('The encoder would not start.'))
        }

        now += 2000
        await at(now)

        expect({
          settles,
          started: hold.started,
          warnings: warn.mock.calls.length,
          aborted: signalOf(delegate, settling).aborted,
        }).toEqual({
          settles,
          started: settles === 'resolves',
          warnings: 1,
          aborted: false,
        })

        hold.release()
        await settle()
      }
    })

    it('withdraws at 30 seconds a pending start whose last hold left at 10 seconds, releasing at once what it registers after, and one whose stream '
      + 'failed while it was pending, its hold released, beside the failure\'s own warning', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { at, delegate, stream, view } = rig()

      fakeTimeoutSignals()

      // The start registers once its wait is over, which the row ends after the withdrawal.
      const pending = deferred()

      delegate.tierDemandStarted.mockImplementationOnce(async (written) => {
        await pending.promise
        written.use(disposableFor(delegate, written))
      })

      const left = view()
      const ending = stream() as TierDemand

      await at(10000)
      left.hold.release()
      await at(29999)

      expect([ending.state, warn.mock.calls.length, signalOf(delegate, ending).aborted]).toEqual(['ending', 0, false])

      await at(30000)

      expect([
        ending.state,
        warn.mock.calls.map(([line]) => line),
        signalOf(delegate, ending).aborted,
        disposedOf(delegate, ending),
      ]).toEqual([
        'ended',
        [BOUND_WARNING],
        true,
        0,
      ])

      pending.resolve()
      await settle()

      expect(disposedOf(delegate, ending)).toBe(1)

      // A start called at 30 seconds whose stream fails at 40 seconds, its hold released after the failure.
      pendingStart(delegate)

      const failing = view()
      const failed = stream() as TierDemand

      await at(40000)
      failed.fail('The encoder crashed.')
      failing.hold.release()
      await at(59999)

      expect([failed.state, warn.mock.calls.length, signalOf(delegate, failed).aborted]).toEqual(['ending', 2, false])

      await at(60000)

      expect([
        failed.state,
        warn.mock.calls.slice(1).map(([line]) => line),
        signalOf(delegate, failed).aborted,
      ]).toEqual([
        'ended',
        [
          `The plugin failed the stream of ${failed.tierName} (The encoder crashed.), and HAP-NodeJS asks for it again.`,
          BOUND_WARNING,
        ],
        true,
      ])
    })

    it('ends a failed stream\'s sentence at its reason for a demand that holds no hold as it fails, its only hold having left while its start pends',
      async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined)
        const delegate = scriptedTierDelegate()
        const { problems, reporter } = problemsOf()
        const table = new TierTable(delegate, TIERS, tier => new TierBuffer(tier), reporter)

        pendingStart(delegate)

        const hold = table.hold(table.videoTiers.get(1)!, {
          tierFailed: () => undefined,
        }, 'recording')
        const failed = streamsOf(delegate, 1)[0] as TierDemand

        hold.release()
        failed.fail('The encoder crashed.')

        expect([
          failed.state,
          problems.map(({ kind, sentence }) => [kind, sentence]),
        ]).toEqual([
          'ending',
          [
            ['stream-failed', `The plugin failed the stream of ${failed.tierName} (The encoder crashed.).`],
          ],
        ])
      })

    it('withdraws at 30 seconds from its call a demand a join at 20 seconds took back from ending at 10 seconds, refusing that join then and not at 50',
      async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
        const { at, delegate, stream, view } = rig()

        fakeTimeoutSignals()
        pendingStart(delegate)

        const left = view()

        await at(10000)
        left.hold.release()
        await at(20000)

        const joining = view()
        const answers: StartAnswer[] = []

        void joining.hold.answer().then(answer => answers.push(answer))
        await at(29999)

        expect([answers, (stream() as TierDemand).state]).toEqual([[], 'starting'])

        await at(30000)

        expect([
          answers,
          warn.mock.calls.map(([line]) => line),
        ]).toEqual([
          ['cut'],
          [BOUND_WARNING],
        ])

        await at(50000)

        expect([
          answers,
          warn.mock.calls.length,
          delegate.tierDemandStarted.mock.calls.length,
        ]).toEqual([
          ['cut'],
          1,
          1,
        ])
      })

    it('withdraws a start pending at a reset with one debug event and no warning, and no second time as its bound passes after, with no second abort and '
      + 'no hold read as cut at its bound', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const lines = captureDebug('HAP-NodeJS:Camera:Tier')
      const { at, delegate, stream, table, view } = rig()

      fakeTimeoutSignals()
      pendingStart(delegate)

      const { hold } = view()

      await at(10000)
      table.withdraw(WITHDRAWAL)
      await at(40000)

      expect([
        warn.mock.calls.length,
        lines.filter(line => line.startsWith('HAP-NodeJS withdrew the pending start')).length,
        delegate.aborts.get(stream())!.mock.calls.length,
        await hold.answer(),
      ]).toEqual([0, 1, 1, 'refused'])
    })

    it('answers each hold started for a started demand, refused for a rejected start, a failed stream and a withdrawal at a reset, and cut at the start\'s '
      + 'bound', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      vi.spyOn(console, 'error').mockImplementation(() => undefined)

      const answers: StartAnswer[] = []
      // Each way a pending start ends for the hold that waits on it, each over a table of its own, a stream failed while its start is pending among them.
      const outcomes: ((rig: Rig, pending: Deferred) => Promise<void>)[] = [
        async (_, pending) => pending.resolve(),
        async (_, pending) => pending.reject(new Error('The encoder would not start.')),
        async ({ stream }) => stream().fail('a synthetic failure'),
        async ({ table }) => table.withdraw(WITHDRAWAL),
        async ({ at }) => at(30000),
      ]

      for (const outcome of outcomes) {
        const built = rig()

        fakeTimeoutSignals()

        const pending = pendingStart(built.delegate)
        const { hold } = built.view()
        const answer = hold.answer()

        await outcome(built, pending)
        answers.push(await answer)
        pending.resolve()
        hold.release()
        await settle()
      }

      expect(answers).toEqual([
        'started',
        'refused',
        'refused',
        'refused',
        'cut',
      ])
    })
  })

  describe('the silence bounds', () => {
    // The sentence of the stream-failed problem a silence of the fixture's video tier 1 raises, by its case.
    const silenceOf = (silence: string, tierId = 1): string => `HAP-NodeJS ended the stream of the video tier ${tierId} of the video sensor `
      + `"${TIERS.sensorUUID.toLowerCase()}" `
      + `(${silence}), and HAP-NodeJS asks for it again.`
    const LONG_GAP = silenceOf('no picture for 10 seconds')
    const FIRST_PICTURE = silenceOf('no picture within 30 seconds of its start\'s settling')
    const RECONNECT = silenceOf('no picture within 30 seconds of its source being stated reconnecting')

    // The problems a row's table raised, each by its kind and its sentence.
    const told = (problems: readonly CameraProblem[]): string[][] => problems.map(({ kind, sentence }) => [kind, sentence])

    // The problems a row's table raised, each by its kind and the cause a stream-failed problem names.
    const caused = (problems: readonly CameraProblem[]): (string | undefined)[][] => problems.map(problem => [
      problem.kind,
      (problem.kind === 'stream-failed')
        ? problem.cause
        : undefined,
    ])

    it.each([
      { written: 'after its start settled' },
      { written: 'while its start is pending' },
    ])('fails a demand a viewer alone holds whose pictures, written $written, stop for 10 seconds, with one stream-failed problem and its holder\'s '
      + 'route called once, and the first join after the release raises a fresh demand', async ({ written }) => {
      const { problems, reporter } = problemsOf()
      const delegate = scriptedTierDelegate()
      const pending = (written === 'while its start is pending')
        ? pendingStart(delegate)
        : undefined
      const { at, stream, view } = rig(delegate, TIERS, reporter)
      const { hold, holder } = view()
      const answer = hold.answer()

      // The scripted start settles here, where the row does not hold it pending.
      await settle()

      // A keyframe, a picture five seconds on that moves the clock on, and then nothing.
      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [100 / 3],
      }))
      await at(5000)
      stream().write(fragment({
        pictureAt: 5000,
        pictures: [100 / 3],
      }))
      await at(14999)

      expect([problems, holder.tierFailed.mock.calls.length]).toEqual([[], 0])

      await at(15000)

      // A demand whose start is still pending ends its waiting holder through its route, its answer read as refused.
      expect([
        told(problems),
        holder.tierFailed.mock.calls.length,
        await answer,
      ]).toEqual([
        [
          ['stream-failed', LONG_GAP],
        ],
        1,
        (written === 'while its start is pending')
          ? 'refused'
          : 'started',
      ])

      hold.release()
      pending?.resolve()
      await settle()
      view()

      expect(delegate.tierDemandStarted).toHaveBeenCalledTimes(2)
    })

    it('fails a started demand a viewer alone holds that hands over no picture within 30 seconds of its start\'s settling, with one stream-failed problem '
      + 'and its holder\'s route called once, and the first join after the release raises a fresh demand', async () => {
      const { problems, reporter } = problemsOf()
      const delegate = scriptedTierDelegate()
      const start = pendingStart(delegate)
      const { at, view } = rig(delegate, TIERS, reporter)
      const { hold, holder } = view()

      // The start settles five seconds after its call, and the bound counts from its settling.
      await at(5000)
      start.resolve()
      await at(34999)

      expect([problems, holder.tierFailed.mock.calls.length]).toEqual([[], 0])

      await at(35000)

      expect([
        told(problems),
        holder.tierFailed.mock.calls.length,
      ]).toEqual([
        [
          ['stream-failed', FIRST_PICTURE],
        ],
        1,
      ])

      hold.release()
      await settle()
      view()

      expect(delegate.tierDemandStarted).toHaveBeenCalledTimes(2)
    })

    it('holds a demand a viewer alone holds for 30 seconds from a reconnect\'s statement, once, a second statement stretching nothing, and fails it then '
      + 'with the reconnect\'s sentence', async () => {
      const { problems, reporter } = problemsOf()
      const { at, stream, table, view } = rig(scriptedTierDelegate(), TIERS, reporter)
      const { holder } = view()

      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [100 / 3],
      }))
      await at(5000)
      table.sourceRecovering()
      await at(10000)
      table.sourceRecovering()
      await at(34999)

      expect([problems, holder.tierFailed.mock.calls.length]).toEqual([[], 0])

      await at(35000)

      expect([
        told(problems),
        holder.tierFailed.mock.calls.length,
      ]).toEqual([
        [
          ['stream-failed', RECONNECT],
        ],
        1,
      ])
    })

    it('withdraws the pending start of a tier no viewer is offered at a reset and holds its running stream through a stated reconnect, as any tier\'s',
      async () => {
        const { problems, reporter } = problemsOf()
        const tiers = tierSetOf({
          ...FIRST_VIDEO_SENSOR,
          tiers: [
            ...recordingUses([2, 3]),
            recordedAlone(),
          ],
        })
        const { at, delegate, table } = rig(scriptedTierDelegate(), tiers, reporter)
        const recorded = table.videoTiers.get(4)!
        const pending = pendingStart(delegate)
        const withdrawn = table.hold(recorded, scriptedHolder(), 'recording')
        const signal = signalOf(delegate, streamsOf(delegate, 4)[0])

        table.withdraw(WITHDRAWAL)
        pending.resolve()
        withdrawn.release()
        await at(0)

        const holder = scriptedHolder()

        table.hold(recorded, holder, 'recording')
        await at(0)

        const stream = streamsOf(delegate, 4)[1]

        stream.write(tierStreamInitialization())
        stream.write(fragment({
          keyframe: true,
          pictures: [100 / 3],
        }))
        await at(5000)
        table.sourceRecovering()
        await at(34999)

        const held = holder.tierFailed.mock.calls.length

        await at(35000)

        expect([
          signal.aborted,
          table.offeredTiers.has(4),
          held,
          told(problems),
          holder.tierFailed.mock.calls.length,
        ]).toEqual([
          true,
          false,
          0,
          [
            [
              'stream-failed',
              silenceOf('no picture within 30 seconds of its source being stated reconnecting', 4),
            ],
          ],
          1,
        ])
      })

    it('counts the long-gap time again from the first picture after a reconnect\'s statement', async () => {
      const { problems, reporter } = problemsOf()
      const { at, stream, table, view } = rig(scriptedTierDelegate(), TIERS, reporter)
      const { holder } = view()

      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [100 / 3],
      }))
      await at(1000)
      table.sourceRecovering()
      await at(5000)
      stream().write(fragment({
        pictureAt: 5000,
        pictures: [100 / 3],
      }))
      await at(14999)

      expect([problems, holder.tierFailed.mock.calls.length]).toEqual([[], 0])

      await at(15000)

      expect([
        told(problems),
        holder.tierFailed.mock.calls.length,
      ]).toEqual([
        [
          ['stream-failed', LONG_GAP],
        ],
        1,
      ])
    })

    it('leaves a started demand that has handed over no picture to its first-sample bound at a reconnect\'s statement', async () => {
      const { problems, reporter } = problemsOf()
      const { at, table, view } = rig(scriptedTierDelegate(), TIERS, reporter)

      view()
      await at(10000)
      table.sourceRecovering()
      await at(29999)

      expect(problems).toEqual([])

      await at(30000)

      expect(told(problems)).toEqual([
        ['stream-failed', FIRST_PICTURE],
      ])
    })

    it('arms no clock at a reconnect\'s statement on a failed demand a viewer still holds, and raises nothing more past every bound', async () => {
      const { problems, reporter } = problemsOf()
      const { at, stream, table, view } = rig(scriptedTierDelegate(), TIERS, reporter)
      const { holder } = view()

      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [100 / 3],
      }))
      await settle()
      stream().fail('a synthetic failure')

      expect(vi.getTimerCount()).toBe(0)

      table.sourceRecovering()

      expect(vi.getTimerCount()).toBe(0)

      await at(70000)

      expect([
        problems.map(({ kind }) => kind),
        holder.tierFailed.mock.calls.length,
      ]).toEqual([
        ['stream-failed'],
        1,
      ])
    })

    it.each([
      { end: 'the plugin\'s fail' },
      { end: 'the last release' },
      { end: 'a withdrawal' },
      { end: 'a refused start' },
      { end: 'a fail inside a pending start that then resolves' },
    ])('runs no silence clock past $end, raising no stream-failed problem and calling no route past every bound', async ({ end }) => {
      const { problems, reporter } = problemsOf()
      const delegate = scriptedTierDelegate()
      const pending = ['a withdrawal', 'a refused start', 'a fail inside a pending start that then resolves'].includes(end)
        ? pendingStart(delegate)
        : undefined
      const { at, stream, table, view } = rig(delegate, TIERS, reporter)
      const { hold, holder } = view()

      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [100 / 3],
      }))
      await settle()

      switch (end) {
        case 'the plugin\'s fail': {
          stream().fail('a synthetic failure')
          break
        }

        case 'the last release': {
          hold.release()
          break
        }

        case 'a withdrawal': {
          table.withdraw(WITHDRAWAL)
          break
        }

        case 'a refused start': {
          pending!.reject(new Error('The encoder would not start.'))
          break
        }

        default: {
          stream().fail('a synthetic failure')
          pending!.resolve()
        }
      }

      await settle()

      const ended = [problems.length, holder.tierFailed.mock.calls.length]

      // Every timeout signal is real here, which is why each timer counted is a fake one the demand or its pacer armed.
      expect(vi.getTimerCount()).toBe(0)

      await at(70000)

      expect([problems.length, holder.tierFailed.mock.calls.length]).toEqual(ended)
    })

    it('tells a tier\'s silence once however many of its demands fall silent, and again once the tier has handed over a picture', async () => {
      const { problems, reporter } = problemsOf()
      const { at, stream, view } = rig(scriptedTierDelegate(), TIERS, reporter)
      const first = view()

      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [100 / 3],
      }))
      await at(10000)
      first.hold.release()
      await settle()

      // A fresh demand of the tier that hands over nothing ends at its first-sample bound with no problem, its holder's route called.
      const second = view()

      await at(40000)
      second.hold.release()
      await settle()

      const silent = [problems.length, second.holder.tierFailed.mock.calls.length]

      // A fresh demand that hands over a picture and then falls silent tells the tier's silence again.
      view()
      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictureAt: 40000,
        pictures: [100 / 3],
      }))
      await at(50000)

      expect([
        silent,
        told(problems),
      ]).toEqual([
        [1, 1],
        [
          ['stream-failed', LONG_GAP],
          ['stream-failed', LONG_GAP],
        ],
      ])
    })

    it('counts the first-sample bound, the long-gap time and a reconnect\'s hold each on a timer that keeps no process alive', async () => {
      const { at, stream, table, view } = rig()
      const timers = vi.spyOn(globalThis, 'setTimeout')
      // The handles setTimeout answered for a delay, read in the order made.
      const handles = (delay: number): ReturnType<typeof setTimeout>[] => timers.mock.calls.flatMap(([, made], index) => (made === delay)
        ? [timers.mock.results[index].value as ReturnType<typeof setTimeout>]
        : [])

      view()
      await at(10)
      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictureAt: 10,
        pictures: [100 / 3],
      }))
      table.sourceRecovering()

      expect(handles(30000).concat(handles(10000)).map(handle => handle.hasRef())).toEqual([false, false, false])
    })

    it('fails a demand a viewer alone holds whose stream hands over sound and no picture for 10 seconds, its sound moving no clock on', async () => {
      const { problems, reporter } = problemsOf()
      const { at, stream, view } = rig(scriptedTierDelegate(), TIERS, reporter)
      const { holder } = view()

      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [100 / 3],
        sounds: 1,
      }))

      // A fragment of sound alone each second after the picture, the last at 9 seconds.
      for (let second = 1; second < 10; second++) {
        await at(second * 1000)
        stream().write(fragment({
          soundAt: second * 1000,
          sounds: 1,
        }))
      }

      await at(9999)

      expect([problems, holder.tierFailed.mock.calls.length]).toEqual([[], 0])

      await at(10000)

      expect([
        told(problems),
        holder.tierFailed.mock.calls.length,
      ]).toEqual([
        [
          ['stream-failed', LONG_GAP],
        ],
        1,
      ])
    })

    it.each([
      { cause: 'plugin' },
      { cause: 'refused' },
      { cause: 'silent-start' },
      { cause: 'silent-gap' },
      { cause: 'silent-reconnect' },
    ] as const)('names the cause $cause on the one stream-failed problem of a demand a viewer alone holds', async ({ cause }) => {
      const { problems, reporter } = problemsOf()
      const { at, stream, table, view } = rig(scriptedTierDelegate(), TIERS, reporter)

      view()
      await settle()

      switch (cause) {
        case 'plugin': {
          stream().fail('a synthetic failure')
          break
        }

        case 'refused': {
          // A box whose size is under its header's, which the stream reader refuses.
          stream().write(tierStreamInitialization())
          stream().write(Buffer.from('0000000466726565', 'hex'))
          break
        }

        case 'silent-start': {
          await at(30000)
          break
        }

        default: {
          stream().write(tierStreamInitialization())
          stream().write(fragment({
            keyframe: true,
            pictures: [100 / 3],
          }))

          if (cause === 'silent-reconnect') {
            table.sourceRecovering()
          }

          await at((cause === 'silent-gap')
            ? 10000
            : 30000)
        }
      }

      expect(caused(problems)).toEqual([
        ['stream-failed', cause],
      ])
    })
  })

  describe('the opening\'s speed', () => {
    // The stream's octets in a tenth of a second at a rate in kilobits a second.
    const tenthOf = (rate: number): number => rate * 1000 / 8 / 10

    // Each timestamp a viewer was handed, as a packet carries it.
    const stamps = (releases: readonly Release[]): number[] => releases.map(({ timestamp }) => timestamp % 0x100000000)

    /* A table whose stream is pictures a tenth of a second long, each of the octets given, from a keyframe at 0 through the picture at the last time given,
     * each written in a fragment of its own at its own time, and where the row holds one, the last in a fragment with the picture after it, which the pacer
     * holds a tenth of a second. A frame consumer of the live releases, joined first, records where each picture was placed.
     */
    async function tenths(octets: number, last: number, held: boolean): Promise<Pick<Rig, 'at' | 'stream' | 'view'> & { placed: Map<number, number> }> {
      const { at, stream, table, tier, view } = rig()
      const placed = placements(table, tier)

      stream().write(tierStreamInitialization())

      for (let time = 0; time <= last; time += 100) {
        await at(time)
        stream().write(fragment({
          keyframe: time === 0,
          octets,
          pictureAt: time,
          pictures: (held && (time === last))
            ? [100, 100]
            : [100],
        }))
      }

      return { at, placed, stream, view }
    }

    it('stamps at fifty exactly an opening whose stretch from its released keyframe runs at 5000 kbit/s over two seconds, read to the first picture after '
      + 'it, and one at 1000', async () => {
      for (const rate of [5000, 1000]) {
        // Twenty pictures of one size, the picture at two seconds held as the viewer joins and handed in the opening once it is released.
        const { at, placed, view } = await tenths(tenthOf(rate), 1900, true)

        await at(1950)

        const { releases } = view()

        await at(2100)

        expect({
          rate,
          stamps: stamps(releases),
        }).toEqual({
          rate,
          stamps: Array.from({ length: 21 }, (_picture, index) => openingStamp(stampOf(placed, 1900), index * 100) % 0x100000000),
        })
      }
    })

    it('stamps at fifty exactly an opening of a stream at 5000 kbit/s over two seconds where the pacer holds no picture, its stretch read to its last '
      + 'picture\'s decode time plus that picture\'s own duration', async () => {
      const { at, placed, stream, view } = await tenths(tenthOf(5000), 1900, false)

      await at(1950)

      const { releases } = view()

      // The picture written after the opening's first turn moves the live edge past the stretch.
      await at(2000)
      stream().write(fragment({
        pictureAt: 2000,
        pictures: [100],
      }))
      await at(2100)

      expect(stamps(releases)).toEqual(Array.from({ length: 21 }, (_picture, index) => openingStamp(stampOf(placed, 1900), index * 100) % 0x100000000))
    })

    it('stamps at twenty an opening whose stretch runs at 12500 kbit/s over two seconds, fifty times 5000 over 12500', async () => {
      const { at, placed, view } = await tenths(tenthOf(12500), 1900, true)

      await at(1950)

      const { releases } = view()

      await at(2100)

      // The held picture's own timestamp at twenty stands past the live edge its release moves, and the opening waits on it.
      expect(stamps(releases)).toEqual(Array.from({ length: 20 }, (_picture, index) => openingStamp(stampOf(placed, 1900), index * 100, 20) % 0x100000000))
    })

    it('reads a stretch of its keyframe alone as a second long, stamping one of 625000 octets at fifty and one of 1250000 at twenty-five', async () => {
      for (const [octets, speed] of [
        [625000, 50],
        [1250000, 25],
      ]) {
        const { at, stream, table, tier, view } = rig()
        const placed = placements(table, tier)

        stream().write(tierStreamInitialization())
        stream().write(fragment({
          keyframe: true,
          octets,
          pictures: [100],
        }))
        await at(50)

        const { releases } = view()

        // The picture written after the opening's first turn moves the live edge past the keyframe and is handed at the opening's speed.
        await at(100)
        stream().write(fragment({
          pictureAt: 100,
          pictures: [100],
        }))
        await at(150)

        expect({
          octets,
          stamps: stamps(releases),
        }).toEqual({
          octets,
          stamps: [0, 100].map(distance => openingStamp(stampOf(placed, 0), distance, speed) % 0x100000000),
        })
      }
    })

    it('takes the speed of the heavy stretch of a newer keyframe an opening carries on to from a light one', async () => {
      const { at, stream, table, tier, view } = rig()
      const placed = placements(table, tier)

      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        pictures: [100],
      }))
      await at(50)

      const { releases } = view()

      // A keyframe a second long at 12500 kbit/s moves the buffer's head past the opening's light keyframe, and the picture after it, which the pacer holds
      // until its time, moves the live edge past the new stretch.
      await at(1000)
      stream().write(fragment({
        keyframe: true,
        octets: tenthOf(12500) * 10,
        pictureAt: 1000,
        pictures: [1000, 100],
      }))
      await at(2100)

      expect(stamps(releases)).toEqual([0, 1000].map(distance => openingStamp(stampOf(placed, 1000), distance, 20) % 0x100000000))
    })

    it('measures no picture the pacer still holds, stamping at fifty a keyframe at 5000 kbit/s read as a second ahead of heavy pictures held', async () => {
      const { at, stream, table, tier, view } = rig()
      const placed = placements(table, tier)

      // A keyframe and the pictures after it, each of the octets a second at 5000 kbit/s carries, in one fragment. The pacer holds each picture after the
      // keyframe until its time.
      stream().write(tierStreamInitialization())
      stream().write(fragment({
        keyframe: true,
        octets: tenthOf(5000) * 10,
        pictures: [100, 100, 100],
      }))
      await at(50)

      const { releases } = view()

      await at(150)

      expect(stamps(releases)).toEqual([0, 100].map(distance => openingStamp(stampOf(placed, 0), distance) % 0x100000000))
    })
  })

  describe('a stream past twice its tier\'s peak', () => {
    // The debug line a demand of the fixture's tier 1, whose peak is its class's maximum of 1800 kbps, writes for a stretch at a rate past twice it.
    const pastPeak = (rate: number): string => `The stream of the video tier 1 of the video sensor "${TIERS.sensorUUID}" runs at ${rate} kbps over the stretch `
      + 'a view opens on, read over a second at least, past twice the peak of 1800 kbps its tier advertises.'

    it('writes one debug line naming both rates for a demand whose stretch runs past twice its tier\'s peak, none at its second opening and one for a new '
      + 'demand, and none for a stretch between the peak and twice it', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const lines = captureDebug('HAP-NodeJS:Camera:Tier')
      const { at, stream, view } = rig()

      /* Raises a demand of the tier with a viewer of the live releases at a moment of the row's timeline, writes its stream a keyframe alone of the octets
       * given, read as a second long, opens a viewer on it and then another, and ends the demand by releasing every hold.
       */
      const openTwice = async (from: number, octets: number): Promise<void> => {
        const holds = [view().hold]

        stream().write(tierStreamInitialization())
        stream().write(fragment({
          keyframe: true,
          octets,
          pictures: [100],
        }))
        await at(from + 50)
        holds.push(view().hold)
        await at(from + 60)
        holds.push(view().hold)
        await at(from + 70)

        for (const hold of holds) {
          hold.release()
        }
      }

      /* Raises a demand of the tier with a viewer of the live releases, writes its stream a keyframe read as a second long at a rate within twice the peak,
       * which a viewer opens on, and then a light picture, whose release moves the live edge past that opening so it is done, before a second later a
       * keyframe at a rate past twice the peak, which a later viewer opens on, and answers the count of lines just before and just after that later opening.
       */
      const openLighterThenHeavier = async (from: number): Promise<number[]> => {
        const holds = [view().hold]

        stream().write(tierStreamInitialization())
        stream().write(fragment({
          keyframe: true,
          octets: 375000,
          pictures: [100],
        }))
        await at(from + 50)
        holds.push(view().hold)
        await at(from + 100)
        stream().write(fragment({
          pictureAt: 100,
          pictures: [100],
        }))
        await at(from + 1000)
        stream().write(fragment({
          keyframe: true,
          octets: 625000,
          pictureAt: 1000,
          pictures: [100],
        }))
        await at(from + 1050)

        const before = lines.length

        holds.push(view().hold)
        await at(from + 1060)

        for (const hold of holds) {
          hold.release()
        }

        return [before, lines.length]
      }

      /* Raises a demand of the tier with one viewer, joined before the stream writes a keyframe at a rate past twice the peak, which is why the viewer takes it live
       * and no opening reads it. Answers what the viewer's keyframe request came to, the replay it opens being the demand's first stretch read.
       */
      const answerOnce = async (from: number): Promise<KeyframeAnswer> => {
        const { hold } = view()

        stream().write(tierStreamInitialization())
        stream().write(fragment({
          keyframe: true,
          octets: 625000,
          pictures: [100],
        }))
        await at(from + 50)

        const answer = hold.answerKeyframeRequest()

        await at(from + 60)
        hold.release()

        return answer
      }

      await openTwice(0, 625000)
      await openTwice(1000, 625000)
      await openTwice(2000, 375000)
      // A stretch past twice the tier's bitrate and within twice its peak.
      await openTwice(3000, 437500)

      const later = await openLighterThenHeavier(4000)
      const answer = await answerOnce(6000)

      // A camera not given strict warns of none of them.
      expect({
        answer,
        later,
        lines,
        warned: warn.mock.calls,
      }).toEqual({
        answer: 'answered',
        later: [2, 3],
        lines: [
          pastPeak(5000),
          pastPeak(5000),
          pastPeak(5000),
          pastPeak(5000),
        ],
        warned: [],
      })
    })
  })

  describe('the newest keyframe', () => {
    // HEVC's video, sequence and picture parameter sets, which a row hands a stream's description or its keyframe some of.
    const [VPS, SPS, PPS] = TIER_STREAM_PARAMETER_SETS

    // Starts a tier's stream: its initialization segment, whose description holds no parameter set, then a keyframe carrying its sets in band, of the
    // octets given, which is how a row tells one tier's keyframe from another's. Answers the keyframe's octets.
    function startStream(stream: TierStream, octets: number): Buffer {
      const keyframe = tierPicture({ inBand: true, keyframe: true, octets })

      stream.write(tierStreamInitialization())
      stream.write(tierStreamFragment({
        picture: [keyframe],
      }))

      return keyframe.data
    }

    // The one sample of a keyframe's movie, as the stream reader reads the movie back.
    function movieSample(movie: Buffer): Mp4StreamSample {
      const samples: Mp4StreamSample[] = []

      new Mp4StreamReader({
        fail: (reason) => {
          throw new Error(reason)
        },
        fragmentEnd: () => undefined,
        sample: (sample) => {
          samples.push(sample)
        },
        tracks: () => undefined,
      }).write(movie)

      expect(samples).toHaveLength(1)

      return samples[0]
    }

    it('answers the newest keyframe of the best tier that serves, a lesser tier while the table\'s best tier is not running, and raises nothing for it',
      async () => {
        const { at, delegate, table } = rig()
        const best = table.videoTiers.get(1)!

        table.hold(table.videoTiers.get(2)!, scriptedHolder(), 'recording')
        await at(0)

        const lesser = startStream(streamsOf(delegate, 2)[0], 120)

        expect(bestStreamTier(table.streamTiers.videoStreamTiers.tiers)).toBe(best.encoding)
        expect(movieSample(table.latestKeyframe()!.movie).data).toEqual(lesser)
        expect(best.demand).toBeUndefined()
        expect(delegate.tierDemandStarted).toHaveBeenCalledTimes(1)

        table.hold(best, scriptedHolder(), 'recording')
        await at(0)

        const bestKeyframe = startStream(streamsOf(delegate, 1)[0], 140)

        expect(movieSample(table.latestKeyframe()!.movie).data).toEqual(bestKeyframe)
      })

    it('answers the newest keyframe of a tier no viewer is offered where it is the best tier that serves', async () => {
      const { at, delegate, table } = rig(scriptedTierDelegate(), tierSetOf({
        ...FIRST_VIDEO_SENSOR,
        tiers: [
          ...recordingUses([2, 3]),
          recordedAlone(),
        ],
      }))

      for (const tierId of [2, 4]) {
        table.hold(table.videoTiers.get(tierId)!, scriptedHolder(), 'recording')
      }

      await at(0)
      startStream(streamsOf(delegate, 2)[0], 120)

      const recorded = startStream(streamsOf(delegate, 4)[0], 140)

      expect(movieSample(table.latestKeyframe()!.movie).data).toEqual(recorded)
    })

    it('passes over a tier whose stream failed for the next tier that serves, and answers nothing and starts nothing while no tier runs', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      vi.spyOn(console, 'error').mockImplementation(() => undefined)

      const { at, delegate, table } = rig()

      expect(table.latestKeyframe()).toBeUndefined()
      expect(delegate.tierDemandStarted).not.toHaveBeenCalled()

      const holds = [1, 2].map(tierId => table.hold(table.videoTiers.get(tierId)!, scriptedHolder(), 'recording'))

      await at(0)

      const best = startStream(streamsOf(delegate, 1)[0], 140)
      const lesser = startStream(streamsOf(delegate, 2)[0], 120)

      expect(movieSample(table.latestKeyframe()!.movie).data).toEqual(best)

      streamsOf(delegate, 1)[0].fail('a synthetic failure')

      expect(movieSample(table.latestKeyframe()!.movie).data).toEqual(lesser)

      for (const hold of holds) {
        hold.release()
      }

      await at(100)

      expect(table.latestKeyframe()).toBeUndefined()
      expect(delegate.tierDemandStarted).toHaveBeenCalledTimes(2)
    })

    it('answers a newer keyframe the pacer still holds in place of the latest keyframe released, before any viewer is handed it', async () => {
      const { at, stream, table, view } = rig()
      const { releases } = view()

      await at(0)

      const released = startStream(stream(), 100)

      await at(100)

      expect(releases).toHaveLength(1)
      expect(movieSample(table.latestKeyframe()!.movie).data).toEqual(released)

      // A newer keyframe half a second on in the stream's time, written at once, which the pacer holds until its release falls due.
      const newer = tierPicture({ inBand: true, keyframe: true, octets: 120 })

      stream().write(tierStreamFragment({
        picture: [newer],
        pictureTime: 45000n,
      }))
      await at(200)

      expect(releases).toHaveLength(1)
      expect(movieSample(table.latestKeyframe()!.movie).data).toEqual(newer.data)

      await at(1000)

      expect(releases.map(({ time }) => time)).toEqual([0, 500])
    })

    it('hands the same movie while one keyframe is the newest and a new one for a newer keyframe, with the stream\'s width and height and the keyframe\'s '
      + 'age by the steady clock', async () => {
      const { at, stream, table, tier } = rig()

      table.hold(tier, scriptedHolder(), 'recording')
      await at(0)
      startStream(stream(), 100)

      const first = table.latestKeyframe()!

      await at(250)

      const again = table.latestKeyframe()!

      expect(first).toMatchObject({ age: 0, height: 36, width: 64 })
      expect(again.movie).toBe(first.movie)
      expect(again.age).toBe(250)

      const newer = tierPicture({ inBand: true, keyframe: true, octets: 120 })

      stream().write(tierStreamFragment({
        picture: [newer],
        pictureTime: 3000n,
      }))

      const latest = table.latestKeyframe()!

      expect(latest.movie).not.toBe(first.movie)
      expect(movieSample(latest.movie).data).toEqual(newer.data)
      expect(latest.age).toBe(0)
    })

    it('writes a run\'s first keyframe that states no duration with its tier\'s frame interval in its track\'s timescale, and a keyframe that states one '
      + 'with its own', async () => {
      const { at, delegate, table } = rig()

      // The fixture's third tier runs at 15 frames a second, an interval of 6000 ticks of the picture's 90 kHz track.
      table.hold(table.videoTiers.get(3)!, scriptedHolder(), 'recording')
      await at(0)

      const stream = streamsOf(delegate, 3)[0]

      stream.write(tierStreamInitialization())
      stream.write(tierStreamFragment({
        picture: [
          tierPicture({ inBand: true, keyframe: true, untimed: true }),
        ],
      }))

      expect(movieSample(table.latestKeyframe()!.movie).duration).toBe(6000)

      stream.write(tierStreamFragment({
        picture: [
          {
            ...tierPicture({ inBand: true, keyframe: true }),
            duration: 4500,
          },
        ],
        pictureTime: 6000n,
      }))

      expect(movieSample(table.latestKeyframe()!.movie).duration).toBe(4500)
    })

    it.each([
      ['its description holding none and its keyframe carrying none in band', [], []],
      [
        'its description holding none and its keyframe carrying its sequence and picture parameter sets alone',
        [],
        [SPS, PPS],
      ],
      [
        'its description holding its sequence and picture parameter sets and its keyframe carrying none',
        [SPS, PPS],
        [],
      ],
    ])('passes over a serving tier whose newest keyframe lacks a parameter set, %s, for the next tier that serves, and answers nothing while that '
      + 'tier alone serves, each lookup throwing nothing and writing no line', async (_, description, inBand) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const lines = captureDebug('HAP-NodeJS:*')
      const { at, delegate, table } = rig()
      const [, lesserHold] = [1, 2].map(tierId => table.hold(table.videoTiers.get(tierId)!, scriptedHolder(), 'recording'))

      await at(0)

      // The best tier's description and keyframe hold between them the parameter sets the case gives, which lack at least one.
      const lacking = streamsOf(delegate, 1)[0]

      lacking.write(tierStreamInitialization({ parameterSets: description }))
      lacking.write(tierStreamFragment({
        picture: [
          tierPicture({ inBand, keyframe: true, octets: 140 }),
        ],
      }))

      const lesser = startStream(streamsOf(delegate, 2)[0], 120)

      // A lookup's answer, read with the lines the lookup itself writes, which are none.
      const lookup = (): CameraKeyframe | undefined => {
        const written = lines.length
        const answer = table.latestKeyframe()

        expect(lines).toHaveLength(written)

        return answer
      }

      expect(movieSample(lookup()!.movie).data).toEqual(lesser)

      // Each pacer releases its keyframe, and the best tier's demand warns of its stream once.
      await at(100)

      expect(movieSample(lookup()!.movie).data).toEqual(lesser)

      lesserHold.release()
      await at(200)

      expect(table.videoTiers.get(1)!.demand?.serving).toBe(true)
      expect(lookup()).toBeUndefined()
      expect(warn.mock.calls).toEqual([
        [
          `The stream of the video tier 1 of the video sensor "${FIRST_VIDEO_SENSOR.uuid.toLowerCase()}" carries a keyframe without its video, `
          + 'sequence and picture parameter sets, in its sample or its initialization segment, which a viewer needs to decode it, and the keyframe is sent '
          + 'as it stands.',
        ],
      ])
      expect(error).not.toHaveBeenCalled()
    })

    it('answers a serving tier whose description holds its sequence and picture parameter sets and whose newest keyframe carries its video parameter set, '
      + 'its demand warning of nothing', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { at, delegate, table } = rig()

      table.hold(table.videoTiers.get(1)!, scriptedHolder(), 'recording')
      await at(0)

      const stream = streamsOf(delegate, 1)[0]
      const keyframe = tierPicture({
        inBand: [VPS],
        keyframe: true,
        octets: 140,
      })

      stream.write(tierStreamInitialization({
        parameterSets: [SPS, PPS],
      }))
      stream.write(tierStreamFragment({
        picture: [keyframe],
      }))

      expect(movieSample(table.latestKeyframe()!.movie).data).toEqual(keyframe.data)

      await at(100)

      expect(movieSample(table.latestKeyframe()!.movie).data).toEqual(keyframe.data)
      expect(warn).not.toHaveBeenCalled()
    })
  })

  describe('the reason a demand states', () => {
    it('states view for a demand a packet join or a frame join raises and the reason a hold states for one it raises, and leaves a running demand\'s '
      + 'reason as it stands at a later join of any kind', async () => {
      const { at, delegate, table } = rig()
      const tier = (tierId: number): Tier => table.videoTiers.get(tierId)!
      // Each start's tier and the reason its stream reads, in the order of the starts.
      const reasons = (): string[] => streamsOf(delegate).map(({ reason, tier: { id } }) => `${id} ${reason}`)

      table.join(tier(1), scriptedHolder(), buildEmitterConnection(), ['video'], () => sessionHalf(10).consumer)
      table.joinFrames(tier(2), 'audio', scriptedHolder(), {
        take: () => undefined,
      })

      const recording = table.hold(tier(3), scriptedHolder(), 'recording')

      await at(0)

      const raised = reasons()

      table.hold(tier(1), scriptedHolder(), 'keepRunning')
      table.joinFrames(tier(2), 'video', scriptedHolder(), {
        take: () => undefined,
      })

      const viewed = table.joinFrames(tier(3), 'video', scriptedHolder(), {
        take: () => undefined,
      })

      await at(0)

      const joined = reasons()

      recording.release()
      viewed.release()
      await at(0)
      table.hold(tier(3), scriptedHolder(), 'keepRunning')
      await at(0)

      expect([
        raised,
        joined,
        reasons(),
      ]).toEqual([
        ['1 view', '2 view', '3 recording'],
        ['1 view', '2 view', '3 recording'],
        [
          '1 view',
          '2 view',
          '3 recording',
          '3 keepRunning',
        ],
      ])
    })
  })

  describe('a recording\'s lead-up', () => {
    // The moment every row starts at, a fixed synthetic date, which a demand raised at the row's start reads as its start's moment.
    const START = Date.parse('2026-11-12T00:00:00.000Z')

    // The length of a frame at 30 frames a second, in milliseconds.
    const FRAME = 100 / 3

    // One frame a consumer was handed: the steady clock's own moment of its release, its time in milliseconds and its timestamp.
    interface Handed {
      readonly at: number
      readonly time: number
      readonly timestamp: number
    }

    interface LeadUpRig {
      readonly table: TierTable
      readonly tier: Tier
      readonly stream: () => TierStream
      // Moves the mock clock to a moment of the row's own timeline, in milliseconds from its start, each timer due by then running at its own moment.
      readonly at: (moment: number) => Promise<void>
      // Joins a frame consumer of a medium, the picture unless the row names the sound, which keeps each frame it is handed.
      readonly view: (medium?: StreamTierMedium) => { readonly handed: Handed[], readonly hold: TierHold }
    }

    // How live writes a stream's frames: the moment of the row's timeline its first frame is written at, and a call made at each frame's moment before
    // that frame is written.
    interface LiveOptions extends FrameOptions {
      readonly during?: (index: number) => void
      readonly first?: number
    }

    /* A table of the fixture's tiers built as rig builds one, on mock timers that fake the wall clock too and stand at START, its tier 1 raised for the
     * reason given before anything is written: by a hold that states it for recording and keepRunning, and by the row's first view for view.
     */
    function leadUpRig(raised: TierDemandReason = 'recording'): LeadUpRig {
      vi.useFakeTimers({
        now: START,
        toFake: [
          'setTimeout',
          'clearTimeout',
          'performance',
          'Date',
        ],
      })

      const delegate = scriptedTierDelegate()
      const table = new TierTable(delegate, TIERS, options => new TierBuffer(options), detachedReporter())
      const tier = table.videoTiers.get(1)!
      const zero = performance.now()

      if (raised !== 'view') {
        table.hold(tier, scriptedHolder(), raised)
      }

      return {
        at: async (moment) => {
          await vi.advanceTimersByTimeAsync(zero + moment - performance.now())
        },
        stream: () => delegate.tierDemandStarted.mock.calls.at(-1)![0],
        table,
        tier,
        view: (medium = 'video') => {
          const handed: Handed[] = []
          const hold = table.joinFrames(tier, medium, scriptedHolder(), {
            take: (frame, timestamp) => {
              handed.push({
                at: performance.now(),
                time: Math.round(frame.time / 1000),
                timestamp,
              })
            },
          })

          return { handed, hold }
        },
      }
    }

    // The NTP time a stream states for its picture's decode time zero where the frame of the index given, a multiple of three, is stated the offset given
    // after the row's start.
    function clockFor(index: number, offset = 0): bigint {
      return ntpTime(START + offset - index * 1000 / 30)
    }

    // Writes a stream's initialization segment and then the frames from one index up to another at once, as a camera hands over the video it kept.
    function leadUp(r: LeadUpRig, from: number, to: number, options: FrameOptions = {}): void {
      r.stream().write(tierStreamInitialization())
      frames(r.stream(), from, to, { inBand: true, ...options })
    }

    // Writes the frames from one index up to another each at its own moment, a frame's length after the one before from the first's, and lets half a
    // second pass after the last, which releases every frame written.
    async function live(r: LeadUpRig, from: number, to: number, { during, first = 0, ...options }: LiveOptions = {}): Promise<void> {
      for (let index = from; index < to; index++) {
        await r.at(first + (index - from) * FRAME)
        during?.(index)
        frames(r.stream(), index, index + 1, { inBand: true, ...options })
      }

      await r.at(first + (to - from) * FRAME + 500)
    }

    // A fragment of sound alone behind no producer reference time box, which states no time: the sounds the frames fixture times inside the frame of the
    // index given.
    function soundAlone(index: number): Buffer {
      const first = Math.ceil(index * 5 / 3)

      return fragment({
        soundAt: first * 20,
        sounds: Math.ceil((index + 1) * 5 / 3) - first,
      })
    }

    it('sends a viewer joined before a recording\'s lead-up none of it, its first picture the first live keyframe', async () => {
      const r = leadUpRig()
      const { handed } = r.view()

      leadUp(r, 0, 90, {
        clock: clockFor(90),
      })
      await live(r, 90, 120, {
        clock: clockFor(90),
      })

      expect(handed[0].time).toBe(3000)
    })

    it('opens the run at the first live picture after a recording\'s lead-up, placing it at the sensor\'s clock as it is released', async () => {
      const r = leadUpRig()
      const { handed } = r.view()

      leadUp(r, 0, 90, {
        clock: clockFor(90),
      })
      await live(r, 90, 120, {
        clock: clockFor(90),
      })

      // The first live picture, frame 90, is read by its time whatever the viewer was handed ahead of it.
      const first = handed.find(({ time }) => time === 3000)!

      expect(first.timestamp).toBe(r.tier.context.clock.timestamp('video', first.at))
    })

    it('opens a viewer joining after a recording\'s lead-up and before the first live keyframe from no keyframe of the lead-up, its first picture that '
      + 'live keyframe', async () => {
      const r = leadUpRig()
      let handed: Handed[] = []

      leadUp(r, 0, 75, {
        clock: clockFor(75),
      })
      await live(r, 75, 120, {
        clock: clockFor(75),
        during: (index) => {
          if (index === 84) {
            handed = r.view().handed
          }
        },
      })

      expect(handed[0].time).toBe(3000)
    })

    it('opens a viewer joining after the first live keyframe that follows a recording\'s lead-up from that keyframe, its pictures standing on the '
      + 'sensor\'s clock', async () => {
      const r = leadUpRig()
      let handed: Handed[] = []

      leadUp(r, 0, 90, {
        clock: clockFor(90),
      })
      await live(r, 90, 135, {
        clock: clockFor(90),
        during: (index) => {
          if (index === 105) {
            handed = r.view().handed
          }
        },
      })

      const last = handed.at(-1)!

      expect(handed[0].time).toBe(3000)
      expect(Math.abs(last.timestamp - r.tier.context.clock.timestamp('video', last.at))).toBeLessThan(250 * PICTURE_TICKS)
    })

    it('answers a viewer\'s keyframe request with no keyframe kept while the tier holds a recording\'s lead-up alone', async () => {
      const r = leadUpRig()
      const { hold } = r.view()

      leadUp(r, 0, 90, {
        clock: clockFor(90),
      })
      await r.at(300)

      expect(hold.answerKeyframeRequest()).toBe('no keyframe kept')
    })

    it('answers no newest keyframe for a snapshot while the tier holds a recording\'s lead-up alone', async () => {
      const r = leadUpRig()

      leadUp(r, 0, 90, {
        clock: clockFor(90),
      })
      await r.at(300)

      expect(r.table.latestKeyframe()).toBeUndefined()
    })

    it('sends a session at home no packet of a recording\'s lead-up and counts none', async () => {
      const r = leadUpRig()

      session(r.table, r.tier, 1000)
      leadUp(r, 0, 90, {
        clock: clockFor(90),
      })
      await r.at(300)

      expect(r.stream().statistics().packets).toBe(0)
    })

    it('reads a first keyframe stated at the start\'s moment as live, its viewer sent the stream from it', async () => {
      const r = leadUpRig()
      const { handed } = r.view()

      r.stream().write(tierStreamInitialization())
      await live(r, 0, 45, {
        clock: clockFor(0),
      })

      expect(handed[0].time).toBe(0)
    })

    it('reads a first keyframe stated a millisecond before the start\'s moment as lead-up, its viewer\'s first picture the next keyframe', async () => {
      const r = leadUpRig()
      const { handed } = r.view()

      r.stream().write(tierStreamInitialization())
      await live(r, 0, 45, {
        clock: clockFor(0, -1),
      })

      expect(handed[0].time).toBe(1000)
    })

    it('latches a stream live at its first picture that states no time, sending every picture it later states as taken before the start', async () => {
      const r = leadUpRig()
      const { handed } = r.view()

      r.stream().write(tierStreamInitialization())
      await live(r, 0, 30)
      await live(r, 30, 60, {
        clock: clockFor(0, -10000),
        first: 30 * FRAME + 500,
      })

      expect(handed).toHaveLength(60)
    })

    it('sends a sound stated after the start ahead of the first live picture, and no sound of the lead-up stated before it', async () => {
      const r = leadUpRig()
      const { handed } = r.view('audio')
      // Every sound from frame 89's fragment on stands 40 ms later, which states that fragment's sound 20 ms after the start.
      const retimeSound = (index: number, decodeTime: number): number => (index >= 89)
        ? decodeTime + 40 * SOUND_TICKS
        : decodeTime

      leadUp(r, 0, 90, {
        clock: clockFor(90),
        retimeSound,
      })
      await live(r, 90, 120, {
        clock: clockFor(90),
        retimeSound,
      })

      expect(handed[0].time).toBe(3020)
    })

    it('reads a recording\'s lead-up across a discontinuity up to the first live video', async () => {
      const r = leadUpRig()
      const { handed } = r.view()

      leadUp(r, 0, 45, {
        clock: clockFor(0, -10000),
      })
      r.stream().discontinuity()
      frames(r.stream(), 0, 45, {
        clock: clockFor(45),
        inBand: true,
      })
      await live(r, 45, 90, {
        clock: clockFor(45),
      })

      expect(handed[0].time).toBe(2000)
    })

    it('places the first live keyframe after a recording\'s lead-up and a gap of more than a second at the sensor\'s clock as it is released', async () => {
      const r = leadUpRig()
      const { handed } = r.view()

      leadUp(r, 0, 90, {
        clock: clockFor(150),
      })
      await live(r, 150, 180, {
        clock: clockFor(150),
      })

      const [first] = handed

      expect([first.time, first.timestamp]).toEqual([
        5000,
        r.tier.context.clock.timestamp('video', first.at),
      ])
    })

    it('reads a stream stated far behind the computer\'s clock as lead-up for the window from its first sample, its viewer\'s first picture the keyframe '
      + 'after the window', async () => {
      const r = leadUpRig()
      const { handed } = r.view()
      const clock = ntpTime(START - 5 * 60 * 1000)

      leadUp(r, 0, 1, { clock })
      await live(r, 1, 360, { clock, first: FRAME + 10 })

      expect(handed[0].time).toBe(10000)
    })

    it.each(['view', 'keepRunning'] as const)('reads no lead-up on a demand raised for %s, its viewer sent the stream from its first keyframe', async (
      raised,
    ) => {
      const r = leadUpRig(raised)
      const { handed } = r.view()

      leadUp(r, 0, 90, {
        clock: clockFor(90),
      })
      await live(r, 90, 120, {
        clock: clockFor(90),
      })

      expect(handed[0].time).toBe(0)
    })

    it('counts the window from the stream\'s first sample, a stream whose first bytes come 12 seconds after its start bringing its lead-up then', async () => {
      const r = leadUpRig()
      const { handed } = r.view()

      await r.at(12000)
      leadUp(r, 0, 90, {
        clock: clockFor(90),
      })
      await live(r, 450, 480, {
        clock: clockFor(90),
        first: 12000,
      })

      expect(handed[0].time).toBe(15000)
    })

    it('takes a sound that states no time for lead-up once the lead-up has begun, the run opening at the first live picture', async () => {
      const r = leadUpRig()
      const pictures = r.view().handed
      const sounds = r.view('audio').handed

      r.stream().write(tierStreamInitialization())

      for (let index = 0; index < 90; index++) {
        frames(r.stream(), index, index + 1, {
          clock: clockFor(90),
          inBand: true,
          sound: false,
        })
        r.stream().write(soundAlone(index))
      }

      await live(r, 90, 120, {
        clock: clockFor(90),
      })

      const [first] = pictures

      expect({
        ahead: first.timestamp - r.tier.context.clock.timestamp('video', first.at),
        firstPicture: first.time,
        firstSound: sounds[0].time,
        soundsBefore: sounds.filter(({ time }) => time < 3000).length,
      }).toEqual({
        ahead: 0,
        firstPicture: 3000,
        firstSound: 3000,
        soundsBefore: 0,
      })
    })

    it('takes a sound that states no time for lead-up ahead of the first picture of a stream that states nothing, and sends every sound after that '
      + 'picture', async () => {
      const r = leadUpRig()
      const pictures = r.view().handed
      const sounds = r.view('audio').handed

      r.stream().write(tierStreamInitialization())

      for (let index = 0; index < 30; index++) {
        await r.at(index * FRAME)
        r.stream().write(soundAlone(index))
        frames(r.stream(), index, index + 1, { inBand: true, sound: false })
      }

      await r.at(30 * FRAME + 500)

      // The sound written ahead of frame 0 is timed at 0 and 20 ms, and the sound written ahead of frame 1 opens at 40 ms, every later sound following
      // 20 ms apart up to the last frame's at 980 ms.
      expect({
        firstPicture: pictures[0].time,
        sounds: sounds.map(({ time }) => time),
      }).toEqual({
        firstPicture: 0,
        sounds: Array.from({ length: 48 }, (_, index) => 40 + index * 20),
      })
    })

    it('takes a sound that states no time written ahead of the lead-up\'s first picture for lead-up, the run opening at the first live picture', async () => {
      const r = leadUpRig()
      const pictures = r.view().handed
      const sounds = r.view('audio').handed

      r.stream().write(tierStreamInitialization())

      for (let index = 0; index < 90; index++) {
        r.stream().write(soundAlone(index))
        frames(r.stream(), index, index + 1, {
          clock: clockFor(90),
          inBand: true,
          sound: false,
        })
      }

      await live(r, 90, 120, {
        clock: clockFor(90),
      })

      const [first] = pictures

      expect({
        ahead: first.timestamp - r.tier.context.clock.timestamp('video', first.at),
        firstPicture: first.time,
        firstSound: sounds[0].time,
        soundsBefore: sounds.filter(({ time }) => time < 3000).length,
      }).toEqual({
        ahead: 0,
        firstPicture: 3000,
        firstSound: 3000,
        soundsBefore: 0,
      })
    })

    it('sends a sound that states no time arriving the window\'s length or more after the stream\'s first sample, ahead of any picture', async () => {
      const r = leadUpRig()
      const sounds = r.view('audio').handed
      let picturesFrom = 0

      r.stream().write(tierStreamInitialization())

      // A fragment of one sound every 20 ms for 12 seconds, each timed at the moment it is written from the row's start, which means a sound's time is
      // the moment it arrived.
      for (let index = 0; index < 600; index++) {
        await r.at(index * 20)
        r.stream().write(fragment({ soundAt: index * 20, sounds: 1 }))
      }

      // The frames whose times follow the last sound's, each written with its sound at its own moment from 12 seconds on.
      await live(r, 360, 390, {
        during: (index) => {
          if (index === 360) {
            picturesFrom = performance.now()
          }
        },
        first: 12000,
      })

      expect(sounds.map(({ time }) => time)).toEqual(Array.from({ length: 150 }, (_, index) => 10000 + index * 20))
      expect(sounds[0].at).toBeLessThan(picturesFrom)
    })
  })

  describe('its problems', () => {
    // The failure a session's packet consumer throws as it is sent a picture.
    const SEND_FAILURE = new Error('The session\'s socket failed.')

    it.each([
      {
        fields: { sensorUUID: TIERS.sensorUUID, tierId: 1 },
        kind: 'stream-fault',
        level: 'warning',
        // A viewer opens on a keyframe read as a second long at a rate past twice the tier's peak, the camera given strict.
        raise: async ({ at, stream, view }: Rig): Promise<void> => {
          view()
          stream().write(tierStreamInitialization())
          stream().write(fragment({
            keyframe: true,
            octets: 625000,
            pictures: [100],
          }))
          await at(50)
          view()
          await at(60)
        },
        site: 'a strict stretch past twice the peak',
        strict: true,
      },
      {
        fields: { sensorUUID: TIERS.sensorUUID, tierId: 1 },
        kind: 'plugin-failure',
        level: 'warning',
        // A start that never settles, withdrawn at its bound.
        raise: async ({ at, delegate, view }: Rig): Promise<void> => {
          fakeTimeoutSignals()
          pendingStart(delegate)
          view()
          await at(30000)
        },
        site: 'a start its bound withdraws',
        strict: false,
      },
      {
        fields: { error: SEND_FAILURE, sensorUUID: TIERS.sensorUUID, tierId: 1 },
        kind: 'library-failure',
        level: 'error',
        // A session's packet consumer that throws at the first picture it is sent, taken off.
        raise: async ({ at, stream, table, tier }: Rig): Promise<void> => {
          table.join(tier, scriptedHolder(), buildEmitterConnection(), ['video'], () => ({
            capacity: Number.POSITIVE_INFINITY,
            free: Number.POSITIVE_INFINITY,
            send: (): boolean => {
              throw SEND_FAILURE
            },
          }))
          stream().write(tierStreamInitialization())
          stream().write(fragment({
            keyframe: true,
            pictures: [100 / 3],
          }))
          await at(100)
        },
        site: 'a consumer taken off as its send throws',
        strict: false,
      },
    ])('raises one problem of its kind and level with the demand\'s fields for $site', async ({ fields, kind, level, raise, strict }) => {
      const { problems, reporter } = problemsOf()

      await raise(rig(scriptedTierDelegate(), { ...TIERS, strict }, reporter))

      // Each problem is read whole, its sentence's wording aside, and a field it gains or loses is read too.
      expect(problems).toEqual([
        {
          ...fields,
          accessoryUUID: expect.any(String),
          kind,
          level,
          sentence: expect.any(String),
        },
      ])
    })
  })
})

describe('a flushed start burst', () => {
  async function delaysFlushed(arrivals: readonly (readonly [number, number] | null)[]): Promise<number[]> {
    const { at, stream, view } = rig()
    const { releases } = view()
    const arrived: number[] = []
    let decoded = 0
    let moment = 0

    stream().flushStartBurst()
    stream().write(tierStreamInitialization())

    for (const arrival of arrivals) {
      if (arrival === null) {
        stream().write(tierStreamInitialization())
        decoded = 0
        continue
      }

      const [time, length] = arrival

      moment = time
      await at(moment)
      stream().write(fragment({
        keyframe: decoded === 0,
        pictureAt: decoded,
        pictures: [length],
      }))
      arrived.push(moment)
      decoded += length
    }

    await at(moment + 1000)

    expect(releases).toHaveLength(arrived.length)

    return releases.map(({ at: released }, index) => released - arrived[index])
  }

  it('sends a pile at once, and the picture after it at its arrival', async () => {
    expect(await delaysFlushed([
      ...Array.from({ length: 15 }, (_, index): [number, number] => [index, 100]),
      [114, 100],
    ])).toEqual(Array.from({ length: 16 }).fill(0))
  })

  it('ends the burst at the first picture arriving late, and paces the pictures after it on the rule', async () => {
    expect(await delaysFlushed([
      [0, 100],
      [10, 100],
      [20, 100],
      [320, 100],
      [400, 100],
    ])).toEqual([0, 0, 0, 0, 20])
  })

  it('sends the pile of each run at once, an initialization segment opening a new one', async () => {
    expect(await delaysFlushed([
      [0, 100],
      [10, 100],
      null,
      [1000, 100],
      [1010, 100],
      [1020, 100],
    ])).toEqual([0, 0, 0, 0, 0])
  })
})
