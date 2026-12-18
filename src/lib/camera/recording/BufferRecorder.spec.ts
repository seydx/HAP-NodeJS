import type { FrameOptions, ScriptedTierDelegate } from '../../../test-utils/cameraFixtures.js'
import type { SampleFixture } from '../../../test-utils/mp4Fixtures.js'
import type {
  CameraBufferRecordingOptions,
  CameraControllerServiceMap,
  CameraRecordingEnd,
  CameraRecordingStart,
  CameraRecordingTierIds,
} from '../../controller/index.js'
import type { AccessoryInformation } from '../../definitions/index.js'
import type { TierBuffer } from '../buffer/CameraBuffer.js'
import type { CameraProblem } from '../diagnostics/problems.js'
import type { Mp4Sample } from '../mp4/mp4Boxes.js'
import type { RecordingPacket } from '../RecordingManagement.js'
import type { CameraAudioTier, TierStream } from '../StreamingOptions.js'
import type { TierTable } from '../TierTable.js'
import type { BufferRecorder, LevelPacket, RecorderPacket, RecordingAdmission } from './BufferRecorder.js'
import type { ServedRecording, ServedRecordings } from './ServedRecording.js'

import { Buffer } from 'node:buffer'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { getEventListeners } from 'node:events'

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import {
  bufferCamera,
  disposedOf,
  endedOf,
  endsOf,
  FIRST_VIDEO_SENSOR,
  FRAME_TICKS,
  frames,
  handPublishedContext,
  keptRunning,
  pendingStart,
  recordingUses,
  SECOND_VIDEO_SENSOR,
  SOUND_TICKS,
  streamsOf,
  UNREAD_SOUND,
} from '../../../test-utils/cameraFixtures.js'
import { DataStreamClient } from '../../../test-utils/dataStreamClient.js'
import { captureDebugEvents } from '../../../test-utils/engineDebug.js'
import {
  prft,
  sampleFragment,
  soundSample,
  TIER_STREAM_PARAMETER_SETS,
  TIER_STREAM_PICTURE,
  TIER_STREAM_SOUND,
  tierPicture,
  tierStreamFragment,
  tierStreamInitialization,
} from '../../../test-utils/mp4Fixtures.js'
import { problemsOf } from '../../../test-utils/reporterFixtures.js'
import { fakeTimeoutSignals, settle } from '../../../test-utils/settle.js'
import { Characteristic } from '../../Characteristic.js'
import { CameraController, DoorbellController } from '../../controller/index.js'
import { HDSProtocolError, HDSProtocolSpecificErrorReason, HDSStatus, Protocols, Topics } from '../../datastream/index.js'
import { Service } from '../../Service.js'
import { ntpTime } from '../../util/ntp.js'
import * as uuid from '../../util/uuid.js'
import { cameraProblemsChannel } from '../diagnostics/problems.js'
import { readTrackBoxEntryBytes, readTrackBoxes, readTrackBoxParameterSets, readTrackSamples, walkBoxes } from '../mp4/mp4Boxes.js'
import { SERVED_RECORDINGS_CEILING } from './ServedRecording.js'

// The recorded sensor as the camera names it.
const SENSOR_UUID = FIRST_VIDEO_SENSOR.uuid.toLowerCase()

interface Rig {
  readonly camera: CameraController
  readonly delegate: ScriptedTierDelegate
  readonly recorder: BufferRecorder
  // The camera's services, as its construction answered them.
  readonly services: CameraControllerServiceMap
  // The camera's accessory, its own among the row's cameras, and the problems heard on its channel.
  readonly accessoryUUID: string
  readonly alerts: CameraProblem[]
  readonly starts: CameraRecordingStart[]
  readonly ends: CameraRecordingEnd[]
  // Writes Recording Active, which with HomeKit Camera Active on decides whether recording is allowed.
  allow: (allowed: boolean) => void
  // The stream the latest demand handed out, and the served tier's buffer, read through the sensor's tier table while the camera has one.
  stream: () => TierStream
  buffer: () => TierBuffer | undefined
}

interface Reading {
  readonly packets: RecordingPacket[]
  done: boolean
  // What the recording's iterable threw as it ended, absent for one that ended without: the close naming a reason of an end the recorder made before
  // any media segment went.
  thrown?: unknown
}

// One segment as the box readers read it back: each track's samples with their decode times.
interface ReadSegment {
  readonly video: Mp4Sample[]
  readonly audio: Mp4Sample[]
}

// Every camera a row made, removed after it. No hold, clock or recording outlives its row.
const cameras: CameraController[] = []

afterEach(() => {
  for (const camera of cameras.splice(0)) {
    camera.handleControllerRemoved()
  }

  vi.restoreAllMocks()
  vi.useRealTimers()
})

/* The fixture's two-sensor camera with the camera capabilities block, recording from its camera buffer the tiers of its first video sensor given by
 * their ids, each other tier viewed alone, its best tier alone unless the row names others or null for every tier, those the row lists as on demand
 * stating recordOnDemand, with the shouldRecord given, that sensor's audio stating the source given or none, its streaming delegate a script, configured, handed a
 * published context of an accessory of its own, whose problems it reads, and its recording allowed unless the row says otherwise. Given a prebuffer, it
 * records each tier that states no recordOnDemand buffered at that prebuffer, held while recording is allowed. Given none, it states a prebuffer of false
 * and records every tier on demand, its best tier marked keepRunning unless the row stops it: a running tier whose buffer spans nothing, held while
 * streaming is allowed, which serves each recording at once from its latest keyframe with no lead-up.
 */
function rig({ allowed = true, audio = true, kept = true, onDemand = [], prebuffer, shouldRecord, source, tierIds = [1] }: {
  allowed?: boolean
  audio?: boolean
  kept?: boolean
  onDemand?: readonly number[]
  prebuffer?: number
  shouldRecord?: CameraBufferRecordingOptions['shouldRecord']
  source?: CameraAudioTier['source']
  tierIds?: CameraRecordingTierIds | null
} = {}): Rig {
  const { delegate, options, stream } = bufferCamera({
    prebuffer: prebuffer ?? false,
    shouldRecord,
  })
  const [recordedSensor] = options.cameraCapabilities.videoSensors

  recordedSensor.audio = { ...recordedSensor.audio, source }

  if (tierIds !== null) {
    recordedSensor.tiers = recordingUses(tierIds, onDemand)
  }

  if ((prebuffer === undefined) && kept) {
    recordedSensor.tiers = recordedSensor.tiers.map(tier => keptRunning(tier, tier.id === 1))
  }

  const camera = new CameraController(options)
  const accessoryUUID = uuid.generate(`buffer recorder spec camera ${cameras.length}`)
  const { problems: alerts } = problemsOf(accessoryUUID)
  const starts: CameraRecordingStart[] = []
  const ends: CameraRecordingEnd[] = []

  cameras.push(camera)

  const services = camera.constructServices()

  camera.configureServices()
  handPublishedContext(camera, undefined, accessoryUUID)
  camera.on('recording-started', start => starts.push(start))
  camera.on('recording-ended', end => ends.push(end))

  const management = camera.recordingManagement!
  // A plugin's update of Active, which the policy reads at once.
  const allow = (value: boolean): void => {
    management.recordingManagementService.getCharacteristic(Characteristic.Active).updateValue(value
      ? Characteristic.Active.ACTIVE
      : Characteristic.Active.INACTIVE)
  }

  management.recordingManagementService.getCharacteristic(Characteristic.RecordingAudioActive).updateValue(audio)

  if (allowed) {
    allow(true)
  }

  return {
    accessoryUUID,
    alerts,
    allow,
    // @ts-expect-error: private access
    buffer: () => (management.delegate as BufferRecorder).options.tierTable(SENSOR_UUID)?.videoTiers.get(1)?.buffer,
    camera,
    delegate,
    ends,
    recorder: management.delegate as BufferRecorder,
    services,
    starts,
    stream,
  }
}

// Starts a stream with its initialization segment.
function initialize(stream: TierStream, options: { parameterSets?: readonly Buffer[], sound?: boolean } = {}): void {
  stream.write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS, ...options }))
}

// A rig as the options given make it, by default buffered at a prebuffer of a second, whose recorded tier's buffer is ready, its stream
// started and a second and a half of its frames written.
function ready(options: Parameters<typeof rig>[0] = {}): Rig {
  const made = rig({ prebuffer: 1000, ...options })

  initialize(made.stream())
  frames(made.stream(), 0, 45)

  return made
}

// A hub's recording open of the stream given, its request ID answered.
function openRecording(client: DataStreamClient, streamId: number): number {
  return client.request(Protocols.DATA_SEND, Topics.OPEN, {
    reason: 'motion',
    streamId,
    target: 'controller',
    type: 'ipcamera.recording',
  })
}

// The initialization segment a stream starts with, one track's timescale restated: the field after the two times of its media header, which the fixture
// writes at 32 bits each.
function retimed(handler: 'soun' | 'vide', timescale: number): Buffer {
  const data = tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS })
  const moov = walkBoxes(data).boxes.find(({ type }) => type === 'moov')!
  const { trak } = readTrackBoxes(data, moov).find(({ track }) => track.handler === handler)!
  const mdia = walkBoxes(data, trak.payload, trak.end).boxes.find(({ type }) => type === 'mdia')!
  const mdhd = walkBoxes(data, mdia.payload, mdia.end).boxes.find(({ type }) => type === 'mdhd')!

  data.writeUInt32BE(timescale, mdhd.payload + 12)

  return data
}

// The initialization segment a stream starts with, its picture's size restated and its hvcC kept: the width and height of its visual sample entry, which
// stand 24 octets into the entry's fields, after its header.
function resized(width: number, height: number): Buffer {
  const data = tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS })
  const moov = walkBoxes(data).boxes.find(({ type }) => type === 'moov')!
  const entry = readTrackBoxEntryBytes(data, readTrackBoxes(data, moov).find(({ track }) => track.handler === 'vide')!)!

  entry.writeUInt16BE(width, 8 + 24)
  entry.writeUInt16BE(height, 8 + 26)

  return data
}

// Reads a recording's packets as they come, in the background, until it ends, keeping what its iterable throws as it ends.
function read(recording: AsyncIterable<RecordingPacket>): Reading {
  const reading: Reading = { done: false, packets: [] }

  void (async () => {
    try {
      for await (const packet of recording) {
        reading.packets.push(packet)
      }
    } catch (error) {
      reading.thrown = error
    }

    reading.done = true
  })()

  return reading
}

// A segment's samples of each track, read back by the library's box readers.
function segmentOf(data: Buffer): ReadSegment {
  const moof = walkBoxes(data).boxes.find(({ type }) => type === 'moof')!

  return {
    audio: readTrackSamples(data, moof, { limit: 4096, trackId: 2 }).samples,
    video: readTrackSamples(data, moof, { limit: 4096, trackId: 1 }).samples,
  }
}

// The media segments of a recording's packets: each packet after the initialization segment that is not the end marker.
function segmentsOf(reading: Reading): ReadSegment[] {
  return reading.packets.slice(1).filter(({ data }) => data.length > 1).map(({ data }) => segmentOf(data))
}

// The handler of each track a recording's initialization segment declares, in its order.
function handlersOf(reading: Reading): string[] {
  const [initialization] = reading.packets
  const moov = walkBoxes(initialization.data).boxes.find(({ type }) => type === 'moov')!

  return readTrackBoxes(initialization.data, moov).map(({ track }) => track.handler)
}

// The camera's Recording Audio Active, on its recording management.
function recordingAudioActive({ camera }: Pick<Rig, 'camera'>): Characteristic {
  return camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.RecordingAudioActive)
}

// The reason of the close a recording's iterable threw as it ended, absent for one that ended without.
function closeOf({ thrown }: Reading): HDSProtocolSpecificErrorReason | undefined {
  return (thrown instanceof HDSProtocolError)
    ? thrown.reason
    : undefined
}

// The end marker: one zero octet marked last.
const MARKER: RecordingPacket = {
  data: Buffer.alloc(1),
  isLast: true,
}

// The recorder's refusal of an open, the one it gives whatever it declined the open for.
const REFUSED = {
  admitted: false,
  reason: HDSProtocolSpecificErrorReason.BUSY,
}

// The octets of a picture that a recording's queue fills with quickly while each tier's buffer stays under its own ceiling: a second of a tier's pictures
// makes a 9 MB segment of the recording or fragment of a level, under the segment cap, and what a buffer holds at most, its prebuffer and a segment in
// progress, stands under the 27.5 MB a buffer at a prebuffer of a second holds.
const HEAVY = 300000

// The error a call throws, or undefined for a call that returns.
function thrownBy(call: () => unknown): unknown {
  try {
    call()
  } catch (error) {
    return error
  }

  return undefined
}

// The cause each recording-timed-out problem of a rig's camera names, read once its kind narrows it, in the order raised.
function timedOut({ alerts }: Rig): (string | undefined)[] {
  return alerts.flatMap(problem => (problem.kind === 'recording-timed-out')
    ? [problem.cause]
    : [])
}

describe('bufferRecorder', () => {
  describe('an open', () => {
    it('refuses as busy an open on an empty buffer, a part-filled one and a tier that carries its parameter sets nowhere, each with one alert, the last '
      + 'after its tier\'s stream fault, and serves one on a ready buffer', async () => {
      const filling = rig({ prebuffer: 2000 })
      const empty = filling.recorder.admit(1)

      initialize(filling.stream())
      frames(filling.stream(), 0, 45)

      const partFilled = filling.recorder.admit(2)
      const bare = rig({ prebuffer: 1000 })

      initialize(bare.stream(), { parameterSets: [] })
      frames(bare.stream(), 0, 45)

      const nowhere = bare.recorder.admit(3)

      await settle()

      expect([empty, partFilled, nowhere]).toEqual([REFUSED, REFUSED, REFUSED])

      // An acknowledgement or a close naming a refused open's stream tells of nothing.
      for (const [{ recorder }, streamId] of [
        [filling, 1],
        [filling, 2],
        [bare, 3],
      ] as const) {
        recorder.acknowledgeStream(streamId)
        recorder.closeRecordingStream(streamId, HDSProtocolSpecificErrorReason.NORMAL)
        recorder.closeRecordingStream(streamId, HDSProtocolSpecificErrorReason.CANCELLED)
      }

      const tierName = `the video tier 1 of the video sensor "${FIRST_VIDEO_SENSOR.uuid.toLowerCase()}"`

      expect([
        ...filling.alerts,
        ...bare.alerts,
      ].map(({ cause, kind, sentence, tierId }: Partial<Record<string, unknown>>) => ({ cause, kind, sentence, tierId }))).toEqual([
        {
          cause: 'buffer-filling',
          kind: 'recording-declined',
          sentence: `HAP-NodeJS declined a hub's recording of ${tierName}, because its camera buffer does not yet hold the prebuffer of 2000 milliseconds.`,
          tierId: 1,
        },
        {
          cause: 'buffer-filling',
          kind: 'recording-declined',
          sentence: `HAP-NodeJS declined a hub's recording of ${tierName}, because its camera buffer does not yet hold the prebuffer of 2000 milliseconds.`,
          tierId: 1,
        },
        {
          cause: undefined,
          kind: 'stream-fault',
          sentence: `The stream of ${tierName} carries a keyframe without its video, sequence and picture parameter sets, in its sample or its `
            + 'initialization segment, which a viewer needs to decode it, and the keyframe is sent as it stands.',
          tierId: 1,
        },
        {
          cause: 'undecodable-keyframe',
          kind: 'recording-declined',
          sentence: `HAP-NodeJS declined a hub's recording of ${tierName}, because its stream carries a keyframe without its video, sequence and picture `
            + 'parameter sets, in its sample or its initialization segment.',
          tierId: 1,
        },
      ])
      expect([
        filling.starts,
        filling.ends,
        bare.starts,
        bare.ends,
      ]).toEqual([[], [], [], []])

      // The part-filled buffer holds its prebuffer once its newest picture stands two seconds past its first keyframe.
      frames(filling.stream(), 45, 61)

      const served = read(filling.recorder.handleRecordingStreamRequest(4))

      await settle()

      expect(served.packets.length).toBeGreaterThan(0)
      expect(served.packets[0].isLast).toBe(false)
      expect(filling.starts).toEqual([
        {
          sensorUUID: FIRST_VIDEO_SENSOR.uuid.toLowerCase(),
          streamId: 4,
          tierIds: [1],
        },
      ])
    })

    it('names a prebuffer of one millisecond in the singular in the alert of an open it refuses on an empty buffer', async () => {
      const filling = rig({ prebuffer: 1 })

      expect(filling.recorder.admit(1)).toEqual(REFUSED)

      await settle()

      expect(filling.alerts.map(({ kind, sentence }: Partial<Record<string, unknown>>) => ({ kind, sentence }))).toEqual([
        {
          kind: 'recording-declined',
          sentence: `HAP-NodeJS declined a hub's recording of the video tier 1 of the video sensor "${FIRST_VIDEO_SENSOR.uuid.toLowerCase()}", because its `
            + 'camera buffer does not yet hold the prebuffer of 1 millisecond.',
        },
      ])
    })

    it('refuses as busy an open on a tier whose description holds the sequence and picture parameter sets alone and whose keyframes carry none, with one '
      + 'alert naming a keyframe without its parameter sets, after its tier\'s stream fault', async () => {
      const partial = rig({ prebuffer: 1000 })
      const [, ...described] = TIER_STREAM_PARAMETER_SETS

      initialize(partial.stream(), { parameterSets: described })
      frames(partial.stream(), 0, 45)

      const refused = partial.recorder.admit(1)

      await settle()

      expect(refused).toEqual(REFUSED)
      expect(partial.alerts.map(({ kind, sentence, tierId }: Partial<Record<string, unknown>>) => ({ kind, sentence, tierId }))).toEqual([
        {
          kind: 'stream-fault',
          sentence: `The stream of the video tier 1 of the video sensor "${SENSOR_UUID}" carries a keyframe without its video, sequence and picture `
            + 'parameter sets, in its sample or its initialization segment, which a viewer needs to decode it, and the keyframe is sent as it stands.',
          tierId: 1,
        },
        {
          kind: 'recording-declined',
          sentence: `HAP-NodeJS declined a hub's recording of the video tier 1 of the video sensor "${SENSOR_UUID}", because its stream carries a keyframe `
            + 'without its video, sequence and picture parameter sets, in its sample or its initialization segment.',
          tierId: 1,
        },
      ])
      expect([partial.starts, partial.ends]).toEqual([[], []])
    })

    it('refuses as busy an open of a camera out of service, raising no alert and telling of no recording, though its buffer filled while it was in '
      + 'service', async () => {
      const out = rig({ prebuffer: 1000 })

      initialize(out.stream())
      frames(out.stream(), 0, 45)

      // The camera's accessory is unpublished, and its context reads not published.
      out.camera.handleAccessoryContext({
        accessoryInformation: new Service.AccessoryInformation() as AccessoryInformation,
        accessoryUUID: out.accessoryUUID,
        published: false,
        username: undefined,
      })

      const refused = out.recorder.admit(1)

      await settle()

      expect(refused).toEqual(REFUSED)
      expect([
        out.alerts,
        out.starts,
        out.ends,
      ]).toEqual([[], [], []])
    })

    describe('its shouldRecord', () => {
      // The recorded tier as the recorder's sentences name it.
      const TIER = `the video tier 1 of the video sensor "${SENSOR_UUID}"`

      // A camera whose shouldRecord is the one given, its recorded tier's buffer ready.
      function asking(shouldRecord: CameraBufferRecordingOptions['shouldRecord']): Rig {
        return ready({ shouldRecord })
      }

      // Opens a recording of each stream given and closes it at once. The next open finds none open.
      function openEach(asked: Rig, streamIds: readonly number[]): void {
        for (const streamId of streamIds) {
          read(asked.recorder.handleRecordingStreamRequest(streamId))
          asked.recorder.closeRecordingStream(streamId, HDSProtocolSpecificErrorReason.NORMAL)
        }
      }

      // The first line of each error logged, a failure's stack left out.
      function errorLines(error: { mock: { calls: unknown[][] } }): string[] {
        return error.mock.calls.map(([line]) => String(line).split('\n')[0])
      }

      // Each problem the camera reported, its sentence's first line alone, a failure's stack left out.
      function firstLines(problems: readonly CameraProblem[]): CameraProblem[] {
        return problems.map(problem => ({ ...problem, sentence: problem.sentence.split('\n')[0] }))
      }

      it('refuses as busy an open it answers false, raising no alert and telling of no recording, and serves one it answers true, handed what '
        + 'recording-started then carries', async () => {
        const answers = [false, true]
        const shouldRecord = vi.fn<(start: CameraRecordingStart) => boolean>(() => answers.shift()!)
        const asked = asking(shouldRecord)
        const refused = asked.recorder.admit(1)
        const served = read(asked.recorder.handleRecordingStreamRequest(2))

        await settle()

        expect(refused).toEqual(REFUSED)
        expect(served.packets[0].isLast).toBe(false)
        expect(asked.alerts).toEqual([])
        expect(asked.starts).toEqual([
          {
            sensorUUID: SENSOR_UUID,
            streamId: 2,
            tierIds: [1],
          },
        ])
        expect(asked.ends).toEqual([])
        expect(shouldRecord.mock.calls).toEqual([
          [
            {
              sensorUUID: SENSOR_UUID,
              streamId: 1,
              tierIds: [1],
            },
          ],
          [asked.starts[0]],
        ])
      })

      it('records an open it answers with something other than true, false or an AbortSignal, undefined, a string, an AbortController and a promise '
        + 'resolved or rejected alike, reporting that answer once and a rejection once it settles', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
        const failure = new Error('The plugin\'s answer failed.')
        const answers: (() => unknown)[] = [
          () => undefined,
          () => 'no',
          () => new AbortController(),
          async () => false,
          async () => {
            throw failure
          },
        ]
        const asked = asking(() => answers.shift()!() as boolean)

        openEach(asked, [1, 2, 3, 4, 5])
        await settle()

        expect(asked.starts.map(({ streamId }) => streamId)).toEqual([1, 2, 3, 4, 5])
        expect(errorLines(error)).toEqual([])
        expect(firstLines(asked.alerts)).toEqual([
          {
            accessoryUUID: asked.accessoryUUID,
            kind: 'plugin-failure',
            level: 'error',
            sensorUUID: SENSOR_UUID,
            sentence: `The shouldRecord function answered a recording of ${TIER} with something other than true, false or an AbortSignal, and HAP-NodeJS `
              + 'records it.',
            tierIds: [1],
          },
          {
            accessoryUUID: asked.accessoryUUID,
            error: failure,
            kind: 'plugin-failure',
            level: 'error',
            sensorUUID: SENSOR_UUID,
            sentence: `The shouldRecord function failed for a recording of ${TIER}, and HAP-NodeJS records it: Error: The plugin's answer failed.`,
            tierIds: [1],
          },
        ])
      })

      it('refuses as busy an open it answers with a signal already aborted, raising no alert, telling of no recording, starting no stream of a tier on '
        + 'demand and leaving no listener on the signal, its debug event naming the signal', async () => {
        const events = captureDebugEvents('HAP-NodeJS:Camera:BufferRecorder')
        const event = new AbortController()

        event.abort()

        const asked = rig({
          kept: false,
          shouldRecord: () => event.signal,
        })
        const refused = asked.recorder.admit(1)

        await settle()

        expect([
          refused,
          asked.alerts,
          [asked.starts, asked.ends],
          streamsOf(asked.delegate).length,
          getEventListeners(event.signal, 'abort').length,
          events.filter(({ kind }) => kind === 'recording-refused').map(({ cause }) => cause),
        ]).toEqual([
          REFUSED,
          [],
          [[], []],
          0,
          0,
          ['the plugin\'s shouldRecord answered a signal already aborted'],
        ])
      })

      it('leaves no listener on a signal for an open refused on a buffer not ready, which asks the plugin for none, one refused as its call '
        + 'stopped the recorder, and one admitted and never served', async () => {
        const [unready, stopped, unserved] = [
          new AbortController(),
          new AbortController(),
          new AbortController(),
        ]
        const askedUnready = vi.fn(() => unready.signal)
        const filling = rig({
          prebuffer: 2000,
          shouldRecord: askedUnready,
        })
        const stopping: Rig = asking(() => {
          stopping.camera.updateSourceState('away')

          return stopped.signal
        })
        const admitting = asking(() => unserved.signal)
        const refusals = [
          filling.recorder.admit(1),
          stopping.recorder.admit(2),
        ]
        const admitted = admitting.recorder.admit(3)

        await settle()

        expect([
          refusals,
          admitted,
          [unready, stopped, unserved].map(({ signal }) => getEventListeners(signal, 'abort').length),
          [filling, stopping, admitting].flatMap(({ starts }) => starts),
          askedUnready.mock.calls.length,
        ]).toEqual([
          [REFUSED, REFUSED],
          expect.objectContaining({ admitted: true }),
          [0, 0, 0],
          [],
          0,
        ])
      })

      it('names the recorder\'s stop as the cause of its refusal of an open whose call stopped the recorder and answered a signal already aborted',
        async () => {
          const events = captureDebugEvents('HAP-NodeJS:Camera:BufferRecorder')
          const event = new AbortController()

          event.abort()

          const stopping: Rig = asking(() => {
            stopping.camera.updateSourceState('away')

            return event.signal
          })

          expect([
            stopping.recorder.admit(1),
            events.filter(({ kind }) => kind === 'recording-refused').map(({ cause }) => cause),
          ]).toEqual([
            REFUSED,
            ['the recorder stopped during the plugin\'s shouldRecord'],
          ])
        })

      it('asks its shouldRecord again at the hub\'s next open once a signal it answered has ended the recording, the same signal declining that open',
        async () => {
          const event = new AbortController()
          const shouldRecord = vi.fn<(start: CameraRecordingStart) => AbortSignal>(() => event.signal)
          const asked = asking(shouldRecord)
          const reading = read(asked.recorder.handleRecordingStreamRequest(1))

          await settle()
          event.abort()
          await settle()

          const next = asked.recorder.admit(2)

          expect([
            asked.ends.map(({ outcome }) => outcome),
            reading.done,
            next,
            shouldRecord.mock.calls.map(([{ streamId }]) => streamId),
          ]).toEqual([
            ['aborted'],
            true,
            REFUSED,
            [1, 2],
          ])
        })

      it('takes true, false, a signal and the platform\'s composed signals as its answer at compile time, and refuses an AbortController or a promise',
        () => {
          const answers: CameraBufferRecordingOptions['shouldRecord'][] = [
            () => true,
            () => false,
            () => new AbortController().signal,
            () => AbortSignal.timeout(120000),
            () => AbortSignal.any([new AbortController().signal]),
            // @ts-expect-error: an AbortController is not its signal.
            () => new AbortController(),
            // @ts-expect-error: a promise is not an answer on the spot.
            async () => true,
          ]

          expect(answers.every(answer => typeof answer === 'function')).toBe(true)
        })

      it('records an open whose answer throws, reporting the throw at each open', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
        const failure = new Error('The plugin\'s shouldRecord failed.')
        const asked = asking(() => {
          throw failure
        })
        const reported = {
          accessoryUUID: asked.accessoryUUID,
          error: failure,
          kind: 'plugin-failure',
          level: 'error',
          sensorUUID: SENSOR_UUID,
          sentence: `The shouldRecord function failed for a recording of ${TIER}, and HAP-NodeJS records it: Error: The plugin's shouldRecord failed.`,
          tierIds: [1],
        }

        openEach(asked, [1, 2])
        await settle()

        expect(asked.starts.map(({ streamId }) => streamId)).toEqual([1, 2])
        expect(firstLines(asked.alerts)).toEqual([reported, reported])
        expect(error).not.toHaveBeenCalled()
      })

      // The recordings' places the recorded tier's buffer holds, each carrying its stream ID, read before an open and as its admission returns, since a
      // recording takes its place in its serving turn, and the camera leaving service gives up places of its own. A row reads only a place that stands
      // after the open and not before it. A camera removed holds no buffer, which means it holds no place.
      function placesOf(asked: Rig): () => readonly unknown[] {
        // @ts-expect-error: private access
        return () => (asked.buffer()?.places as object[] | undefined ?? []).filter(place => 'streamId' in place)
      }

      // An open of stream 1 asked of a camera whose shouldRecord runs the call given and answers true, read as its admission, the places it took and how
      // many times the plugin was asked.
      function askedThrough(call: (asked: Rig) => void): { asked: Rig, admission: unknown, called: number, taken: readonly unknown[] } {
        const shouldRecord = vi.fn<(start: CameraRecordingStart) => boolean>()
        const asked = asking(shouldRecord)
        const places = placesOf(asked)
        const before = places()

        shouldRecord.mockImplementation(() => {
          call(asked)

          return true
        })

        const admission = asked.recorder.admit(1)
        const taken = places().filter(place => !before.includes(place))

        return {
          admission,
          asked,
          called: shouldRecord.mock.calls.length,
          taken,
        }
      }

      it.each([
        {
          leave: (asked: Rig): void => asked.camera.updateSourceState('away'),
          leaving: 'states the camera\'s source away',
        },
        {
          leave: (asked: Rig): void => asked.camera.handleAccessoryContext({
            accessoryInformation: new Service.AccessoryInformation() as AccessoryInformation,
            accessoryUUID: asked.accessoryUUID,
            published: false,
            username: undefined,
          }),
          leaving: 'unpublishes the camera\'s accessory',
        },
      ])('refuses as busy an open whose shouldRecord $leaving and answers true, raising no alert, telling of no recording and taking no place on its tier',
        async ({ leave }) => {
          const { admission, asked, called, taken } = askedThrough(leave)

          await settle()

          expect(called).toBe(1)
          expect(taken).toEqual([])
          expect(admission).toEqual(REFUSED)
          expect([
            asked.alerts,
            asked.starts,
            asked.ends,
          ]).toEqual([[], [], []])
        })

      it('refuses as busy an open whose shouldRecord states the camera\'s source away and then available and answers true, telling of no recording, taking '
        + 'no place on its tier and raising the recorded tier again', async () => {
        // How many demands of the recorded tier the call's leave and return raised.
        const raisedAgain: number[] = []
        const { admission, asked, taken } = askedThrough(({ camera, delegate }) => {
          const raised = streamsOf(delegate, 1).length

          camera.updateSourceState('away')
          camera.updateSourceState('available')
          raisedAgain.push(streamsOf(delegate, 1).length - raised)
        })

        await settle()

        expect(admission).toEqual(REFUSED)
        expect(taken).toEqual([])
        expect([asked.starts, asked.ends]).toEqual([[], []])
        expect(raisedAgain).toEqual([1])
      })

      it('refuses as busy an open whose shouldRecord turns recording off and answers true, telling of no recording and taking no place on its tier',
        async () => {
          const { admission, asked, taken } = askedThrough(turned => turned.allow(false))

          await settle()

          expect(admission).toEqual(REFUSED)
          expect(taken).toEqual([])
          expect([asked.starts, asked.ends]).toEqual([[], []])
        })

      it.each([
        { call: 'handleFactoryReset' as const },
        { call: 'handleControllerRemoved' as const },
      ])('refuses as busy an open whose shouldRecord calls the camera\'s $call and answers true, telling of no recording', async ({ call }) => {
        const { admission, asked } = askedThrough(reset => reset.camera[call]())

        await settle()

        expect(admission).toEqual(REFUSED)
        expect([asked.starts, asked.ends]).toEqual([[], []])
      })

      it('admits and serves an open after the recorder stopped outside any call, its source stated away and then available', async () => {
        const asked = asking(() => true)

        asked.camera.updateSourceState('away')
        asked.camera.updateSourceState('available')
        initialize(asked.stream())
        frames(asked.stream(), 0, 45)

        const admission = asked.recorder.admit(1)

        expect(admission).toEqual({
          admitted: true,
          closing: expect.any(Function),
          hubClosed: expect.any(Function),
          levelRefused: expect.any(Function),
          serve: expect.any(Function),
        })

        const served = read((admission as { serve: () => AsyncIterable<RecordingPacket> }).serve())

        await settle()

        expect(served.packets[0].isLast).toBe(false)
        expect(asked.starts).toEqual([
          {
            sensorUUID: SENSOR_UUID,
            streamId: 1,
            tierIds: [1],
          },
        ])
      })

      it('publishes one debug event naming its stream and its cause for each open it refuses, out of service, on a buffer not ready, answered false and '
        + 'stopped during its shouldRecord, and none for an open it admits', async () => {
        const events = captureDebugEvents('HAP-NodeJS:Camera:BufferRecorder')
        const away = rig({ prebuffer: 1000 })
        const filling = rig({ prebuffer: 2000 })
        const declining = asking(() => false)
        const { asked: stopped } = askedThrough(leaving => leaving.camera.updateSourceState('away'))
        const admitting = asking(() => true)

        away.camera.updateSourceState('away')
        away.recorder.admit(2)
        filling.recorder.admit(3)
        declining.recorder.admit(4)
        admitting.recorder.admit(5)

        expect(events).toEqual([
          {
            accessoryUUID: stopped.accessoryUUID,
            cause: 'the recorder stopped during the plugin\'s shouldRecord',
            kind: 'recording-refused',
            sentence: 'Refusing the recording of stream 1 as busy: the recorder stopped during the plugin\'s shouldRecord.',
            streamId: 1,
          },
          {
            accessoryUUID: away.accessoryUUID,
            cause: 'the camera is out of service',
            kind: 'recording-refused',
            sentence: 'Refusing the recording of stream 2 as busy: the camera is out of service.',
            streamId: 2,
          },
          {
            accessoryUUID: filling.accessoryUUID,
            cause: 'the camera buffer is not ready',
            kind: 'recording-refused',
            sentence: 'Refusing the recording of stream 3 as busy: the camera buffer is not ready.',
            streamId: 3,
          },
          {
            accessoryUUID: declining.accessoryUUID,
            cause: 'the plugin\'s shouldRecord declined it',
            kind: 'recording-refused',
            sentence: 'Refusing the recording of stream 4 as busy: the plugin\'s shouldRecord declined it.',
            streamId: 4,
          },
        ])
      })

      it('is asked nothing for an open of a camera out of service or on a buffer not ready, and once for an open of one in service on a ready buffer',
        async () => {
          const shouldRecord = vi.fn(() => true)
          const away = asking(shouldRecord)
          const filling = rig({ prebuffer: 2000, shouldRecord })
          const ready = asking(shouldRecord)

          away.camera.updateSourceState('away')

          const refusals = [
            away.recorder.admit(1),
            filling.recorder.admit(2),
          ]

          await settle()

          expect(refusals).toEqual([REFUSED, REFUSED])
          expect(shouldRecord).not.toHaveBeenCalled()
          expect([away.starts, filling.starts]).toEqual([[], []])

          ready.recorder.handleRecordingStreamRequest(3)

          expect(shouldRecord.mock.calls).toEqual([
            [ready.starts[0]],
          ])
        })
    })

    it.each([
      {
        declined: 'its source stated away',
        made: (): Rig => {
          const away = ready()

          away.camera.updateSourceState('away')

          return away
        },
        problems: [],
      },
      {
        declined: 'its buffer short of the prebuffer',
        made: (): Rig => rig({ prebuffer: 2000 }),
        problems: ['recording-declined'],
      },
      {
        declined: 'its shouldRecord answering false',
        made: (): Rig => ready({
          shouldRecord: () => false,
        }),
        problems: [],
      },
    ])('refuses a recording it declines, $declined, in the answer to the hub\'s open as busy, sending no data, holding no stream and telling of no '
      + 'recording', async ({ made, problems }) => {
      const { alerts, camera, ends, starts } = made()
      const client = await DataStreamClient.connect(camera.recordingManagement!.dataStreamManagement)
      const id = openRecording(client, 1)

      await settle()

      expect(client.answerTo(id)).toEqual({
        header: {
          id,
          protocol: Protocols.DATA_SEND,
          response: Topics.OPEN,
          status: HDSStatus.PROTOCOL_SPECIFIC_ERROR,
        },
        message: { status: HDSProtocolSpecificErrorReason.BUSY },
      })
      // @ts-expect-error: private access
      expect(camera.recordingManagement!.recordingStreams.size).toBe(0)
      expect(client.events(Protocols.DATA_SEND, Topics.DATA)).toEqual([])
      expect(alerts.map(({ kind }) => kind)).toEqual(problems)
      expect([starts, ends]).toEqual([[], []])
    })

    it('throws a busy refusal from handleRecordingStreamRequest for an open it refuses, telling of no recording, and answers the packets of an open it '
      + 'admits, its initialization segment first', async () => {
      const away = ready()
      const admitted = ready()

      away.camera.updateSourceState('away')

      const thrown = thrownBy(() => away.recorder.handleRecordingStreamRequest(1))
      const served = read(admitted.recorder.handleRecordingStreamRequest(2))

      await settle()

      expect(thrown).toBeInstanceOf(HDSProtocolError)
      expect((thrown as HDSProtocolError).reason).toBe(HDSProtocolSpecificErrorReason.BUSY)
      expect([away.starts, away.ends]).toEqual([[], []])
      expect(served.packets[0].isLast).toBe(false)
      expect(walkBoxes(served.packets[0].data).boxes.map(({ type }) => type)).toContain('moov')
      expect(admitted.starts).toEqual([
        {
          sensorUUID: SENSOR_UUID,
          streamId: 2,
          tierIds: [1],
        },
      ])
    })

    it('tells of no recording and takes no place for an open it admits whose answer finds its connection closing, and admits and serves the next open',
      async () => {
        const admitted = ready()
        // @ts-expect-error: private access
        const places = (): readonly unknown[] => admitted.buffer()!.places
        const before = places()
        const { dataStreamManagement } = admitted.camera.recordingManagement!
        const client = await DataStreamClient.connect(dataStreamManagement)
        const other = await DataStreamClient.connect(dataStreamManagement)

        dataStreamManagement.onEventMessage('test', 'shut', connection => connection.close())
        client.send(client.eventFrame('test', 'shut'), client.requestFrame(Protocols.DATA_SEND, Topics.OPEN, {
          reason: 'motion',
          streamId: 1,
          target: 'controller',
          type: 'ipcamera.recording',
        }))
        await settle()

        expect(admitted.starts).toEqual([])
        expect(places().filter(place => !before.includes(place))).toEqual([])

        const id = openRecording(other, 2)

        await settle()

        expect(other.answerTo(id)?.header.status).toBe(HDSStatus.SUCCESS)
        expect(admitted.starts.map(({ streamId }) => streamId)).toEqual([2])

        other.closeSocket()
        await settle()
      })

    it('writes the parameter sets of the recording\'s first keyframe into its initialization segment for a stream whose header holds none', async () => {
      const opened = rig()
      const { recorder } = opened
      const stream = opened.stream()

      initialize(stream, { parameterSets: [] })
      frames(stream, 0, 10, { inBand: true })

      const reading = read(recorder.handleRecordingStreamRequest(1))

      await settle()

      const [initialization] = reading.packets
      const moov = walkBoxes(initialization.data).boxes.find(({ type }) => type === 'moov')!
      const [video] = readTrackBoxes(initialization.data, moov)

      expect(readTrackBoxParameterSets(initialization.data, video, { lengthSize: 4, limit: 16384 })?.units).toEqual(TIER_STREAM_PARAMETER_SETS)
    })
  })

  describe('its segments', () => {
    it('cuts at the first keyframe 4 seconds from each opening, the segments held whole leaving at the open and each later one, on a stream whose sound '
      + 'is a frame behind, held at the end of the fragment holding its closing keyframe and sent at the end of the next, with the sound timed inside it '
      + 'that arrives after that keyframe', async () => {
      const opened = rig({ prebuffer: 5000 })
      const { recorder } = opened
      const stream = opened.stream()

      initialize(stream)
      frames(stream, 0, 166, { lag: 1 })

      const reading = read(recorder.handleRecordingStreamRequest(1))

      await settle()

      expect(segmentsOf(reading).length).toBe(1)

      frames(stream, 166, 240, { lag: 1 })
      await settle()

      expect(segmentsOf(reading).length).toBe(1)

      // The fragment of the keyframe of 8 seconds carries the sound of the frame before it, and the next fragment the sound timed at that keyframe.
      frames(stream, 240, 241, { lag: 1 })
      await settle()

      expect(segmentsOf(reading).length).toBe(1)

      frames(stream, 241, 242, { lag: 1 })
      await settle()

      const segments = segmentsOf(reading)

      expect(segments.map(({ audio, video }) => ({
        sounds: audio.length,
        soundTime: audio[0].decodeTime,
        syncs: video.flatMap(({ sync }, index) => sync
          ? [index]
          : []),
        times: [video[0].decodeTime, video.at(-1)!.decodeTime],
      }))).toEqual([
        {
          sounds: 200,
          soundTime: 0n,
          syncs: [0, 30, 60, 90],
          times: [0n, 119n * 3000n],
        },
        {
          sounds: 200,
          soundTime: 4n * 48000n,
          syncs: [0, 30, 60, 90],
          times: [120n * 3000n, 239n * 3000n],
        },
      ])
    })

    it('records the sound a stream delivers ahead of a keyframe and times at or after it in the segment that keyframe opens, as the buffer\'s walk reads it',
      async () => {
        const opened = rig()
        const { recorder } = opened
        const stream = opened.stream()

        // Each fragment carries its picture beside the sound timed inside the next picture's span: the sound at a keyframe's own time arrives a fragment
        // ahead of that keyframe.
        const leading = (from: number, to: number): void => {
          for (let index = from; index < to; index++) {
            const first = Math.ceil((index + 1) * 5 / 3)
            const last = Math.ceil((index + 2) * 5 / 3)

            stream.write(tierStreamFragment({
              picture: [
                tierPicture({ keyframe: index % 30 === 0 }),
              ],
              pictureTime: BigInt(index * FRAME_TICKS),
              sound: Array.from({ length: last - first }, () => soundSample(UNREAD_SOUND)),
              soundTime: BigInt(first * SOUND_TICKS),
            }))
          }
        }

        initialize(stream)
        leading(0, 1)

        const reading = read(recorder.handleRecordingStreamRequest(1))

        await settle()
        leading(1, 241)
        await settle()

        // The second segment opens on its keyframe's own sound, which arrived in the fragment before that keyframe.
        expect(segmentsOf(reading).map(({ audio, video }) => ({
          sounds: audio.length,
          soundTime: audio[0].decodeTime,
          videoTime: video[0].decodeTime,
        }))).toEqual([
          {
            sounds: 198,
            soundTime: 2n * BigInt(SOUND_TICKS),
            videoTime: 0n,
          },
          {
            sounds: 200,
            soundTime: 4n * 48000n,
            videoTime: 120n * BigInt(FRAME_TICKS),
          },
        ])
      })

    it('closes a segment early at its last keyframe once it would reach the cap, and sends a stretch that alone reaches it as it stands with one alert', async () => {
      const early = rig()

      initialize(early.stream())
      frames(early.stream(), 0, 1, { octets: 120000 })

      const earlyReading = read(early.recorder.handleRecordingStreamRequest(1))

      frames(early.stream(), 1, 83, { octets: 120000 })
      await settle()

      expect(segmentsOf(earlyReading).length).toBe(0)

      frames(early.stream(), 83, 84, { octets: 120000 })
      await settle()

      expect(segmentsOf(earlyReading).map(({ video }) => video.length)).toEqual([60])
      expect(early.alerts).toEqual([])

      const stretch = rig()

      initialize(stretch.stream())
      frames(stretch.stream(), 0, 1, { gop: 90, octets: 120000 })

      const stretchReading = read(stretch.recorder.handleRecordingStreamRequest(1))

      frames(stretch.stream(), 1, 91, { gop: 90, octets: 120000 })
      await settle()

      expect(segmentsOf(stretchReading).map(({ video }) => video.length)).toEqual([90])
      expect(stretch.alerts.map(({ kind, sentence }) => ({ kind, sentence }))).toEqual([
        {
          kind: 'segment-over-cap',
          sentence: `The recording of the video tier 1 of the video sensor "${SENSOR_UUID}" sent a segment whose stretch from one keyframe to the next `
            + 'reached the cap of 10000000 octets on an uploaded segment: it left as it stood.',
        },
      ])
    })

    it('leaves out the sound track and every sound run when Recording Audio Active reads off at the open', async () => {
      const opened = rig({ audio: false, prebuffer: 8000 })
      const { recorder } = opened
      const stream = opened.stream()

      initialize(stream)
      frames(stream, 0, 241)

      const reading = read(recorder.handleRecordingStreamRequest(1))

      await settle()

      expect(handlersOf(reading)).toEqual(['vide'])
      expect(segmentsOf(reading).map(({ audio, video }) => [video.length, audio.length])).toEqual([
        [120, 0],
        [120, 0],
      ])
    })

    it.each([
      {
        how: 'an update',
        off: (opened: Rig): void => {
          recordingAudioActive(opened).updateValue(false)
        },
        reason: 'update',
      },
      {
        how: 'a write',
        off: (opened: Rig): void => {
          recordingAudioActive(opened).setValue(false)
        },
        reason: 'write',
      },
      {
        how: 'a restore',
        off: ({ camera }: Rig): void => {
          // @ts-expect-error: private access
          camera.operatingMode.restore({ recordingAudioActive: false })
        },
        reason: 'restore',
      },
    ] as const)('ends the sound of the segment in progress and of every later one when Recording Audio Active turns off during a recording by $how, the '
      + 'segments sent before keeping theirs and its initialization segment still declaring the sound track', async ({ off, reason }) => {
      const opened = rig({ prebuffer: 8000 })
      const stream = opened.stream()
      const changes = vi.fn()

      opened.camera.on('operating-mode-change', changes)
      initialize(stream)
      frames(stream, 0, 241)

      const reading = read(opened.recorder.handleRecordingStreamRequest(1))

      await settle()
      // The segment in progress, from the keyframe of 8 seconds, holds two seconds of its pictures and their sound as the setting turns off.
      frames(stream, 241, 301)
      off(opened)
      await settle()
      frames(stream, 301, 481)
      await settle()

      expect(handlersOf(reading)).toEqual(['vide', 'soun'])
      expect(segmentsOf(reading).map(({ audio, video }) => [video.length, audio.length])).toEqual([
        [120, 200],
        [120, 200],
        [120, 0],
        [120, 0],
      ])
      expect(changes.mock.calls).toEqual([
        [
          { field: 'recordingAudioActive', reason, value: false },
        ],
      ])
    })

    it.each([
      {
        atOpen: true,
        changes: [false, true],
        handlers: ['vide', 'soun'],
        sounds: [200, 200, 0, 0],
        why: 'turns off and on again',
      },
      {
        atOpen: false,
        changes: [true],
        handlers: ['vide'],
        sounds: [0, 0, 0, 0],
        why: 'turns on',
      },
    ] as const)('carries no sound in the rest of a recording whose Recording Audio Active $why during it, and records the sound of the next recording',
      async ({ atOpen, changes, handlers, sounds }) => {
        const opened = rig({ audio: atOpen, prebuffer: 8000 })
        const stream = opened.stream()

        initialize(stream)
        frames(stream, 0, 241)

        const first = read(opened.recorder.handleRecordingStreamRequest(1))

        await settle()
        frames(stream, 241, 301)

        for (const on of changes) {
          recordingAudioActive(opened).updateValue(on)
        }

        await settle()
        frames(stream, 301, 481)
        await settle()
        opened.recorder.acknowledgeStream(1)

        const next = read(opened.recorder.handleRecordingStreamRequest(2))

        await settle()

        expect(handlersOf(first)).toEqual(handlers)
        expect(segmentsOf(first).map(({ audio }) => audio.length)).toEqual(sounds)
        expect(handlersOf(next)).toEqual(['vide', 'soun'])
        expect(segmentsOf(next).map(({ audio, video }) => [video.length, audio.length])).toEqual([
          [120, 200],
          [120, 200],
        ])
      })

    it.each([
      {
        atOpen: true,
        changes: [false],
        handlers: ['vide'],
        sounds: 0,
        why: 'turned off',
      },
      {
        atOpen: false,
        changes: [true],
        handlers: ['vide', 'soun'],
        sounds: 200,
        why: 'turned on',
      },
      {
        atOpen: true,
        changes: [false, true],
        handlers: ['vide', 'soun'],
        sounds: 200,
        why: 'turned off and on again',
      },
    ] as const)('takes Recording Audio Active as it reads at the first picture of a recording on demand still waiting, the setting $why after the hub\'s '
      + 'open', async ({ atOpen, changes, handlers, sounds }) => {
      const opened = rig({ audio: atOpen, kept: false })
      const admission = opened.recorder.admit(1) as Extract<RecordingAdmission, { admitted: true }>
      const reading = read(admission.serve())

      for (const on of changes) {
        recordingAudioActive(opened).updateValue(on)
      }

      await settle()
      initialize(opened.stream())
      frames(opened.stream(), 0, 121)
      await settle()

      expect(handlersOf(reading)).toEqual(handlers)
      expect(segmentsOf(reading).map(({ audio, video }) => [video.length, audio.length])).toEqual([
        [120, sounds],
      ])
    })

    it('ends a recording at a factory reset before the reset turns Recording Audio Active off, the next recording reading that off as it opens and a '
      + 'later one\'s sound still ending when the setting turns off during it', async () => {
      const opened = rig({ prebuffer: 8000 })

      initialize(opened.stream())
      frames(opened.stream(), 0, 241)

      const reset = read(opened.recorder.handleRecordingStreamRequest(1))

      await settle()
      opened.camera.handleFactoryReset()
      await settle()

      // The reset turned recording off too, and the buffered tier's stream starts again once recording is allowed.
      opened.allow(true)
      initialize(opened.stream())
      frames(opened.stream(), 0, 241)

      const silent = read(opened.recorder.handleRecordingStreamRequest(2))

      await settle()
      opened.recorder.acknowledgeStream(2)
      recordingAudioActive(opened).updateValue(true)

      const later = read(opened.recorder.handleRecordingStreamRequest(3))

      await settle()
      frames(opened.stream(), 241, 301)
      recordingAudioActive(opened).updateValue(false)
      await settle()
      frames(opened.stream(), 301, 481)
      await settle()

      expect(opened.ends.map(({ outcome, streamId }) => [streamId, outcome])).toEqual([
        [1, 'cancelled'],
        [2, 'ended'],
      ])
      expect(segmentsOf(reset).map(({ audio, video }) => [video.length, audio.length])).toEqual([
        [120, 200],
        [120, 200],
      ])
      expect([
        handlersOf(silent),
        handlersOf(later),
      ]).toEqual([
        ['vide'],
        ['vide', 'soun'],
      ])
      expect(segmentsOf(later).map(({ audio, video }) => [video.length, audio.length])).toEqual([
        [120, 200],
        [120, 200],
        [120, 0],
        [120, 0],
      ])
    })

    it('ends the sound of a recording on the configuration a removal makes again, whose restore tells Recording Audio Active while no recording is open',
      async () => {
        const opened = rig({ prebuffer: 8000 })
        const { camera } = opened
        const saved = camera.serialize()!

        // The removal's reset runs before the removal, as an accessory's removal runs it, and the configuration after it restores the saved state.
        camera.handleFactoryReset()
        camera.handleControllerRemoved()
        camera.constructServices()
        camera.configureServices()
        camera.deserialize(saved)
        handPublishedContext(camera, undefined, opened.accessoryUUID)

        const recorder = camera.recordingManagement!.delegate as BufferRecorder
        const stream = opened.stream()

        initialize(stream)
        frames(stream, 0, 241)

        const reading = read(recorder.handleRecordingStreamRequest(1))

        await settle()
        frames(stream, 241, 301)
        recordingAudioActive(opened).updateValue(false)
        await settle()
        frames(stream, 301, 481)
        await settle()

        expect(recorder).not.toBe(opened.recorder)
        expect(handlersOf(reading)).toEqual(['vide', 'soun'])
        expect(segmentsOf(reading).map(({ audio, video }) => [video.length, audio.length])).toEqual([
          [120, 200],
          [120, 200],
          [120, 0],
          [120, 0],
        ])
      })

    it('keeps its sound while Recording Audio Active reads on and the camera\'s Microphone is muted, which holds back the live views\' sound alone', async () => {
      const [unmuted, muted] = [false, true].map((mute) => {
        const opened = rig({ prebuffer: 8000 })
        const stream = opened.stream()

        if (mute) {
          opened.camera.setMicrophoneMuted(true)
        }

        initialize(stream)
        frames(stream, 0, 241)

        return {
          reading: read(opened.recorder.handleRecordingStreamRequest(1)),
          // @ts-expect-error: private access
          table: opened.camera.tierTables.get(SENSOR_UUID) as TierTable,
        }
      })

      await settle()

      // The muted camera's table holds its live sound back, and its recording carries every sound the unmuted camera's does.
      expect([unmuted, muted].map(({ table }) => table.audioTier.context.microphoneMuted)).toEqual([false, true])
      expect(segmentsOf(muted.reading).map(({ audio }) => audio.length > 0)).toEqual([true, true])
      expect(segmentsOf(muted.reading)).toEqual(segmentsOf(unmuted.reading))
    })

    it('records the recorded tier\'s own sound while Recording Audio Active reads on where the recorded sensor\'s audio states its source shared', async () => {
      const [own, shared] = (['tier', 'shared'] as const).map((source) => {
        const opened = rig({ prebuffer: 8000, source })
        const stream = opened.stream()

        initialize(stream)
        frames(stream, 0, 241)

        return read(opened.recorder.handleRecordingStreamRequest(1))
      })

      await settle()

      // The shared sensor's sound tier is the recorded tier, and its recording carries every sound the camera whose tiers each carry their own does.
      expect(segmentsOf(shared).map(({ audio, video }) => [video.length, audio.length])).toEqual([
        [120, 200],
        [120, 200],
      ])
      expect(segmentsOf(shared)).toEqual(segmentsOf(own))
    })

    it('runs the picture\'s decode times on from zero without a break across a discontinuity in mid-segment and a short gap, which reads as the duration '
      + 'of the picture before it, each segment\'s producer reference time box carrying its decode time, and places its sound against its opening keyframe', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })

      const opened = rig({ prebuffer: 2000 })
      const { camera } = opened
      const stream = opened.stream()

      initialize(stream)
      frames(stream, 0, 61)

      const client = await DataStreamClient.connect(camera.recordingManagement!.dataStreamManagement)

      client.request(Protocols.DATA_SEND, Topics.OPEN, {
        reason: 'motion',
        streamId: 1,
        target: 'controller',
        type: 'ipcamera.recording',
      })
      await settle()
      frames(stream, 61, 75)
      stream.discontinuity()
      frames(stream, 0, 61)
      // A short gap of a second and a half, the stream's times and its arrival moving on together, inside the segment from the restart's keyframe.
      vi.advanceTimersByTime(1500)
      frames(stream, 105, 241)
      await settle()

      const sent = client.events(Protocols.DATA_SEND, Topics.DATA).map(({ packets: [{ data }] }) => data as Buffer).slice(1)

      expect(sent.map((data) => {
        const prft = walkBoxes(data).boxes.find(({ type }) => type === 'prft')!
        const moof = data.subarray(prft.end)
        const { audio, video } = segmentOf(moof)

        return {
          durations: [
            ...new Set(video.map(({ duration }) => duration)),
          ],
          pictures: video.length,
          prftTime: data.readBigUInt64BE(prft.start + 24),
          soundTime: audio[0].decodeTime,
          videoTime: video[0].decodeTime,
        }
      })).toEqual([
        {
          durations: [3000],
          pictures: 75,
          prftTime: 0n,
          soundTime: 0n,
          videoTime: 0n,
        },
        {
          // The picture before the gap, the restart's 61st, runs on to the next decode time 45 frames later.
          durations: [3000, 45 * 3000],
          pictures: 76,
          prftTime: 75n * 3000n,
          soundTime: 75n * 3000n * 48000n / 90000n,
          videoTime: 75n * 3000n,
        },
        {
          durations: [3000],
          pictures: 120,
          prftTime: (75n + 120n) * 3000n,
          soundTime: (75n + 120n) * 3000n * 48000n / 90000n,
          videoTime: (75n + 120n) * 3000n,
        },
      ])
    })

    // Each NTP time is the writer's vector for 2026-11-12T00:00:00.000Z, the moment the row's first picture arrives, a second and a half before it, or
    // five minutes before it.
    it.each([
      [
        'that opens on its prebuffer with the wall clock its first picture arrived at, and not the moment its first segment is written',
        0xEE9F800000000000n,
        {},
        true,
      ],
      [
        'whose stream hands its video over ahead of its own times with the earliest its pictures arrived against their times',
        0xEE9F800000000000n - (3n << 31n),
        {},
        false,
      ],
      [
        'whose stream states its pictures\' wall clock with the wall clock it states',
        0xEE9F800000000000n - (300n << 32n),
        { clock: 0xEE9F800000000000n - (300n << 32n) },
        false,
      ],
    ] as const)('stamps a recording %s', async (_name, stamped, options, paced) => {
      vi.useFakeTimers({
        now: Date.parse('2026-11-12T00:00:00.000Z'),
        toFake: [
          'setTimeout',
          'clearTimeout',
          'performance',
          'Date',
        ],
      })

      const opened = rig({ prebuffer: 2000 })
      const { camera } = opened
      const stream = opened.stream()
      // Hands each frame from one index up to another over at its own time, the first whole millisecond of the steady clock at or after it.
      const handPaced = (from: number, to: number): void => {
        for (let index = from; index < to; index++) {
          vi.advanceTimersByTime(Math.ceil(index * 100 / 3) - performance.now())
          frames(stream, index, index + 1, options)
        }
      }

      initialize(stream)

      // A paced stream's hub opens the recording as its prebuffer's newest picture arrives. Otherwise each second of the prebuffer arrives at once, the
      // second a second after the first, and the hub opens the recording a second and a half after the prebuffer's newest picture, the rest arriving at
      // once then, which brings the picture at four seconds in two and a half seconds after the first: it stood earliest against its time, which dates
      // the first picture a second and a half before it arrived. The first segment leaves once the keyframe at the segment target from its first picture
      // arrives.
      if (paced) {
        handPaced(0, 61)
      } else {
        frames(stream, 0, 30, options)
        vi.advanceTimersByTime(1000)
        frames(stream, 30, 61, options)
        vi.advanceTimersByTime(1500)
      }

      const client = await DataStreamClient.connect(camera.recordingManagement!.dataStreamManagement)

      openRecording(client, 1)
      await settle()

      if (paced) {
        handPaced(61, 121)
      } else {
        frames(stream, 61, 121, options)
      }

      await settle()

      const [, first] = client.events(Protocols.DATA_SEND, Topics.DATA).map(({ packets: [{ data }] }) => data as Buffer)
      const prft = walkBoxes(first).boxes.find(({ type }) => type === 'prft')!

      expect(first.readBigUInt64BE(prft.start + 16)).toBe(stamped)
    })

    it('records each sample of a stream stating 0 or half a step at the step to its track\'s next decode time, picture and sound, a run\'s newest sample '
      + 'keeping its stated duration and one stating 0 the duration of the sample before it, a run\'s last sound ending no later than its last picture', async () => {
      const opened = rig()
      const { recorder } = opened
      const stream = opened.stream()
      // Each picture, and each fragment's last sound, states 0 at an even index and half its step at an odd one.
      const options: FrameOptions = {
        stated: (step, index) => index % 2 === 0
          ? 0
          : step / 2,
      }

      initialize(stream)
      frames(stream, 0, 1, options)

      const reading = read(recorder.handleRecordingStreamRequest(1))

      // Each discontinuity closes the segment in progress as it stands: the first after a picture and a sound that state 0, the second after a picture and
      // a sound that state half a step, a sound the voice reader reads no duration of, which runs past the half step of its picture.
      frames(stream, 1, 135, options)
      stream.discontinuity()
      frames(stream, 0, 18, options)
      stream.discontinuity()
      frames(stream, 0, 1, options)
      await settle()

      // A run of samples at a step, its last at a step of its own.
      const steps = (count: number, step: number, last = step): number[] => [
        ...Array.from<number>({ length: count - 1 }).fill(step),
        last,
      ]

      expect(segmentsOf(reading).map(({ audio, video }) => ({
        pictures: video.map(({ duration }) => duration),
        sounds: audio.map(({ duration }) => duration),
      }))).toEqual([
        {
          pictures: steps(120, FRAME_TICKS),
          sounds: steps(200, SOUND_TICKS),
        },
        {
          pictures: steps(15, FRAME_TICKS),
          sounds: steps(25, SOUND_TICKS),
        },
        {
          // The last sound, the 30th, ends where the last picture, the 18th and stating half a step, ends.
          pictures: steps(18, FRAME_TICKS, FRAME_TICKS / 2),
          sounds: steps(30, SOUND_TICKS, (17 * FRAME_TICKS + FRAME_TICKS / 2) * 48000 / 90000 - 29 * SOUND_TICKS),
        },
      ])
    })

    it('joins each segment\'s sound to the next segment\'s at zero ticks, every sound at its stream\'s own time against its picture, over streams whose sound '
      + 'is in step or a fragment behind, falls on the keyframes or straddles each that closes a segment, and states half or twice its step at each '
      + 'fragment\'s last, a segment whose sound is a fragment behind held at the end of the fragment holding its closing keyframe and sent at the end of '
      + 'the next', async () => {
      // Half a sound later than the frames' own times, a sound straddles each keyframe, every one standing on a whole second.
      const straddle = (_index: number, time: number): number => time + SOUND_TICKS / 2

      for (const lag of [0, 1]) {
        for (const retimeSound of [undefined, straddle]) {
          for (const stated of [
            (step: number) => step / 2,
            (step: number) => step * 2,
          ]) {
            const options: FrameOptions = {
              lag,
              readable: true,
              retimeSound,
              stated,
            }
            const opened = rig()
            const stream = opened.stream()

            initialize(stream)
            frames(stream, 0, 1, options)

            const reading = read(opened.recorder.handleRecordingStreamRequest(1))

            // Segments each closed at the keyframe 4 seconds after its opening one, the last at 20 seconds, still held at the end of that keyframe's
            // fragment where the sound is a fragment behind.
            frames(stream, 1, 601, options)
            await settle()

            const held = segmentsOf(reading).length

            frames(stream, 601, 602, options)
            await settle()

            const segments = segmentsOf(reading)
            // The stream's own sounds, each 20 ms on from the one before, those timed before 20 seconds, and its pictures before then.
            const first = retimeSound?.(0, 0) ?? 0
            const sounds = Array.from({ length: 1000 }, (_, index) => BigInt(first + index * SOUND_TICKS))
            const pictures = Array.from({ length: 600 }, (_, index) => BigInt(index * FRAME_TICKS))

            expect(held).toBe(5 - lag)
            expect(segments).toHaveLength(5)
            expect(segments.flatMap(({ audio }) => audio.map(({ decodeTime }) => decodeTime))).toEqual(sounds)
            expect(segments.flatMap(({ audio }) => audio.map(({ duration }) => duration))).toEqual(sounds.map(() => SOUND_TICKS))
            expect(segments.flatMap(({ video }) => video.map(({ decodeTime }) => decodeTime))).toEqual(pictures)
          }
        }
      }
    })

    it('holds each segment cut at the target, on a stream whose sound is timed three frames behind, until the end of the first fragment that brings a sound '
      + 'timed at or after its closing keyframe, and sends it there with every sound timed inside it, its sound joined to the next segment\'s at zero '
      + 'ticks', async () => {
      const opened = rig()
      const stream = opened.stream()
      const options: FrameOptions = { lag: 3 }

      initialize(stream)
      frames(stream, 0, 1, options)

      const reading = read(opened.recorder.handleRecordingStreamRequest(1))

      // The fragment of the keyframe of 4 seconds and the two after it carry the sound timed before that keyframe, and the third the sound timed at it.
      frames(stream, 1, 123, options)
      await settle()

      expect(segmentsOf(reading).length).toBe(0)

      frames(stream, 123, 124, options)
      await settle()

      expect(segmentsOf(reading).length).toBe(1)

      frames(stream, 124, 243, options)
      await settle()

      expect(segmentsOf(reading).length).toBe(1)

      frames(stream, 243, 244, options)
      await settle()

      const segments = segmentsOf(reading)
      // The stream's own sounds, each 20 ms on from the one before, those timed before 8 seconds.
      const sounds = Array.from({ length: 400 }, (_, index) => BigInt(index * SOUND_TICKS))

      expect(segments.map(({ audio, video }) => {
        const last = audio.at(-1)!

        return {
          pictures: video.length,
          soundEnd: last.decodeTime + BigInt(last.duration!),
          soundTime: audio[0].decodeTime,
        }
      })).toEqual([
        {
          pictures: 120,
          soundEnd: 4n * 48000n,
          soundTime: 0n,
        },
        {
          pictures: 120,
          soundEnd: 8n * 48000n,
          soundTime: 4n * 48000n,
        },
      ])
      expect(segments.flatMap(({ audio }) => audio.map(({ decodeTime }) => decodeTime))).toEqual(sounds)
    })

    it('holds a stretch that alone reaches the cap, on a stream whose sound is timed three frames behind, until the end of the first fragment that brings a '
      + 'sound timed at or after its closing keyframe, and sends it there with every sound timed inside it and its one alert, its sound joined to the next '
      + 'segment\'s at zero ticks', async () => {
      const opened = rig()
      const stream = opened.stream()
      const options: FrameOptions = {
        gop: 90,
        lag: 3,
        octets: 120000,
      }

      initialize(stream)
      frames(stream, 0, 1, options)

      const reading = read(opened.recorder.handleRecordingStreamRequest(1))

      // The fragment of the keyframe of 3 seconds and the two after it carry the sound timed before that keyframe, and the third the sound timed at it.
      frames(stream, 1, 93, options)
      await settle()

      expect(segmentsOf(reading).length).toBe(0)
      expect(opened.alerts).toEqual([])

      frames(stream, 93, 94, options)
      await settle()

      expect(segmentsOf(reading).length).toBe(1)
      expect(opened.alerts.map(({ kind }) => kind)).toEqual(['segment-over-cap'])

      frames(stream, 94, 184, options)
      await settle()

      const segments = segmentsOf(reading)
      // The stream's own sounds, each 20 ms on from the one before, those timed before 6 seconds.
      const sounds = Array.from({ length: 300 }, (_, index) => BigInt(index * SOUND_TICKS))

      expect(segments.map(({ audio, video }) => {
        const last = audio.at(-1)!

        return {
          pictures: video.length,
          soundEnd: last.decodeTime + BigInt(last.duration!),
          soundTime: audio[0].decodeTime,
        }
      })).toEqual([
        {
          pictures: 90,
          soundEnd: 3n * 48000n,
          soundTime: 0n,
        },
        {
          pictures: 90,
          soundEnd: 6n * 48000n,
          soundTime: 3n * 48000n,
        },
      ])
      expect(segments.flatMap(({ audio }) => audio.map(({ decodeTime }) => decodeTime))).toEqual(sounds)
    })

    it('holds a segment the cap closes at its last keyframe, on a stream whose sound is timed three frames behind, until the end of the first fragment that '
      + 'brings a sound timed at or after that keyframe, whatever later keyframe the cut was found at, and sends it there with every sound timed inside '
      + 'it', async () => {
      const opened = rig()
      const stream = opened.stream()
      // A keyframe every other frame, and pictures of a size that takes the segment to the cap long before the target.
      const options: FrameOptions = {
        gop: 2,
        lag: 3,
        octets: 300000,
      }

      initialize(stream)
      frames(stream, 0, 1, options)

      const reading = read(opened.recorder.handleRecordingStreamRequest(1))

      // The cap closes the segment at the keyframe of frame 32, found once the keyframe of frame 34 would take it to the cap, and the sound timed at frame
      // 32 arrives with the fragment of frame 35.
      frames(stream, 1, 35, options)
      await settle()

      expect(segmentsOf(reading)).toEqual([])

      frames(stream, 35, 36, options)
      await settle()

      // The sounds whose 20 ms start falls inside the frames before 32.
      expect(segmentsOf(reading).map(({ audio, video }) => [video.length, audio.length])).toEqual([
        [32, 54],
      ])
      expect(opened.alerts).toEqual([])
    })

    it('sends a segment whose sound stops ahead of its closing keyframe at the end of the fragment whose picture stands half a second past that keyframe, '
      + 'holding it at the end of the fragment a frame before, with the sound that arrived', async () => {
      const opened = rig()
      const stream = opened.stream()

      initialize(stream)
      frames(stream, 0, 1)

      const reading = read(opened.recorder.handleRecordingStreamRequest(1))

      // The sound stops at the frame of 110, ahead of the keyframe of 4 seconds, and the picture of frame 135 stands half a second past that keyframe.
      frames(stream, 1, 110)
      frames(stream, 110, 135, { sound: false })
      await settle()

      expect(segmentsOf(reading).length).toBe(0)

      frames(stream, 135, 136, { sound: false })
      await settle()

      // The sounds whose 20 ms start falls inside the frames before 110.
      expect(segmentsOf(reading).map(({ audio, video }) => [video.length, audio.length])).toEqual([
        [120, 184],
      ])
    })

    it.each([
      [
        'whose Recording Audio Active reads off at the open',
        { audio: false },
        {},
      ],
      [
        'on a stream that describes no sound',
        {},
        { sound: false },
      ],
    ] as const)('sends each segment of a recording %s at the end of the fragment holding its closing keyframe, on a stream whose sound is timed three '
      + 'frames behind', async (_recording, made, described) => {
      const opened = rig(made)
      const stream = opened.stream()
      const options: FrameOptions = { lag: 3 }

      initialize(stream, described)
      frames(stream, 0, 1, options)

      const reading = read(opened.recorder.handleRecordingStreamRequest(1))

      frames(stream, 1, 120, options)
      await settle()

      expect(segmentsOf(reading).length).toBe(0)

      frames(stream, 120, 121, options)
      await settle()

      expect(segmentsOf(reading).length).toBe(1)

      frames(stream, 121, 240, options)
      await settle()

      expect(segmentsOf(reading).length).toBe(1)

      frames(stream, 240, 241, options)
      await settle()

      expect(segmentsOf(reading).map(({ audio, video }) => [video.length, audio.length])).toEqual([
        [120, 0],
        [120, 0],
      ])
    })

    it('closes a segment held for its sound as it stands at a discontinuity, its pictures and the keyframe that closed it in the one segment the run\'s end '
      + 'sends, with every sound that has arrived', async () => {
      const opened = rig()
      const stream = opened.stream()
      const options: FrameOptions = { lag: 1 }

      initialize(stream)
      frames(stream, 0, 1, options)

      const reading = read(opened.recorder.handleRecordingStreamRequest(1))

      // The fragment of the keyframe of 4 seconds carries the sound of the frame before it, which leaves the segment held at that fragment's end.
      frames(stream, 1, 121, options)
      await settle()

      expect(segmentsOf(reading)).toEqual([])

      // The buffer reads a mark at the stream's next sample, which means the next run's keyframe ends the run.
      stream.discontinuity()
      frames(stream, 0, 1, options)
      await settle()

      expect(segmentsOf(reading).map(({ audio, video }) => [video.length, audio.length])).toEqual([
        [121, 200],
      ])
      expect(opened.ends).toEqual([])
    })

    it.each([
      [
        'a discontinuity',
        async ({ stream }: Rig): Promise<void> => stream().discontinuity(),
      ],
      [
        'a failure',
        async ({ stream }: Rig): Promise<void> => {
          stream().fail('The camera went away.')
          // The failed demand leaves its tier once the keeper's join is released, the keeper asks for the tier again after its first wait, and the plugin
          // starts the new stream with its initialization segment.
          await settle()
          vi.advanceTimersByTime(1000)
          initialize(stream())
        },
      ],
    ] as const)('closes the segment in progress at %s in mid-segment with the sound timed before its last picture\'s end alone, its last sound ending no '
      + 'later, each sample at the stream\'s own composition offset and each track\'s decode times rising across the cut', async (_cut, cut) => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      vi.spyOn(console, 'warn').mockImplementation(() => {})

      // The sound runs two and a half sounds ahead of the frames' own times: a run's sound reaches past its last picture.
      const options: FrameOptions = {
        readable: true,
        retimeSound: (_index, time) => time + SOUND_TICKS * 5 / 2,
      }
      const opened = rig()

      initialize(opened.stream())
      frames(opened.stream(), 0, 1, options)

      const reading = read(opened.recorder.handleRecordingStreamRequest(1))

      frames(opened.stream(), 1, 75, options)
      await cut(opened)
      frames(opened.stream(), 0, 121, options)
      await settle()

      const segments = segmentsOf(reading)
      const [closed, after] = segments
      // The end of the closed segment's last picture, its 75th, on the sound's timescale.
      const end = 75n * BigInt(FRAME_TICKS) * 48000n / 90000n
      const last = closed.audio.at(-1)!

      expect(segments).toHaveLength(2)
      expect(closed.video).toHaveLength(75)
      expect(closed.audio.filter(({ decodeTime }) => decodeTime >= end)).toEqual([])
      expect(last.decodeTime + BigInt(last.duration!)).toBeLessThanOrEqual(end)
      expect(segments.flatMap(({ audio, video }) => [
        ...video,
        ...audio,
      ]).filter(({ compositionOffset }) => compositionOffset !== 0)).toEqual([])
      expect(after.video[0].decodeTime).toBeGreaterThan(closed.video.at(-1)!.decodeTime)
      expect(after.audio[0].decodeTime).toBeGreaterThanOrEqual(last.decodeTime + BigInt(last.duration!))
    })

    it('ends a run\'s sound at the least decode time the next run\'s first sound can take on the recording, on a stream of 3003 ticks a frame whose '
      + 'recording opens past its start, and the next run, opening with a sound, repeats no decode time', async () => {
      const opened = rig()
      const stream = opened.stream()
      // A frame's ticks, which do not divide into the sound's, the decode time the recording opens at, and a 20 ms sound whose packet states its length.
      const step = 3003
      const opening = 9001
      const voiced = Buffer.concat([
        Buffer.from([0x08]),
        Buffer.alloc(39, 0x5A),
      ])
      const picture = (keyframe: boolean): SampleFixture => ({
        ...tierPicture({ keyframe }),
        duration: step,
      })
      const sounds = (count: number): SampleFixture[] => Array.from({ length: count }, () => soundSample(voiced))
      // Pictures from a time, one a fragment, the first a keyframe unless the run carries on, each fragment carrying the count of sounds given, those whose
      // 20 ms start inside its picture, timed on from a first sound's time.
      const run = (pictureTime: number, soundTime: number, counts: readonly number[], opens = true): void => {
        for (const [index, count] of counts.entries()) {
          stream.write(tierStreamFragment({
            picture: [
              picture(opens && (index === 0)),
            ],
            pictureTime: BigInt(pictureTime + index * step),
            sound: sounds(count),
            soundTime: BigInt(soundTime + counts.slice(0, index).reduce((total, before) => total + before, 0) * SOUND_TICKS),
          }))
        }
      }

      initialize(stream)
      run(opening, Math.ceil(opening * 48000 / 90000), [2, 2, 2])

      const reading = read(opened.recorder.handleRecordingStreamRequest(1))

      // The next run opens with a sound at the stream's start, written ahead of its keyframe, and runs on for two more pictures.
      stream.discontinuity()
      stream.write(sampleFragment(
        {
          decodeTime: 0n,
          samples: sounds(2),
          trackId: TIER_STREAM_SOUND,
        },
        {
          decodeTime: 0n,
          samples: [
            picture(true),
          ],
          trackId: TIER_STREAM_PICTURE,
        },
      ))
      run(step, 2 * SOUND_TICKS, [2, 1], false)
      // The buffer reads a mark at the stream's next sample, which means a third run's keyframe closes the second run's segment.
      stream.discontinuity()
      run(0, 0, [0])
      await settle()

      const segments = segmentsOf(reading)
      const [closed, next] = segments
      const last = closed.audio.at(-1)!
      // The recording's picture time after the closed segment's three pictures, on the sound's timescale, where the next run's first sound is anchored.
      const pictureEnd = 3n * BigInt(step) * 48000n / 90000n

      expect(segments).toHaveLength(2)
      expect(closed.audio).toHaveLength(6)
      expect(last.decodeTime + BigInt(last.duration!)).toBe(pictureEnd)
      expect(next.video[0].decodeTime).toBe(3n * BigInt(step))
      expect(next.audio[0].decodeTime).toBe(pictureEnd)

      for (const medium of ['video', 'audio'] as const) {
        const times = segments.flatMap(segment => segment[medium].map(({ decodeTime }) => decodeTime))

        expect(times.filter((time, index) => (index > 0) && (time <= times[index - 1]))).toEqual([])
      }
    })

    it('closes the segment in progress as it stands at a restart that opens with a fragment of sound alone where the buffer holds no run of sound, that '
      + 'sound in no segment, and runs the recording on from the restart\'s keyframe, each track\'s decode times rising across the end', async () => {
      const opened = rig()
      const stream = opened.stream()

      initialize(stream)
      frames(stream, 0, 1, { sound: false })

      const reading = read(opened.recorder.handleRecordingStreamRequest(1))

      // Three seconds of pictures alone. The restart opens with a fragment of sound alone, timed inside the segment in progress and before the restart's
      // keyframe at its first second, and runs on to the keyframe of its fifth second, which closes the recording's next segment.
      frames(stream, 1, 90, { sound: false })
      stream.discontinuity()
      stream.write(tierStreamFragment({
        sound: [
          soundSample(UNREAD_SOUND),
        ],
        soundTime: 49n * BigInt(SOUND_TICKS),
      }))
      frames(stream, 30, 151, { readable: true })
      await settle()

      const segments = segmentsOf(reading)
      const [closed, next] = segments

      expect(segments).toHaveLength(2)
      expect(closed.video.map(({ decodeTime }) => decodeTime)).toEqual(Array.from({ length: 90 }, (_, index) => BigInt(index * FRAME_TICKS)))
      expect(closed.audio).toEqual([])
      expect(next.video.map(({ decodeTime }) => decodeTime)).toEqual(Array.from({ length: 120 }, (_, index) => BigInt((90 + index) * FRAME_TICKS)))
      // The restart's sounds from its keyframe's second up to its fifth, those its frames wrote, the lone sound before them in none.
      expect(next.audio).toHaveLength(200)

      for (const medium of ['video', 'audio'] as const) {
        const times = segments.flatMap(segment => segment[medium].map(({ decodeTime }) => decodeTime))

        expect(times.filter((time, index) => (index > 0) && (time <= times[index - 1]))).toEqual([])
      }
    })

    it('sends no segment for a run whose lone picture states no duration before any picture\'s is known, ended by a mark, the next run\'s first picture '
      + 'opening the recording at its first decode time', async () => {
      const opened = rig()
      const stream = opened.stream()

      initialize(stream)
      // A run of one keyframe that states no duration, with its sound.
      frames(stream, 0, 1, {
        readable: true,
        stated: () => 0,
      })

      const reading = read(opened.recorder.handleRecordingStreamRequest(1))

      stream.discontinuity()
      frames(stream, 0, 121, { readable: true })
      await settle()

      const segments = segmentsOf(reading)

      expect(segments).toHaveLength(1)
      expect(segments[0].video.map(({ decodeTime }) => decodeTime)).toEqual(Array.from({ length: 120 }, (_, index) => BigInt(index * FRAME_TICKS)))
    })

    it('writes no sound for a run\'s lone sound of no stated length on a packet the voice reader reads no length of, with no sound sent before it', async () => {
      const opened = rig()
      const stream = opened.stream()

      initialize(stream)
      frames(stream, 0, 1, { sound: false })
      // The run's lone sound, stating no duration, on a packet whose length the voice reader cannot read.
      stream.write(tierStreamFragment({
        sound: [
          {
            ...soundSample(UNREAD_SOUND),
            duration: 0,
          },
        ],
        soundTime: 0n,
      }))
      frames(stream, 1, 3, { sound: false })

      const reading = read(opened.recorder.handleRecordingStreamRequest(1))

      // The buffer reads a mark at the stream's next sample, which means the next run's keyframe closes the segment.
      stream.discontinuity()
      frames(stream, 0, 1, { sound: false })
      await settle()

      const segments = segmentsOf(reading)

      expect(segments).toHaveLength(1)
      expect(segments[0].video.map(({ duration }) => duration)).toEqual([FRAME_TICKS, FRAME_TICKS, FRAME_TICKS])
      expect(segments[0].audio).toEqual([])
    })

    it('cuts the sound of a segment closed at a run\'s end at its last picture\'s end by decode time, on a stream whose composition offsets present that '
      + 'picture past it', async () => {
      const opened = rig()
      const stream = opened.stream()
      // A picture of a frame's ticks in decode order, presented two frames after its decode time, and the 20 ms sounds whose start falls inside its frame,
      // each two and a half sounds later than the frame's own times: a run's sound reaches past its last picture's presentation end.
      const write = (index: number): void => {
        const first = Math.ceil(index * 5 / 3)

        stream.write(tierStreamFragment({
          picture: [
            {
              ...tierPicture({ keyframe: index % 30 === 0 }),
              compositionOffset: 2 * FRAME_TICKS,
            },
          ],
          pictureTime: BigInt(index * FRAME_TICKS),
          sound: Array.from({ length: Math.ceil((index + 1) * 5 / 3) - first }, () => soundSample(UNREAD_SOUND)),
          soundTime: BigInt(first * SOUND_TICKS + SOUND_TICKS * 5 / 2),
        }))
      }

      initialize(stream)
      write(0)

      const reading = read(opened.recorder.handleRecordingStreamRequest(1))

      for (let index = 1; index < 75; index++) {
        write(index)
      }

      // The buffer reads a mark at the stream's next sample, which means the next run's keyframe closes the segment.
      stream.discontinuity()
      write(0)
      await settle()

      const [closed] = segmentsOf(reading)
      const last = closed.audio.at(-1)!
      // The decode-time end of the 75th picture on the sound's timescale, two frames before its presentation ends.
      const end = 75n * BigInt(FRAME_TICKS) * 48000n / 90000n

      expect(closed.video).toHaveLength(75)
      expect(closed.audio.filter(({ decodeTime }) => decodeTime >= end)).toEqual([])
      expect(last.decodeTime + BigInt(last.duration!)).toBe(end)
    })
  })

  describe('its longest segment', () => {
    // A keyframe every this many frames, further apart than any row's stretch: a stretch written with it holds the one keyframe it opens on.
    const SPARSE = 600

    // The duration a segment writes for each of its pictures, in the picture's ticks, and their sum.
    function durationsOf({ video }: ReadSegment): number[] {
      return video.map(({ duration }) => duration!)
    }

    function spanOf(segment: ReadSegment): number {
      return durationsOf(segment).reduce((total, duration) => total + duration, 0)
    }

    // A rig of the prebuffer given recording no sound, its buffer ready on two seconds of frames and its recording opened from their keyframe. A buffer of
    // no prebuffer is a tier's on demand, its recorded tier kept running.
    function opened(prebuffer: number, options: FrameOptions): Rig & { reading: Reading } {
      const made = rig((prebuffer === 0)
        ? { audio: false }
        : { audio: false, prebuffer })

      initialize(made.stream())
      frames(made.stream(), 0, 61, options)

      return {
        ...made,
        reading: read(made.recorder.handleRecordingStreamRequest(1)),
      }
    }

    it.each([
      [0, 10],
      [2000, 12],
    ])('sends a stretch between keyframes just under the reach of a buffer of a prebuffer of %i milliseconds, %i seconds, as one segment within it, and '
      + 'sends none for a stretch past it, the trim ending its recording as failed', async (prebuffer, seconds) => {
      // The frames the buffer's reach holds.
      const reach = seconds * 30
      const under = opened(prebuffer, { gop: reach - 1 })
      const past = opened(prebuffer, { gop: reach + 1 })

      frames(under.stream(), 61, reach, { gop: reach - 1 })
      frames(past.stream(), 61, reach + 2, { gop: reach + 1 })
      await settle()

      expect(segmentsOf(under.reading).map(spanOf)).toEqual([(reach - 1) * FRAME_TICKS])
      expect(under.ends).toEqual([])
      expect(segmentsOf(past.reading)).toEqual([])
      expect(past.ends.map(({ outcome }) => outcome)).toEqual(['failed'])
    })

    it('sends a stretch between keyframes that spans the reach of an on-demand recording\'s buffer, its sound a frame behind, at the end of the fragment '
      + 'holding its closing keyframe, where the picture after it would carry a place still held into the trim, and goes on with no trim', async () => {
      // The frames the buffer's reach of 10 seconds holds.
      const reach = 10 * 30
      const options: FrameOptions = {
        gop: reach,
        lag: 1,
      }
      const recording = rig()

      initialize(recording.stream())
      frames(recording.stream(), 0, 61, options)

      const reading = read(recording.recorder.handleRecordingStreamRequest(1))

      // The keyframe that closes the stretch stands at the reach exactly, which the buffer keeps, and its fragment brings no sound timed at it.
      frames(recording.stream(), 61, reach + 1, options)
      await settle()

      expect(segmentsOf(reading).map(spanOf)).toEqual([reach * FRAME_TICKS])

      // The pictures after that keyframe stand past the reach from the stretch's opening keyframe.
      frames(recording.stream(), reach + 1, reach + 3, options)
      await settle()

      expect(recording.ends).toEqual([])
      expect(recording.alerts).toEqual([])
    })

    it('sends a segment held for its sound before the pictures of a fragment seconds long carry its place into the trim, on a stream cut off its keyframes '
      + 'whose sound is timed three frames behind, with the sound that has arrived, and goes on', async () => {
      const recording = rig()
      const stream = recording.stream()
      // One fragment of the frames from one index up to another, a keyframe every 90 frames, carrying the sound timed three frames behind its own.
      const fragment = (from: number, to: number): void => {
        const first = Math.max(Math.ceil((from - 3) * 5 / 3), 0)
        const last = Math.max(Math.ceil((to - 3) * 5 / 3), 0)

        stream.write(tierStreamFragment({
          picture: Array.from({ length: to - from }, (_, index) => tierPicture({ keyframe: (from + index) % 90 === 0 })),
          pictureTime: BigInt(from * FRAME_TICKS),
          sound: Array.from({ length: last - first }, () => soundSample(UNREAD_SOUND)),
          soundTime: BigInt(first * SOUND_TICKS),
        }))
      }

      initialize(stream)
      frames(stream, 0, 1, {
        gop: 90,
        lag: 3,
      })

      const reading = read(recording.recorder.handleRecordingStreamRequest(1))

      // The keyframe of 6 seconds closes the first segment as the last picture of its fragment, which brings no sound timed at it.
      fragment(1, 61)
      fragment(61, 181)
      await settle()

      expect(segmentsOf(reading)).toEqual([])

      // The next fragment's pictures run past 10 seconds from the opening keyframe, the buffer's reach, before the fragment ends and brings its sound.
      fragment(181, 302)
      await settle()

      expect(segmentsOf(reading).map(({ audio, video }) => [video.length, audio.length])).toEqual([
        [180, 297],
      ])
      expect([recording.ends, recording.alerts]).toEqual([[], []])

      fragment(302, 422)
      await settle()

      expect(segmentsOf(reading).map(({ audio, video }) => [video.length, audio.length])).toEqual([
        [180, 297],
        [180, 300],
      ])
      expect([recording.ends, recording.alerts]).toEqual([[], []])
    })

    it.each([
      [
        'a restart',
        async ({ stream }: Rig): Promise<void> => {
          stream().discontinuity()
          frames(stream(), 0, 1)
        },
      ],
      [
        'a long gap',
        async (): Promise<void> => {
          vi.advanceTimersByTime(10000)
        },
      ],
    ] as const)('closes a segment as it stands at %s at its limit where its stretch reaches back exactly that far, its newest picture left out and '
      + 'counted as dropped', async (_cut, cut) => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })

      const events = captureDebugEvents('HAP-NodeJS:Camera:BufferRecorder')
      const recording = opened(0, { gop: SPARSE })

      // The newest picture stands 10 seconds from the keyframe, as far back as a buffer of no prebuffer reaches.
      frames(recording.stream(), 61, 301, { gop: SPARSE })
      await cut(recording)
      recording.recorder.acknowledgeStream(1)
      await settle()

      const segments = segmentsOf(recording.reading)

      expect(segments.map(({ video }) => video.length)).toEqual([300])
      expect(segments.map(spanOf)).toEqual([10 * 30 * FRAME_TICKS])
      expect(events.filter(({ kind }) => kind === 'recording-ended').map(({ dropped }) => dropped)).toEqual([1])
    })

    it('ends the sound of a segment closed as it stands at its limit where its bounded pictures end, the next run\'s sound starting there, its newest '
      + 'picture and the sound past that end counted as dropped', async () => {
      const events = captureDebugEvents('HAP-NodeJS:Camera:BufferRecorder')
      const options: FrameOptions = {
        gop: SPARSE,
        readable: true,
      }
      const recording = rig()

      initialize(recording.stream())
      frames(recording.stream(), 0, 61, options)

      const reading = read(recording.recorder.handleRecordingStreamRequest(1))

      // The newest picture stands 10 seconds from the keyframe, where the bounded segment ends, and a run of its own follows each restart.
      frames(recording.stream(), 61, 301, options)
      recording.stream().discontinuity()
      frames(recording.stream(), 0, 150, options)
      recording.stream().discontinuity()
      frames(recording.stream(), 0, 1, options)
      recording.recorder.acknowledgeStream(1)
      await settle()

      const [closed, after] = segmentsOf(reading)
      // The end of the bounded segment's pictures on the sound's timescale.
      const end = BigInt(10 * 30 * FRAME_TICKS) * 48000n / 90000n
      const last = closed.audio.at(-1)!

      expect(spanOf(closed)).toBe(10 * 30 * FRAME_TICKS)
      expect(last.decodeTime + BigInt(last.duration!)).toBe(end)
      expect(after.audio[0].decodeTime).toBe(end)
      expect(events.filter(({ kind }) => kind === 'recording-ended').map(({ dropped }) => dropped)).toEqual([3])
    })

    it.each([
      [0, 10],
      [2000, 12],
    ])('cuts the stand-in of the newest picture of a segment closed as it stands to the time the limit of a prebuffer of %i milliseconds, %i seconds, '
      + 'leaves it, and writes a stand-in under that limit whole', async (prebuffer, seconds) => {
      // The frames the limit holds, and the duration the newest picture states in place of its frame's step.
      const limit = seconds * 30
      const stated = 15 * FRAME_TICKS
      const closed = async (newest: number): Promise<number[][]> => {
        const options: FrameOptions = {
          gop: SPARSE,
          stated: (step, index) => index === newest
            ? stated
            : step,
        }
        const recording = opened(prebuffer, options)

        frames(recording.stream(), 61, newest + 1, options)
        recording.stream().discontinuity()
        frames(recording.stream(), 0, 1)
        await settle()

        return segmentsOf(recording.reading).map(durationsOf)
      }
      const frame = (count: number): number[] => Array.from<number>({ length: count }).fill(FRAME_TICKS)

      // The newest picture of the first stands a frame before the limit, and the second's half the limit from its keyframe.
      expect(await closed(limit - 1)).toEqual([
        frame(limit),
      ])
      expect(await closed(limit / 2)).toEqual([
        [
          ...frame(limit / 2),
          stated,
        ],
      ])
    })
  })

  describe('its end', () => {
    // A recording's rig with the admission that served it, whose route takes the hub's own close, and the reading of its packets.
    type Opened = Rig & { admission: Extract<RecordingAdmission, { admitted: true }>, reading: Reading }

    /* A ready recording of one whole segment, its segment in progress opening at the keyframe of 4 seconds and holding later keyframes: its place holds
     * the buffer past its span. Given a prebuffer, the camera records its tier buffered at that prebuffer, held while recording is allowed, and its
     * buffer is ready once its second frame stands a prebuffer of 1 millisecond past the keyframe it opens on. Given a shouldRecord, the camera asks it.
     */
    async function recording(options: FrameOptions = {}, prebuffer?: number, shouldRecord?: CameraBufferRecordingOptions['shouldRecord']): Promise<Opened> {
      const opened = rig({ prebuffer, shouldRecord })

      initialize(opened.stream())
      frames(opened.stream(), 0, 2, options)

      const admission = opened.recorder.admit(1) as Extract<RecordingAdmission, { admitted: true }>
      const reading = read(admission.serve())

      frames(opened.stream(), 2, 200, options)
      await settle()

      return { ...opened, admission, reading }
    }

    // A buffered recording a hub opened over its data stream connection, which has sent its first segment, and the hub's client, the camera asking the
    // shouldRecord given, if any.
    async function hubRecording(shouldRecord?: CameraBufferRecordingOptions['shouldRecord']): Promise<Rig & { client: DataStreamClient }> {
      const opened = rig({ prebuffer: 2000, shouldRecord })
      const stream = opened.stream()

      initialize(stream)
      frames(stream, 0, 61)

      const client = await DataStreamClient.connect(opened.camera.recordingManagement!.dataStreamManagement)

      openRecording(client, 1)
      await settle()
      frames(stream, 61, 200)
      await settle()

      return { ...opened, client }
    }

    // The problems a row's camera raised, each as its kind, level, sentence and tier name it.
    function alertsOf({ alerts }: Rig): Partial<Record<string, unknown>>[] {
      return alerts.map(({ kind, level, sentence, sensorUUID, tierId }: Partial<Record<string, unknown>>) => ({
        kind,
        level,
        sensorUUID,
        sentence,
        tierId,
      }))
    }

    // The times in seconds of the keyframes the buffer holds.
    function keyframeTimes(buffer: TierBuffer | undefined): number[] | undefined {
      return buffer?.samples.filter(({ sync, track }) => sync && (track.medium === 'video')).map(({ time }) => time / 1000000)
    }

    it.each([
      [
        'the hub\'s acknowledgement',
        'ended',
        undefined,
        ({ recorder }: Opened) => recorder.acknowledgeStream(1),
      ],
      [
        'the hub\'s normal close',
        'ended',
        HDSProtocolSpecificErrorReason.NORMAL,
        ({ admission }: Opened) => admission.hubClosed(HDSProtocolSpecificErrorReason.NORMAL),
      ],
      [
        'the hub\'s close as not allowed',
        'cancelled',
        HDSProtocolSpecificErrorReason.NOT_ALLOWED,
        ({ admission }: Opened) => admission.hubClosed(HDSProtocolSpecificErrorReason.NOT_ALLOWED),
      ],
      [
        'the hub\'s close for another reason',
        'failed',
        HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE,
        ({ admission }: Opened) => admission.hubClosed(HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE),
      ],
      [
        'its connection\'s close',
        'failed',
        undefined,
        ({ recorder }: Opened) => recorder.closeRecordingStream(1, undefined),
      ],
    ] as const)('ends once at %s, %s, its place given up so the buffer falls back to its span', async (_route, outcome, reason, end) => {
      const opened = await recording()

      expect(keyframeTimes(opened.buffer())).toEqual([4, 5, 6])

      end(opened)
      opened.recorder.acknowledgeStream(1)
      await settle()

      expect(opened.ends).toEqual([
        {
          outcome,
          reason,
          segments: 1,
          sensorUUID: SENSOR_UUID,
          streamId: 1,
          tierIds: [1],
        },
      ])
      expect(keyframeTimes(opened.buffer())).toEqual([6])
      expect(opened.reading.done).toBe(true)
      expect(opened.reading.packets.at(-1)!.isLast).toBe(false)
    })

    it('holds one listener on its stream\'s signal while its packets are read, and none once they end', async () => {
      const opened = ready()
      const stream = new AbortController()
      const admission = opened.recorder.admit(1) as Extract<RecordingAdmission, { admitted: true }>
      const reading = read(admission.serve(stream.signal))

      await settle()

      const whileRead = getEventListeners(stream.signal, 'abort').length

      opened.recorder.acknowledgeStream(1)
      await settle()

      expect([whileRead, reading.done, getEventListeners(stream.signal, 'abort').length]).toEqual([1, true, 0])
    })

    it.each([
      {
        end: ({ allow }: Rig): void => allow(false),
        ending: 'stops the recorder',
      },
      {
        end: ({ camera }: Rig): void => camera.handleFactoryReset(),
        ending: 'resets the camera',
      },
    ])('tells a recording-started listener after one that $ending the start and then the end, the end\'s debug event published as the end is '
      + 'decided', async ({ end }) => {
      const events = captureDebugEvents('HAP-NodeJS:Camera:BufferRecorder')
      const opened = ready()
      const told: string[] = []
      const debugEnds = (): number => events.filter(({ kind }) => kind === 'recording-ended').length

      opened.camera.on('recording-started', () => end(opened))
      opened.camera.on('recording-started', () => told.push(`started after ${debugEnds()} debug end`))
      opened.camera.on('recording-ended', ({ outcome }) => told.push(`ended ${outcome}`))

      const admission = opened.recorder.admit(1) as Extract<RecordingAdmission, { admitted: true }>
      const reading = read(admission.serve())

      await settle()

      expect([told, opened.ends.length, reading.done]).toEqual([
        ['started after 1 debug end', 'ended cancelled'],
        1,
        true,
      ])
    })

    it('tells of the end of a recording a recording-started listener closes and of the one it then serves and closes inside the same telling, each after '
      + 'both starts', async () => {
      const opened = ready()
      const told: string[] = []
      let nested: Reading | undefined

      opened.camera.on('recording-started', ({ streamId }) => {
        told.push(`started ${streamId}`)

        if (streamId === 1) {
          opened.recorder.closeRecordingStream(1, HDSProtocolSpecificErrorReason.NORMAL)
          nested = read(opened.recorder.handleRecordingStreamRequest(2))
          opened.recorder.closeRecordingStream(2, HDSProtocolSpecificErrorReason.NORMAL)
        }
      })
      opened.camera.on('recording-ended', ({ streamId }) => told.push(`ended ${streamId}`))

      const reading = read(opened.recorder.handleRecordingStreamRequest(1))

      await settle()

      expect([told, reading.done, nested?.done]).toEqual([
        [
          'started 1',
          'started 2',
          'ended 1',
          'ended 2',
        ],
        true,
        true,
      ])
    })

    it('tells every recording-ended listener once of a removal\'s end made inside a recording-started listener, at once and before the controller drops '
      + 'its listeners', async () => {
      const opened = ready()
      const told: string[] = []

      opened.camera.on('recording-started', () => opened.camera.handleControllerRemoved())
      opened.camera.on('recording-started', () => told.push('started'))
      opened.camera.on('recording-ended', ({ outcome }) => told.push(`ended ${outcome}`))

      const admission = opened.recorder.admit(1) as Extract<RecordingAdmission, { admitted: true }>
      const reading = read(admission.serve())

      await settle()

      // The listeners of the start after the one that removes the camera hear the end first, the one order the hold cannot keep.
      expect([
        opened.ends.map(({ outcome }) => outcome),
        told,
        reading.done,
      ]).toEqual([
        ['cancelled'],
        ['ended cancelled', 'started'],
        true,
      ])
    })

    it('ends once at a hub\'s close with the reason TIMEOUT, as failed, carrying the reason on its end and its debug event and raising one '
      + 'recording-timed-out warning', async () => {
      const events = captureDebugEvents('HAP-NodeJS:Camera:BufferRecorder')
      const opened = await hubRecording()

      opened.client.event(Protocols.DATA_SEND, Topics.CLOSE, { reason: HDSProtocolSpecificErrorReason.TIMEOUT, streamId: 1 })
      await settle()

      expect(opened.ends).toEqual([
        {
          outcome: 'failed',
          reason: HDSProtocolSpecificErrorReason.TIMEOUT,
          segments: 1,
          sensorUUID: SENSOR_UUID,
          streamId: 1,
          tierIds: [1],
        },
      ])
      expect(events.filter(({ kind }) => kind === 'recording-ended').map(({ outcome, reason }) => ({ outcome, reason }))).toEqual([
        {
          outcome: 'failed',
          reason: HDSProtocolSpecificErrorReason.TIMEOUT,
        },
      ])
      expect(alertsOf(opened)).toEqual([
        {
          kind: 'recording-timed-out',
          level: 'warning',
          sensorUUID: SENSOR_UUID,
          sentence: `A hub closed the recording of stream 1 of the video tier 1 of the video sensor "${SENSOR_UUID}" with the reason TIMEOUT after 1 segment.`,
          tierId: 1,
        },
      ])
      // A recording that sent a media segment names no cause, the key absent rather than undefined.
      expect(opened.alerts[0]).not.toHaveProperty('cause')
    })

    it('names no-segment on the recording-timed-out warning of a buffered recording a hub closes with the reason TIMEOUT before a media segment '
      + 'leaves', async () => {
      const opened = rig({ prebuffer: 2000 })

      initialize(opened.stream())
      frames(opened.stream(), 0, 61)

      const client = await DataStreamClient.connect(opened.camera.recordingManagement!.dataStreamManagement)

      openRecording(client, 1)
      await settle()
      client.event(Protocols.DATA_SEND, Topics.CLOSE, { reason: HDSProtocolSpecificErrorReason.TIMEOUT, streamId: 1 })
      await settle()

      expect([
        opened.ends.map(({ outcome, segments }) => [outcome, segments]),
        timedOut(opened),
      ]).toEqual([
        [
          ['failed', 0],
        ],
        ['no-segment'],
      ])
    })

    it.each([
      { name: 'NORMAL', outcome: 'ended', reason: HDSProtocolSpecificErrorReason.NORMAL },
      { name: 'NOT_ALLOWED', outcome: 'cancelled', reason: HDSProtocolSpecificErrorReason.NOT_ALLOWED },
      { name: 'UNEXPECTED_FAILURE', outcome: 'failed', reason: HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE },
    ] as const)('ends once at a hub\'s close with the reason $name, as $outcome, carrying the reason and raising no problem', async ({ outcome, reason }) => {
      const opened = await hubRecording()

      opened.client.event(Protocols.DATA_SEND, Topics.CLOSE, { reason, streamId: 1 })
      await settle()

      expect(opened.ends).toEqual([
        {
          outcome,
          reason,
          segments: 1,
          sensorUUID: SENSOR_UUID,
          streamId: 1,
          tierIds: [1],
        },
      ])
      expect(alertsOf(opened)).toEqual([])
    })

    it.each([
      {
        end: ({ client }: Rig & { client: DataStreamClient }) => client.closeSocket(),
        outcome: 'failed',
        segments: 1,
        why: 'its connection\'s close',
      },
      {
        end: ({ camera }: Rig) => camera.recordingManagement!.operatingModeService.getCharacteristic(Characteristic.HomeKitCameraActive)
          .updateValue(Characteristic.HomeKitCameraActive.OFF),
        outcome: 'cancelled',
        segments: 1,
        why: 'HomeKit Camera Active turning off',
      },
      {
        end: ({ allow }: Rig) => allow(false),
        outcome: 'cancelled',
        segments: 1,
        why: 'recording turned off',
      },
      {
        end: ({ camera }: Rig) => camera.updateSourceState('away'),
        outcome: 'cancelled',
        segments: 2,
        why: 'the camera\'s source stated away',
      },
      {
        end: ({ camera }: Rig) => camera.handleFactoryReset(),
        outcome: 'cancelled',
        segments: 1,
        why: 'a factory reset',
      },
    ] as const)('ends once at $why, $outcome, carrying no reason and raising no problem', async ({ end, outcome, segments }) => {
      const opened = await hubRecording()

      end(opened)
      await settle()

      expect(opened.ends).toStrictEqual([
        {
          outcome,
          segments,
          sensorUUID: SENSOR_UUID,
          streamId: 1,
          tierIds: [1],
        },
      ])
      expect(alertsOf(opened)).toEqual([])
    })

    it('leaves the hub reading the end marker on its last data event and no close at the camera\'s factory reset of a recording that has sent it a media '
      + 'segment', async () => {
      const opened = await hubRecording()

      opened.camera.handleFactoryReset()
      await settle()

      const data = opened.client.events(Protocols.DATA_SEND, Topics.DATA)

      expect([
        data.map(({ endOfStream }) => endOfStream),
        data.at(-1)?.packets[0].data,
        opened.client.events(Protocols.DATA_SEND, Topics.CLOSE),
      ]).toEqual([
        [false, false, true],
        MARKER.data,
        [],
      ])
    })

    it.each([
      {
        end: (): void => {
          vi.advanceTimersByTime(10000)
        },
        outcome: 'gap',
        why: 'a long gap',
      },
      {
        end: ({ camera }: Rig): void => camera.updateSourceState('away'),
        outcome: 'cancelled',
        why: 'the camera\'s source stated away',
      },
      {
        end: (opened: Rig): void => opened.stream().write(resized(128, 72)),
        outcome: 'failed',
        why: 'a changed description',
      },
    ] as const)('leaves the hub reading the segment in progress closed as it stands on its last data event, marked as the end of the stream with no end '
      + 'marker after it and no close, at $why', async ({ end, outcome }) => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })

      const opened = await hubRecording()

      end(opened)
      await settle()

      const data = opened.client.events(Protocols.DATA_SEND, Topics.DATA)
      const last: Buffer = data.at(-1)!.packets[0].data

      expect([
        opened.ends.map(ended => [ended.outcome, ended.segments]),
        data.map(({ endOfStream }) => endOfStream),
        walkBoxes(last).boxes.map(({ type }) => type),
        opened.client.events(Protocols.DATA_SEND, Topics.CLOSE),
      ]).toEqual([
        [
          [outcome, 2],
        ],
        [false, false, true],
        ['prft', 'moof', 'mdat'],
        [],
      ])
      expect(segmentOf(last).video.length).toBe(80)
    })

    it('raises no recording-timed-out and tells no second end at a hub\'s close with the reason TIMEOUT of a recording a long gap ended with its last '
      + 'fragment', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })

      const opened = await recording()

      vi.advanceTimersByTime(10000)
      opened.admission.hubClosed(HDSProtocolSpecificErrorReason.TIMEOUT)
      await settle()

      expect(opened.ends.map(({ outcome, reason }) => ({ outcome, reason }))).toEqual([
        {
          outcome: 'gap',
          reason: undefined,
        },
      ])
      expect(opened.reading.packets.map(({ isLast }) => isLast)).toEqual([false, false, true])
      expect(segmentsOf(opened.reading).map(({ video }) => video.length)).toEqual([120, 80])
      expect(alertsOf(opened).filter(({ kind }) => kind === 'recording-timed-out')).toEqual([])
    })

    it.each([
      [
        'recording no longer allowed',
        'cancelled',
        ({ allow }: Rig) => allow(false),
      ],
      [
        'the accessory\'s unpublish',
        'cancelled',
        ({ accessoryUUID, camera }: Rig) => camera.handleAccessoryContext({
          accessoryInformation: new Service.AccessoryInformation('Camera') as AccessoryInformation,
          accessoryUUID,
          published: false,
          username: undefined,
        }),
      ],
      [
        'a factory reset',
        'cancelled',
        ({ camera }: Rig) => camera.handleFactoryReset(),
      ],
      [
        'the controller\'s removal',
        'cancelled',
        ({ camera }: Rig) => camera.handleControllerRemoved(),
      ],
    ] as const)('ends once at %s, %s, with the end marker after its last whole segment, the hold released and the buffer emptied', async (_route, outcome, end) => {
      // A buffered tier's hold, which each of these stops releases.
      const opened = await recording({}, 1)
      // The tier's buffer as the recording found it, which the camera's tier tables do not reach once it is removed.
      const buffer = opened.buffer()!

      end(opened)
      opened.recorder.acknowledgeStream(1)
      await settle()

      expect(opened.ends).toEqual([
        {
          outcome,
          segments: 1,
          sensorUUID: SENSOR_UUID,
          streamId: 1,
          tierIds: [1],
        },
      ])
      expect(buffer.samples).toEqual([])
      expect(endsOf(opened.delegate)).toBe(1)
      expect(segmentsOf(opened.reading).length).toBe(1)
      expect(opened.reading.packets.at(-1)).toEqual(MARKER)
    })

    it('ends once as the camera\'s source is stated away, cancelled, with its segment in progress closed as it stands as its last fragment, no end '
      + 'marker after it, the hold released and its tier\'s demand ended', async () => {
      const opened = await recording()
      const buffer = opened.buffer()!
      const events = captureDebugEvents('HAP-NodeJS:Camera:BufferRecorder')
      // The pictures the buffer keeps from the segment in progress's keyframe, 4 seconds in, to its newest.
      const kept = buffer.samples.filter(({ time, track }) => (track.medium === 'video') && (time >= 4000000)).length

      opened.camera.updateSourceState('away')
      opened.recorder.acknowledgeStream(1)
      await settle()

      expect(opened.ends).toEqual([
        {
          outcome: 'cancelled',
          segments: 2,
          sensorUUID: SENSOR_UUID,
          streamId: 1,
          tierIds: [1],
        },
      ])
      // The recording's length as the hub reads it: the durations of the pictures in its segments, over the picture track's timescale its initialization
      // segment states.
      const initialization = opened.reading.packets[0].data
      const moov = walkBoxes(initialization).boxes.find(({ type }) => type === 'moov')!
      const { timescale } = readTrackBoxes(initialization, moov).find(({ track }) => track.handler === 'vide')!.track
      const seconds = segmentsOf(opened.reading).flatMap(({ video }) => video).reduce((total, { duration }) => total + duration!, 0) / timescale

      expect(events.filter(({ kind }) => kind === 'recording-ended')).toEqual([
        {
          accessoryUUID: opened.accessoryUUID,
          dropped: 0,
          kind: 'recording-ended',
          outcome: 'cancelled',
          seconds,
          segments: 2,
          sensorUUID: SENSOR_UUID,
          sentence: `The recording of stream 1 ended cancelled after 2 segments, ${seconds.toFixed(3)} seconds long, 0 of its samples dropped.`,
          streamId: 1,
          tierIds: [1],
        },
      ])
      expect(kept).toBe(80)
      expect(segmentsOf(opened.reading).map(({ video }) => video.length)).toEqual([120, kept])
      expect(opened.reading.packets.map(({ isLast }) => isLast)).toEqual([false, false, true])
      expect(buffer.samples).toEqual([])
      expect(endsOf(opened.delegate)).toBe(1)
    })

    it('closes no segment as the camera\'s source is stated away while its place waits for a keyframe after a run\'s end, the next run\'s sound kept '
      + 'ahead of its first keyframe, and ends with the end marker, raising no problem', async () => {
      const opened = await recording()
      const stream = opened.stream()
      // A fragment of the next run, a picture that is no keyframe and the sound timed with it.
      const next = tierStreamFragment({
        picture: [
          tierPicture(),
        ],
        pictureTime: 200n * BigInt(FRAME_TICKS),
        sound: [
          soundSample(UNREAD_SOUND),
          soundSample(UNREAD_SOUND),
        ],
        soundTime: 334n * BigInt(SOUND_TICKS),
      })
      const mdat = walkBoxes(next).boxes.find(({ type }) => type === 'mdat')!

      // A matching initialization segment ends the run, closing the segment in progress, and the next fragment is written up to its first sound's last
      // octet, which is why the buffer keeps that sound while the place holds no keyframe.
      initialize(stream)
      stream.write(next.subarray(0, mdat.payload + tierPicture().data.length + UNREAD_SOUND.length))
      await settle()

      expect(opened.buffer()!.samples.map(({ track }) => track.medium)).toEqual(['audio'])

      opened.camera.updateSourceState('away')
      opened.recorder.acknowledgeStream(1)
      await settle()

      expect(segmentsOf(opened.reading).map(({ video }) => video.length)).toEqual([120, 80])
      expect(opened.alerts).toEqual([])
      expect(opened.ends).toEqual([
        {
          outcome: 'cancelled',
          segments: 2,
          sensorUUID: SENSOR_UUID,
          streamId: 1,
          tierIds: [1],
        },
      ])
      expect(opened.reading.packets.at(-1)).toEqual(MARKER)
    })

    it('raises one library-failure problem for a close of its segment in progress that throws as the camera\'s source is stated away, and still ends '
      + 'once, cancelled, with the end marker after its last whole segment and its tier\'s demand ended', async () => {
      const opened = await recording()

      // The close's walk of the buffer throws, and no view walks the buffer in this rig.
      vi.spyOn(opened.buffer()!, 'walk').mockImplementation(() => {
        throw new Error('The walk failed.')
      })

      expect(() => opened.camera.updateSourceState('away')).not.toThrow()

      opened.recorder.acknowledgeStream(1)
      await settle()

      expect(opened.alerts).toEqual([
        expect.objectContaining({
          kind: 'library-failure',
          level: 'error',
          sensorUUID: SENSOR_UUID,
          sentence: expect.stringContaining(`The recording of the video tier 1 of the video sensor "${SENSOR_UUID}" failed to close its segment in progress `
            + 'and ends without that segment: Error: The walk failed.'),
          tierId: 1,
        }),
      ])
      expect(opened.ends).toEqual([
        {
          outcome: 'cancelled',
          segments: 1,
          sensorUUID: SENSOR_UUID,
          streamId: 1,
          tierIds: [1],
        },
      ])
      expect(segmentsOf(opened.reading).length).toBe(1)
      expect(opened.reading.packets.at(-1)).toEqual(MARKER)
      expect(endsOf(opened.delegate)).toBe(1)
    })

    it.each([
      {
        restore: (opened: Rig) => opened.camera.updateSourceState('available'),
        stop: (opened: Rig) => opened.camera.updateSourceState('away'),
        told: 'states the camera\'s source available again, the recording having ended as the source was stated away',
      },
      {
        restore: ({ allow }: Rig) => allow(true),
        stop: ({ allow }: Rig) => allow(false),
        told: 'turns recording on again, the recording having ended as recording was turned off',
      },
    ])('keeps its recorded tier raised and admits the hub\'s next open where a listener of its recording\'s end $told inside its call', async ({
      restore,
      stop,
    }) => {
      const opened = await recording()

      opened.camera.once('recording-ended', () => restore(opened))
      stop(opened)
      await settle()

      expect(opened.ends).toHaveLength(1)
      expect(endsOf(opened.delegate)).toBe(0)

      frames(opened.stream(), 200, 245)

      expect(opened.recorder.admit(2)).toMatchObject({ admitted: true })
      expect(opened.alerts.filter(({ kind }) => kind === 'recording-declined')).toEqual([])
    })

    it('ends once as the camera is manually disabled, cancelled, with the end marker after its last whole segment and its tier\'s demand ended, and refuses a '
      + 'hub\'s open as not allowed without asking the recorder until the camera is enabled again, which admits the next', async () => {
      const opened = await recording()
      // Manually Disabled as the Camera Capabilities service projects it.
      const disabled = opened.services['cameraCapabilities:cameraCapabilities']!.getCharacteristic(Characteristic.ManuallyDisabled)

      disabled.updateValue(1)
      opened.recorder.acknowledgeStream(1)
      await settle()

      expect(opened.ends).toEqual([
        {
          outcome: 'cancelled',
          segments: 1,
          sensorUUID: SENSOR_UUID,
          streamId: 1,
          tierIds: [1],
        },
      ])
      expect(endsOf(opened.delegate)).toBe(1)
      expect(segmentsOf(opened.reading).length).toBe(1)
      expect(opened.reading.packets.at(-1)).toEqual(MARKER)
      expect(opened.camera.recordingAllowed).toBe(false)

      const admit = vi.spyOn(opened.recorder, 'admit')
      const client = await DataStreamClient.connect(opened.camera.recordingManagement!.dataStreamManagement)
      const refused = openRecording(client, 2)

      await settle()

      expect(client.answerTo(refused)?.message).toEqual({ status: HDSProtocolSpecificErrorReason.NOT_ALLOWED })
      expect(admit).not.toHaveBeenCalled()

      disabled.updateValue(0)
      initialize(opened.stream())
      frames(opened.stream(), 0, 45)

      const admitted = openRecording(client, 3)

      await settle()

      expect(client.answerTo(admitted)?.header.status).toBe(HDSStatus.SUCCESS)
      expect(admit.mock.calls).toEqual([
        [3],
      ])
      expect(opened.starts.map(({ streamId }) => streamId)).toEqual([1, 3])

      client.closeSocket()
      await settle()
    })

    it('ends once at a long gap, as a gap, with its segment in progress closed as it stands as its last fragment and no end marker after it', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })

      const opened = await recording()

      vi.advanceTimersByTime(10000)
      opened.recorder.acknowledgeStream(1)
      await settle()

      expect(opened.ends).toEqual([
        {
          outcome: 'gap',
          segments: 2,
          sensorUUID: SENSOR_UUID,
          streamId: 1,
          tierIds: [1],
        },
      ])
      expect(opened.reading.packets.map(({ isLast }) => isLast)).toEqual([false, false, true])
      expect(segmentsOf(opened.reading).map(({ video }) => video.length)).toEqual([120, 80])
    })

    it('sends no end marker after a last fragment where a subscriber of the camera\'s bare problems channel resets the camera as that fragment is '
      + 'queued', async () => {
      const made = rig()
      const stream = made.stream()
      const channel = cameraProblemsChannel(made.accessoryUUID)
      // A subscriber on the bare channel, called inside the recorder's own work, which resets the camera against that channel's rule as the closing
      // segment's cap problem is published: the last fragment is queued by then and the recording still open.
      const resetAtTheCap = (message: unknown): void => {
        if ((message as { kind?: string }).kind === 'segment-over-cap') {
          made.camera.handleFactoryReset()
        }
      }

      subscribe(channel, resetAtTheCap)
      onTestFinished(() => {
        unsubscribe(channel, resetAtTheCap)
      })
      initialize(stream)
      frames(stream, 0, 1, { gop: 90, octets: 120000 })

      const reading = read(made.recorder.handleRecordingStreamRequest(1))

      frames(stream, 1, 89, { gop: 90, octets: 120000 })
      await settle()
      made.camera.updateSourceState('away')
      await settle()

      expect([
        reading.packets.map(({ isLast }) => isLast),
        made.ends.map(({ outcome }) => outcome),
        reading.done,
      ]).toEqual([
        [false, true],
        ['cancelled'],
        true,
      ])
    })

    // Told to each keeper first, the long gap closes the segment in progress as the recording's last fragment. Told to each tier table first, the demand's
    // silence ends the run first, whose end closes that segment as any run's end does, and the long gap then finds none to send and ends with the marker.
    it.each([
      {
        first: 'each keeper',
        last: [false, false, true],
      },
      {
        first: 'each tier table',
        last: [false, false, false, true],
      },
    ])('ends once as a gap 30 seconds after a reconnect told to $first first, after the segment in progress closed as it stands',
      async ({ first, last }) => {
        vi.useFakeTimers({
          toFake: ['setTimeout', 'clearTimeout', 'performance'],
        })

        const opened = await recording()

        // The camera controller tells each keeper first, and a tier table told first makes the demand's clock the earlier of the two due at 30 seconds.
        if (first === 'each keeper') {
          opened.camera.updateSourceState('recovering')
        } else {
          // The served tier's keeper, the first of every recorded keeper.
          // @ts-expect-error: private access
          const { keepers: { every: [keeper] }, tierTable } = opened.recorder.options

          tierTable(SENSOR_UUID)!.sourceRecovering()
          keeper.sourceRecovering()
        }

        await vi.advanceTimersByTimeAsync(30000)
        opened.recorder.acknowledgeStream(1)
        await settle()

        expect(opened.ends).toEqual([
          {
            outcome: 'gap',
            segments: 2,
            sensorUUID: SENSOR_UUID,
            streamId: 1,
            tierIds: [1],
          },
        ])
        expect(opened.reading.packets.map(({ isLast }) => isLast)).toEqual(last)
        expect(segmentsOf(opened.reading).map(({ video }) => video.length)).toEqual([120, 80])
      },
    )

    it('ends once at a new initialization segment whose picture description differs, as failed, its segment in progress closed as it stands as its last '
      + 'fragment, and runs on at one whose descriptions match, closing its segment in progress as it stands', async () => {
      const changed = await recording()

      changed.stream().write(tierStreamInitialization({
        parameterSets: TIER_STREAM_PARAMETER_SETS.slice(1),
      }))
      changed.recorder.acknowledgeStream(1)
      await settle()

      expect(changed.ends).toEqual([
        {
          outcome: 'failed',
          segments: 2,
          sensorUUID: SENSOR_UUID,
          streamId: 1,
          tierIds: [1],
        },
      ])
      expect(changed.reading.packets.map(({ isLast }) => isLast)).toEqual([false, false, true])
      expect(segmentsOf(changed.reading).map(({ video }) => video.length)).toEqual([120, 80])

      const matching = await recording()

      initialize(matching.stream())
      await settle()

      expect(matching.ends).toEqual([])
      expect(segmentsOf(matching.reading).map(({ video }) => video.length)).toEqual([120, 80])
    })

    it('ends once at a new initialization segment whose picture keeps its hvcC and changes its size, as failed, with its last fragment and no end marker',
      async () => {
        const opened = await recording()

        opened.stream().write(resized(128, 72))
        opened.recorder.acknowledgeStream(1)
        await settle()

        expect(opened.ends).toEqual([
          {
            outcome: 'failed',
            segments: 2,
            sensorUUID: SENSOR_UUID,
            streamId: 1,
            tierIds: [1],
          },
        ])
        expect(opened.reading.packets.map(({ isLast }) => isLast)).toEqual([false, false, true])
        expect(segmentsOf(opened.reading).map(({ video }) => video.length)).toEqual([120, 80])
      })

    it('sends a segment whose closing keyframe arrived before an open only once that keyframe\'s fragment ends, with the sound the fragment carries after '
      + 'its keyframe, holding it at that end for the sound timed at its keyframe, a fragment behind, and sending it at the end of the next', async () => {
      const opened = rig({ prebuffer: 4000 })
      const stream = opened.stream()
      // The fragment of the keyframe 4 seconds in, which closes the first segment, carrying the sound of the frame before it, as a fragment behind.
      const closing = tierStreamFragment({
        picture: [
          tierPicture({ keyframe: true }),
        ],
        pictureTime: 120n * BigInt(FRAME_TICKS),
        sound: [
          soundSample(UNREAD_SOUND),
        ],
        soundTime: 199n * BigInt(SOUND_TICKS),
      })
      const mdat = walkBoxes(closing).boxes.find(({ type }) => type === 'mdat')!
      // The fragment written up to its keyframe's last octet, and the rest, its sound, in a write of its own.
      const split = mdat.payload + tierPicture({ keyframe: true }).data.length

      initialize(stream)
      frames(stream, 0, 120, { lag: 1 })
      stream.write(closing.subarray(0, split))

      const reading = read(opened.recorder.handleRecordingStreamRequest(1))

      await settle()

      expect(segmentsOf(reading)).toEqual([])

      stream.write(closing.subarray(split))
      await settle()

      expect(segmentsOf(reading)).toEqual([])

      frames(stream, 121, 122, { lag: 1 })
      await settle()

      expect(segmentsOf(reading).map(({ audio, video }) => ({
        lastSound: audio.at(-1)!.decodeTime,
        pictures: video.length,
        sounds: audio.length,
      }))).toEqual([
        {
          lastSound: 199n * BigInt(SOUND_TICKS),
          pictures: 120,
          sounds: 200,
        },
      ])
    })

    it.each([
      [
        'picture',
        'vide',
        45000,
      ],
      [
        'sound',
        'soun',
        24000,
      ],
    ] as const)('ends once at a new initialization segment that changes its %s\'s timescale alone, as failed, with its last fragment and no end marker',
      async (
        _medium,
        handler,
        timescale,
      ) => {
        const opened = await recording()

        opened.stream().write(retimed(handler, timescale))
        opened.recorder.acknowledgeStream(1)
        await settle()

        expect(opened.ends).toEqual([
          {
            outcome: 'failed',
            segments: 2,
            sensorUUID: SENSOR_UUID,
            streamId: 1,
            tierIds: [1],
          },
        ])
        expect(opened.reading.packets.map(({ isLast }) => isLast)).toEqual([false, false, true])
        expect(segmentsOf(opened.reading).map(({ video }) => video.length)).toEqual([120, 80])
      })

    it('ends once at a ceiling\'s trim past its place, as failed, before any media segment, closed with the reason UNEXPECTED_FAILURE and no end '
      + 'marker', async () => {
      const opened = rig()

      initialize(opened.stream())
      frames(opened.stream(), 0, 1, { gop: 1000 })

      const reading = read(opened.recorder.handleRecordingStreamRequest(1))

      frames(opened.stream(), 1, 302, { gop: 1000 })
      opened.recorder.acknowledgeStream(1)
      await settle()

      expect(opened.ends).toEqual([
        {
          outcome: 'failed',
          segments: 0,
          sensorUUID: SENSOR_UUID,
          streamId: 1,
          tierIds: [1],
        },
      ])
      expect(opened.alerts.map(({ kind }) => kind)).toEqual(['buffer-trimmed'])
      expect(reading.packets.map(({ isLast }) => isLast)).toEqual([false])
      expect(closeOf(reading)).toBe(HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE)
    })

    it('counts no silence on a demand a recording-ended listener ended inside the trim that ended its recording, the tier\'s next silence still told', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      vi.spyOn(console, 'warn').mockImplementation(() => {})

      const opened = rig()

      // A plugin's listener that states the source away as the recording ends, which here runs inside the buffer's take of the picture that trimmed
      // past the recording's place, and ends the tier's demand there.
      opened.camera.on('recording-ended', () => opened.camera.updateSourceState('away'))
      initialize(opened.stream())
      frames(opened.stream(), 0, 1, { gop: 1000 })
      void read(opened.recorder.handleRecordingStreamRequest(1))
      frames(opened.stream(), 1, 302, { gop: 1000 })

      // Past the long-gap time of the picture the ended demand took last, then the source back and a fresh demand that hands over nothing.
      await vi.advanceTimersByTimeAsync(10000)
      opened.camera.updateSourceState('available')
      await vi.advanceTimersByTimeAsync(31000)

      expect(opened.alerts.map(({ kind }) => kind)).toEqual([
        'buffer-trimmed',
        'stream-failed',
        'tier-failed',
      ])
    })

    describe('at the signal its shouldRecord answers', () => {
      it('ends a recording at its signal\'s abort after a media segment as aborted with no reason, its segment in progress the last fragment the hub '
        + 'reads, a hub\'s later TIMEOUT close telling nothing, and its buffered tier keeping its reason, its prebuffer and its stream', async () => {
        const event = new AbortController()
        const opened = await hubRecording(() => event.signal)
        // The buffered keeper of the served tier, the recorded tier.
        // @ts-expect-error: private access
        const { keepers: { buffered: [keeper] } } = opened.recorder.options

        event.abort()
        await settle()
        opened.client.event(Protocols.DATA_SEND, Topics.CLOSE, { reason: HDSProtocolSpecificErrorReason.TIMEOUT, streamId: 1 })
        await settle()

        const data = opened.client.events(Protocols.DATA_SEND, Topics.DATA)

        expect([
          opened.ends,
          data.map(({ endOfStream }) => endOfStream),
          walkBoxes(data.at(-1)!.packets[0].data).boxes.map(({ type }) => type),
          alertsOf(opened),
          // @ts-expect-error: private access
          keeper.reasons.has('recording'),
          opened.buffer()!.samples.length > 0,
          [
            streamsOf(opened.delegate).length,
            endsOf(opened.delegate),
          ],
        ]).toStrictEqual([
          [
            {
              outcome: 'aborted',
              segments: 2,
              sensorUUID: SENSOR_UUID,
              streamId: 1,
              tierIds: [1],
            },
          ],
          [false, false, true],
          ['prft', 'moof', 'mdat'],
          [],
          true,
          true,
          [1, 0],
        ])
      })

      it.each([
        {
          end: ({ recorder }: Opened): void => recorder.acknowledgeStream(1),
          ending: 'the hub\'s acknowledgement',
        },
        {
          end: ({ admission }: Opened): void => admission.hubClosed(HDSProtocolSpecificErrorReason.NORMAL),
          ending: 'the hub\'s normal close',
        },
        {
          end: ({ admission }: Opened): void => admission.hubClosed(HDSProtocolSpecificErrorReason.TIMEOUT),
          ending: 'the hub\'s close with the reason TIMEOUT',
        },
        {
          end: ({ recorder }: Opened): void => recorder.closeRecordingStream(1, undefined),
          ending: 'its connection\'s close',
        },
        {
          end: ({ allow }: Opened): void => allow(false),
          ending: 'recording turned off',
        },
        {
          end: ({ camera }: Opened): void => {
            camera.recordingManagement!.operatingModeService.getCharacteristic(Characteristic.HomeKitCameraActive)
              .updateValue(Characteristic.HomeKitCameraActive.OFF)
          },
          ending: 'HomeKit Camera Active turning off',
        },
        {
          end: ({ services }: Opened): void => {
            services['cameraCapabilities:cameraCapabilities']!.getCharacteristic(Characteristic.ManuallyDisabled).updateValue(1)
          },
          ending: 'the camera manually disabled',
        },
        {
          end: ({ camera }: Opened): void => camera.updateSourceState('away'),
          ending: 'the camera\'s source stated away',
        },
        {
          end: ({ accessoryUUID, camera }: Opened): void => camera.handleAccessoryContext({
            accessoryInformation: new Service.AccessoryInformation('Camera') as AccessoryInformation,
            accessoryUUID,
            published: false,
            username: undefined,
          }),
          ending: 'the accessory\'s unpublish',
        },
        {
          end: ({ camera }: Opened): void => camera.handleFactoryReset(),
          ending: 'a factory reset',
        },
        {
          end: ({ camera }: Opened): void => camera.handleControllerRemoved(),
          ending: 'the controller\'s removal',
        },
        {
          end: ({ recorder }: Opened): void => recorder.lapsed(),
          ending: 'a long gap',
        },
        {
          end: (opened: Opened): void => opened.stream().write(resized(128, 72)),
          ending: 'a changed description',
        },
      ])('leaves no listener on the signal its shouldRecord answered once its recording ends at $ending', async ({ end }) => {
        const event = new AbortController()
        const opened = await recording({}, undefined, () => event.signal)
        const open = getEventListeners(event.signal, 'abort').length

        end(opened)
        await settle()

        expect([open, opened.ends.length, getEventListeners(event.signal, 'abort').length]).toEqual([1, 1, 0])
      })

      it('ends no recording inside its signal\'s abort, and ends it in the microtask after the abort returns', async () => {
        const event = new AbortController()
        const opened = await recording({}, undefined, () => event.signal)

        event.abort()

        const inside = opened.ends.length

        await Promise.resolve()

        expect([
          inside,
          opened.ends.map(({ outcome }) => outcome),
        ]).toEqual([
          0,
          ['aborted'],
        ])
      })

      it('raises one library-failure problem for the end its signal\'s abort asks for that throws, and no uncaught exception', async () => {
        const event = new AbortController()
        const opened = await recording({}, undefined, () => event.signal)
        const end = vi.spyOn(opened.recorder as unknown as { end: () => void }, 'end').mockImplementation(() => {
          throw new Error('The end failed.')
        })

        event.abort()
        await settle()
        end.mockRestore()

        expect(alertsOf(opened)).toEqual([
          {
            kind: 'library-failure',
            level: 'error',
            sensorUUID: SENSOR_UUID,
            sentence: expect.stringContaining(`The recording of stream 1 of the video tier 1 of the video sensor "${SENSOR_UUID}" failed to end as its `
              + 'plugin\'s signal aborted: Error: The end failed.'),
            tierId: 1,
          },
        ])
      })

      it('leaves a later recording\'s segment in progress open where an earlier recording\'s signal aborts, that recording ends and the next is served in '
        + 'the same turn', async () => {
        const first = new AbortController()
        const answers = [first.signal, new AbortController().signal]
        const opened = await recording({}, undefined, () => answers.shift()!)

        first.abort()
        opened.recorder.acknowledgeStream(1)

        const second = read(opened.recorder.handleRecordingStreamRequest(2))

        await settle()

        expect([
          opened.ends.map(({ outcome, streamId }) => [outcome, streamId]),
          second.packets.map(({ isLast }) => isLast),
          second.done,
        ]).toEqual([
          [
            ['ended', 1],
          ],
          [false],
          false,
        ])
      })

      it('ends a recording as it starts where its signal aborts inside a recording-started listener, after every listener has heard the start: its '
        + 'initialization segment, then a close naming CANCELLED, no keeper of a tier on demand raised and no listener left', async () => {
        const event = new AbortController()
        const opened = ready({
          onDemand: [2],
          shouldRecord: () => event.signal,
          tierIds: [1, 2],
        })
        const told: string[] = []

        opened.camera.on('recording-started', () => event.abort())
        opened.camera.on('recording-started', () => told.push('started'))
        opened.camera.on('recording-ended', ({ outcome }) => told.push(`ended ${outcome}`))

        const reading = read(opened.recorder.handleRecordingStreamRequest(1))

        await settle()

        expect([
          told,
          reading.packets.map(({ isLast }) => isLast),
          closeOf(reading),
          streamsOf(opened.delegate, 2).length,
          getEventListeners(event.signal, 'abort').length,
        ]).toEqual([
          ['started', 'ended aborted'],
          [false],
          HDSProtocolSpecificErrorReason.CANCELLED,
          0,
          0,
        ])
      })

      it.each([
        {
          end: ({ allow }: Rig): void => allow(false),
          ending: 'stops the recorder',
        },
        {
          end: ({ camera }: Rig): void => camera.handleFactoryReset(),
          ending: 'resets the camera',
        },
        {
          end: ({ camera }: Rig): void => camera.handleControllerRemoved(),
          ending: 'removes the camera',
        },
      ])('leaves no listener on the signal its shouldRecord answered where a recording-started listener $ending, ending the recording before its '
        + 'signal is read', async ({ end }) => {
        const event = new AbortController()
        const opened = ready({
          shouldRecord: () => event.signal,
        })

        opened.camera.on('recording-started', () => end(opened))

        const reading = read(opened.recorder.handleRecordingStreamRequest(1))

        await settle()

        expect([
          opened.ends.map(({ outcome }) => outcome),
          reading.done,
          getEventListeners(event.signal, 'abort').length,
        ]).toEqual([
          ['cancelled'],
          true,
          0,
        ])
      })

      it('holds one listener at a time on a signal answered for two recordings in turn, and ends the open recording of each camera the signal was '
        + 'answered for', async () => {
        const event = new AbortController()
        const opened = await recording({}, undefined, () => event.signal)
        const listening = [getEventListeners(event.signal, 'abort').length]

        opened.recorder.acknowledgeStream(1)
        listening.push(getEventListeners(event.signal, 'abort').length)
        read(opened.recorder.handleRecordingStreamRequest(2))
        listening.push(getEventListeners(event.signal, 'abort').length)

        const other = await recording({}, undefined, () => event.signal)

        listening.push(getEventListeners(event.signal, 'abort').length)
        event.abort()
        await settle()

        expect([
          listening,
          opened.ends.map(({ outcome, streamId }) => [outcome, streamId]),
          other.ends.map(({ outcome, streamId }) => [outcome, streamId]),
          getEventListeners(event.signal, 'abort').length,
        ]).toEqual([
          [1, 0, 1, 2],
          [
            ['ended', 1],
            ['aborted', 2],
          ],
          [
            ['aborted', 1],
          ],
          0,
        ])
      })

      it('ends a recording its shouldRecord bounds with AbortSignal.timeout as the bound passes, and not before', async () => {
        vi.useFakeTimers({
          toFake: ['setTimeout', 'clearTimeout', 'performance'],
        })
        fakeTimeoutSignals()

        const opened = await recording({}, undefined, () => AbortSignal.timeout(5000))

        await vi.advanceTimersByTimeAsync(4999)

        const before = opened.ends.length

        await vi.advanceTimersByTimeAsync(1)

        expect([
          before,
          opened.ends.map(({ outcome }) => outcome),
        ]).toEqual([
          0,
          ['aborted'],
        ])
      })
    })
  })

  describe('a camera that buffers its tiers beside a camera on demand', () => {
    it('leaves the demand standing at a recording\'s end with motion not raised while recording is allowed', async () => {
      const opened = rig({ prebuffer: 1 })

      initialize(opened.stream())
      frames(opened.stream(), 0, 2)
      read(opened.recorder.handleRecordingStreamRequest(1))
      opened.recorder.acknowledgeStream(1)
      await settle()

      expect([
        opened.ends.map(({ outcome }) => outcome),
        streamsOf(opened.delegate).length,
        endsOf(opened.delegate),
      ]).toEqual([
        ['ended'],
        1,
        0,
      ])
    })

    it('leaves the demand standing at motion\'s fall with no recording open', async () => {
      const opened = rig({ prebuffer: 1 })

      opened.camera.updateMotionDetected(true)
      opened.camera.updateMotionDetected(false)
      await settle()

      expect([
        streamsOf(opened.delegate).length,
        endsOf(opened.delegate),
      ]).toEqual([1, 0])
    })

    it.each([
      { prebuffer: 1, supply: 'a buffered tier' },
      { prebuffer: undefined, supply: 'a tier on demand marked keepRunning' },
    ])('carries a recording that has opened across its stream\'s failure on $supply, telling of no end, and resumes it at the next keyframe the keeper\'s '
      + 'next ask brings', async ({ prebuffer }) => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      const opened = rig({ prebuffer })

      initialize(opened.stream())
      frames(opened.stream(), 0, 2)

      const reading = read(opened.recorder.handleRecordingStreamRequest(1))

      frames(opened.stream(), 2, 160)
      await settle()

      const before = segmentsOf(reading).length

      opened.stream().fail('The camera went away.')
      await vi.advanceTimersByTimeAsync(1000)
      initialize(opened.stream())
      frames(opened.stream(), 0, 160)
      await settle()

      expect([
        before,
        opened.ends,
        streamsOf(opened.delegate).length,
        segmentsOf(reading).length > before + 1,
      ]).toEqual([1, [], 2, true])
    })

    /* A recording at a prebuffer of a second that has sent its initialization segment and no media segment, the second and a half of frames the ready
     * buffer holds closing no segment at the four-second target. The hub's client opened it, and reads what the camera sent.
     */
    async function initialized(): Promise<Rig & { client: DataStreamClient }> {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })

      const opened = ready({ prebuffer: 1000 })
      const client = await DataStreamClient.connect(opened.camera.recordingManagement!.dataStreamManagement)

      openRecording(client, 1)
      await settle()

      return { ...opened, client }
    }

    it.each([
      {
        closing: 'recording turned off',
        end: (opened: Rig): void => opened.allow(false),
        failure: [],
        outcome: 'cancelled',
        reason: HDSProtocolSpecificErrorReason.CANCELLED,
      },
      {
        closing: 'a long gap whose close of the segment in progress throws',
        end: (opened: Rig): void => {
          vi.spyOn(opened.buffer()!, 'walk').mockImplementation(() => {
            throw new Error('The walk failed.')
          })
          vi.advanceTimersByTime(10000)
        },
        failure: ['library-failure'],
        outcome: 'gap',
        reason: HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE,
      },
      {
        closing: 'a throw from its own call as a place',
        end: (opened: Rig): void => {
          vi.spyOn(opened.buffer()!, 'walk').mockImplementation(() => {
            throw new Error('The walk failed.')
          })
          frames(opened.stream(), 45, 46)
        },
        failure: ['library-failure'],
        outcome: 'failed',
        reason: HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE,
      },
    ])('closes to the hub with a reason, and no end marker, a buffered recording that has sent no media segment at $closing', async ({
      end,
      failure,
      outcome,
      reason,
    }) => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      const opened = await initialized()

      end(opened)
      await settle()

      expect([
        opened.ends.map(ended => [ended.outcome, ended.segments]),
        opened.alerts.map(({ kind }) => kind).filter(kind => kind === 'library-failure'),
        opened.client.events(Protocols.DATA_SEND, Topics.DATA).map(({ endOfStream }) => endOfStream),
        opened.client.events(Protocols.DATA_SEND, Topics.CLOSE).map(({ reason: named }) => named),
      ]).toEqual([
        [
          [outcome, 0],
        ],
        failure,
        [false],
        [reason],
      ])
    })

    it('sends the segment in progress as it stands as its last fragment, marked as the end of the stream, at a plain long gap after the initialization '
      + 'segment alone, as a gap of one segment', async () => {
      const opened = await initialized()

      vi.advanceTimersByTime(10000)
      await settle()

      expect([
        opened.ends.map(ended => [ended.outcome, ended.segments]),
        opened.client.events(Protocols.DATA_SEND, Topics.DATA).map(({ endOfStream }) => endOfStream),
        opened.client.events(Protocols.DATA_SEND, Topics.CLOSE),
      ]).toEqual([
        [
          ['gap', 1],
        ],
        [false, true],
        [],
      ])
    })
  })

  describe('on demand', () => {
    // The NTP time of 2026-11-12T00:00:00.000Z, which a stream states for its picture's decode time zero, and that moment as a wall clock.
    const CLOCK = 0xEE9F800000000000n
    const MOMENT = Date.parse('2026-11-12T00:00:00.000Z')

    /* An on-demand camera whose recorded tier no reason holds until a hub's open, unless the row marks it kept running, Motion Detected raised where the
     * row says, the clock faked, and a hub's client connected to its recording management. The start's bound is routed through the faked clock unless
     * the row leaves it unbounded, on the runtime's own timer, which the faked clock neither runs nor counts: a row that reads the faked clock's count of
     * timers does.
     */
    async function demanding({ bounded = true, kept = false, motion = false, shouldRecord }: {
      bounded?: boolean
      kept?: boolean
      motion?: boolean
      shouldRecord?: CameraBufferRecordingOptions['shouldRecord']
    } = {}): Promise<Rig & { client: DataStreamClient }> {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })

      if (bounded) {
        fakeTimeoutSignals()
      }

      vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      const made = rig({ kept, shouldRecord })

      if (motion) {
        made.camera.updateMotionDetected(true)
      }

      const client = await DataStreamClient.connect(made.camera.recordingManagement!.dataStreamManagement)

      return { ...made, client }
    }

    // A hub's close of the recording stream given, with the reason given.
    function hubClose(client: DataStreamClient, streamId: number, reason: HDSProtocolSpecificErrorReason): void {
      client.event(Protocols.DATA_SEND, Topics.CLOSE, { reason, streamId })
    }

    // The data events the hub received of a stream, and the reasons of the closes it received.
    function dataOf(client: DataStreamClient, streamId = 1): Record<string, any>[] {
      return client.events(Protocols.DATA_SEND, Topics.DATA).filter(event => event.streamId === streamId)
    }

    function closesOf(client: DataStreamClient): HDSProtocolSpecificErrorReason[] {
      return client.events(Protocols.DATA_SEND, Topics.CLOSE).map(({ reason }) => reason as HDSProtocolSpecificErrorReason)
    }

    // The recording management's stream of the recorded sensor, absent once none stands.
    function recordingStreamOf({ camera }: Rig): unknown {
      // @ts-expect-error: private access
      return camera.recordingManagement?.recordingStreams.get(SENSOR_UUID)
    }

    // Writes a stream's initialization segment and a keyframe a decoder can read.
    function picture(stream: TierStream): void {
      initialize(stream)
      frames(stream, 0, 1)
    }

    // The moments of the delegate's starts from the moment given, each start refused at once and recorded at its moment.
    function refusing(delegate: ScriptedTierDelegate): () => number[] {
      const from = performance.now()
      const moments: number[] = []

      delegate.tierDemandStarted.mockImplementation(async () => {
        moments.push(performance.now() - from)
        throw new Error('The camera is busy.')
      })

      return () => moments
    }

    /* The faked clock's count of timers a millisecond before a waiting recording's failsafe would fall, 30 seconds after the open made at the moment given,
     * and the ends told once that moment has passed: an end that left the failsafe standing leaves it among those timers.
     */
    async function atFailsafe({ ends }: Rig, open: number): Promise<number[]> {
      await vi.advanceTimersByTimeAsync(open + 29999 - performance.now())

      const pending = vi.getTimerCount()

      await vi.advanceTimersByTimeAsync(1)

      return [pending, ends.length]
    }

    it('answers a hub\'s open with success and sends nothing, telling recording-started at once and then calling tierDemandStarted once for the recorded '
      + 'tier, and refuses as busy an open shouldRecord declines and one out of service, starting nothing', async () => {
      const answers = [true, false]
      const opened = await demanding({
        shouldRecord: () => answers.shift()!,
      })
      const told: string[] = []
      const start = opened.delegate.tierDemandStarted.getMockImplementation()!

      opened.camera.on('recording-started', () => told.push('started'))
      opened.delegate.tierDemandStarted.mockImplementation(async (stream, signal) => {
        told.push(`started ${stream.tier.sensorUUID} ${stream.tier.id}`)
        await start(stream, signal)
      })
      await settle()

      const unopened = streamsOf(opened.delegate).length
      const admitted = openRecording(opened.client, 1)

      await settle()

      const answered = opened.client.answerTo(admitted)?.header.status
      const sent = dataOf(opened.client).length

      hubClose(opened.client, 1, HDSProtocolSpecificErrorReason.NORMAL)
      await settle()

      const declined = openRecording(opened.client, 2)

      await settle()
      opened.camera.updateSourceState('away')

      const away = openRecording(opened.client, 3)

      await settle()

      expect([
        unopened,
        answered,
        sent,
        told,
        opened.client.answerTo(declined)?.message,
        opened.client.answerTo(away)?.message,
        streamsOf(opened.delegate).length,
      ]).toEqual([
        0,
        HDSStatus.SUCCESS,
        0,
        ['started', `started ${SENSOR_UUID} 1`],
        { status: HDSProtocolSpecificErrorReason.BUSY },
        { status: HDSProtocolSpecificErrorReason.BUSY },
        1,
      ])
    })

    it('opens a waiting recording at the first decodable keyframe, its stream\'s initialization segment ending nothing and a keyframe a decoder cannot '
      + 'read passed over, its first segment leaving at the keyframe four seconds on and stamped when its opening keyframe was taken', async () => {
      const opened = rig({ kept: false })
      const admission = opened.recorder.admit(1) as Extract<RecordingAdmission, { admitted: true }>
      const reading = read(admission.serve())
      const stream = opened.stream()

      // The stream's description holds no parameter sets, its first keyframe carries none, and its keyframe of a second carries them in band.
      initialize(stream, { parameterSets: [] })
      frames(stream, 0, 30, { clock: CLOCK })
      await settle()

      const passed = reading.packets.length

      frames(stream, 30, 150, { clock: CLOCK, inBand: true })
      await settle()

      const before = reading.packets.length

      frames(stream, 150, 151, { clock: CLOCK, inBand: true })
      await settle()

      const [initialization, first] = reading.packets as RecorderPacket[]
      const moov = walkBoxes(initialization.data).boxes.find(({ type }) => type === 'moov')!
      const [video] = readTrackBoxes(initialization.data, moov)

      expect([
        passed,
        before,
        reading.packets.length,
        opened.ends,
        readTrackBoxParameterSets(initialization.data, video, { lengthSize: 4, limit: 16384 })?.units,
        first.wallClock,
      ]).toEqual([
        0,
        1,
        2,
        [],
        TIER_STREAM_PARAMETER_SETS,
        MOMENT + 1000,
      ])
    })

    it.each([
      {
        held: 'under keepRunning',
        made: (): Rig => rig(),
      },
      {
        held: 'by a viewer',
        made: (): Rig => {
          const opened = rig({ kept: false })
          // @ts-expect-error: private access
          const table = opened.recorder.options.tierTable(SENSOR_UUID) as TierTable

          table.joinFrames(table.videoTiers.get(1)!, 'video', {
            tierFailed: () => undefined,
          }, {
            take: () => undefined,
          })

          return opened
        },
      },
    ])('serves an open at once from the latest keyframe of a tier held $held, with no second tierDemandStarted', async ({ made }) => {
      const opened = made()

      initialize(opened.stream())
      frames(opened.stream(), 0, 45, { clock: CLOCK })

      const reading = read(opened.recorder.handleRecordingStreamRequest(1))

      await settle()

      const atOnce = reading.packets.length

      frames(opened.stream(), 45, 151, { clock: CLOCK })
      await settle()

      expect([
        atOnce,
        (reading.packets[1] as RecorderPacket).wallClock,
        streamsOf(opened.delegate).length,
      ]).toEqual([1, MOMENT + 1000, 1])
    })

    it('serves an open of a tier held under keepRunning while the pacer holds the tier\'s newest keyframe back from the buffer\'s head, that newest '
      + 'keyframe, its first segment carrying no picture before it', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })

      const opened = rig()

      // A second and a half written at one moment: the pacer holds the keyframe at a second back for a second, and the buffer, whose head moved onto
      // that keyframe, keeps the keyframe at nothing and the pictures after it apart before the head.
      initialize(opened.stream())
      frames(opened.stream(), 0, 45, { clock: CLOCK })

      const buffer = opened.buffer()!
      const kept = [
        buffer.head!.time / 1000,
        buffer.keyframeBefore(buffer.head!.order)!.time / 1000,
      ]
      const reading = read(opened.recorder.handleRecordingStreamRequest(1))

      await settle()

      const atOnce = reading.packets.length

      frames(opened.stream(), 45, 151, { clock: CLOCK })
      await settle()

      // The recording opens at the head and its first segment runs from the keyframe at a second to the keyframe at five, four seconds of pictures.
      expect([
        kept,
        atOnce,
        (reading.packets[1] as RecorderPacket).wallClock,
        segmentsOf(reading).map(({ video }) => video.length),
      ]).toEqual([
        [1000, 0],
        1,
        MOMENT + 1000,
        [120],
      ])
    })

    // A stream's one clock across its starts, stated three seconds behind the first start's moment: each start's stream hands over at once the video
    // its camera kept, which that clock states before the start, and then its live video in real time.
    const BEHIND = CLOCK - (3n << 32n)

    // Writes the frames from one index up to another in real time, the clock moving a frame's length before each.
    function inRealTime(stream: TierStream, from: number, to: number): void {
      for (let index = from; index < to; index++) {
        vi.advanceTimersByTime(100 / 3)
        frames(stream, index, index + 1, { clock: BEHIND, inBand: true })
      }
    }

    it('opens a waiting recording at the first decodable keyframe of the lead-up its stream brings, dated when that keyframe was taken, and ends nothing',
      async () => {
        vi.useFakeTimers({
          now: MOMENT,
          toFake: [
            'setTimeout',
            'clearTimeout',
            'performance',
            'Date',
          ],
        })

        const opened = rig({ kept: false })
        const admission = opened.recorder.admit(1) as Extract<RecordingAdmission, { admitted: true }>
        const reading = read(admission.serve())
        const stream = opened.stream()

        initialize(stream)
        frames(stream, 0, 90, { clock: BEHIND, inBand: true })
        inRealTime(stream, 90, 240)
        await settle()

        const [, first] = reading.packets as RecorderPacket[]

        expect([first.wallClock, opened.ends]).toEqual([MOMENT - 3000, []])
      })

    it('carries an opened recording across its stream\'s failure from the first keyframe the restart brings, its lead-up\'s, repeating the video the '
      + 'restart hands over again and leaving out none', async () => {
      vi.useFakeTimers({
        now: MOMENT,
        toFake: [
          'setTimeout',
          'clearTimeout',
          'performance',
          'Date',
        ],
      })
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      const opened = rig({ kept: false })
      const admission = opened.recorder.admit(1) as Extract<RecordingAdmission, { admitted: true }>
      const reading = read(admission.serve())

      initialize(opened.stream())
      frames(opened.stream(), 0, 90, { clock: BEHIND, inBand: true })
      inRealTime(opened.stream(), 90, 240)
      await settle()
      opened.stream().fail('The camera went away.')
      await vi.advanceTimersByTimeAsync(1000)

      // The keeper's ask a second after the failure raises the restart, whose stream hands over at once the video its camera kept since frame 195.
      const restart = opened.stream()

      initialize(restart)
      frames(restart, 195, 285, { clock: BEHIND, inBand: true })
      inRealTime(restart, 285, 435)
      await settle()

      const clocks = (reading.packets as RecorderPacket[]).slice(1).filter(({ data }) => data.length > 1).map(({ wallClock }) => wallClock! - MOMENT)
      const pictures = segmentsOf(reading).map(({ video }) => video.length)
      // A segment that starts after the one ahead of it ends, read from that segment's wall clock and its pictures at 30 a second, leaves a hole in the
      // clip. The third segment opens on the restart's first keyframe, which the camera took a second before the second segment's end.
      const holes = clocks.slice(1).filter((stated, index) => stated > clocks[index] + pictures[index] * 100 / 3)

      expect([
        restart.reason,
        clocks.slice(0, 3),
        holes,
        opened.ends,
      ]).toEqual([
        'recording',
        [-3000, 1000, 4000],
        [],
        [],
      ])
    })

    it('ends the sound of an opened recording whose Recording Audio Active turns off while it waits between runs after its stream\'s failure, the '
      + 'restart\'s segments carrying none', async () => {
      vi.useFakeTimers({
        now: MOMENT,
        toFake: [
          'setTimeout',
          'clearTimeout',
          'performance',
          'Date',
        ],
      })
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      const opened = rig({ kept: false })
      const admission = opened.recorder.admit(1) as Extract<RecordingAdmission, { admitted: true }>
      const reading = read(admission.serve())

      initialize(opened.stream())
      frames(opened.stream(), 0, 90, { clock: BEHIND, inBand: true })
      inRealTime(opened.stream(), 90, 240)
      await settle()
      opened.stream().fail('The camera went away.')
      await vi.advanceTimersByTimeAsync(1000)
      // The recording waits between runs, holding no keyframe, as the setting turns off, and the restart's first keyframe opens its next run.
      recordingAudioActive(opened).updateValue(false)

      const restart = opened.stream()

      initialize(restart)
      frames(restart, 195, 285, { clock: BEHIND, inBand: true })
      inRealTime(restart, 285, 435)
      await settle()

      expect(segmentsOf(reading).map(({ audio, video }) => [video.length, audio.length])).toEqual([
        [120, 200],
        [120, 200],
        [120, 0],
      ])
      expect(opened.ends).toEqual([])
    })

    it('carries on a recording whose sound ended when its stream\'s restart describes its sound anew, since it carries no sound to match', async () => {
      vi.useFakeTimers({
        now: MOMENT,
        toFake: [
          'setTimeout',
          'clearTimeout',
          'performance',
          'Date',
        ],
      })
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      const opened = rig({ kept: false })
      const admission = opened.recorder.admit(1) as Extract<RecordingAdmission, { admitted: true }>
      const reading = read(admission.serve())

      initialize(opened.stream())
      frames(opened.stream(), 0, 90, { clock: BEHIND, inBand: true })
      inRealTime(opened.stream(), 90, 240)
      await settle()
      opened.stream().fail('The camera went away.')
      await vi.advanceTimersByTimeAsync(1000)
      recordingAudioActive(opened).updateValue(false)

      // The restart's initialization segment states its sound at a timescale of 16000, a description the recording's opened sound track would not match.
      const restart = opened.stream()

      restart.write(retimed('soun', 16000))
      frames(restart, 195, 285, { clock: BEHIND, inBand: true })
      inRealTime(restart, 285, 435)
      await settle()

      expect(segmentsOf(reading).map(({ audio, video }) => [video.length, audio.length])).toEqual([
        [120, 200],
        [120, 200],
        [120, 0],
      ])
      expect(opened.ends).toEqual([])
    })

    // The reason each start of the recorded tier read, in the order of the starts.
    function reasonsOf({ delegate }: Rig): string[] {
      return streamsOf(delegate, 1).filter(({ tier }) => tier.sensorUUID === SENSOR_UUID).map(({ reason }) => reason)
    }

    it('states recording for the recorded tier at the start a hub\'s open makes and at its join after a failure while the recording is open', async () => {
      const opened = await demanding()

      openRecording(opened.client, 1)
      await settle()
      opened.stream().fail('The camera went away.')
      await vi.advanceTimersByTimeAsync(1000)

      expect([
        reasonsOf(opened),
        opened.ends,
      ]).toEqual([
        ['recording', 'recording'],
        [],
      ])
    })

    it('states recording for the recorded tier at its join after a failure once the recording has ended while Motion Detected stays raised', async () => {
      const opened = await demanding({ motion: true })

      openRecording(opened.client, 1)
      await settle()
      hubClose(opened.client, 1, HDSProtocolSpecificErrorReason.NORMAL)
      await settle()

      const ended = opened.ends.map(({ outcome }) => outcome)

      opened.stream().fail('The camera went away.')
      await vi.advanceTimersByTimeAsync(1000)

      expect([
        ended,
        reasonsOf(opened),
      ]).toEqual([
        ['ended'],
        ['recording', 'recording'],
      ])
    })

    it('states keepRunning for a recorded tier marked keepRunning at the start its context makes, a hub\'s open starting nothing, and recording at its '
      + 'join after a failure while the recording is open', async () => {
      const opened = await demanding({ kept: true })

      await settle()
      openRecording(opened.client, 1)
      await settle()

      const atOpen = reasonsOf(opened)

      opened.stream().fail('The camera went away.')
      await vi.advanceTimersByTimeAsync(1000)

      expect([
        atOpen,
        reasonsOf(opened),
      ]).toEqual([
        ['keepRunning'],
        ['keepRunning', 'recording'],
      ])
    })

    it('ends a waiting recording at a hub\'s normal close as ended with no segment and nothing sent, and with motion not raised ends the demand, leaving '
      + 'no failsafe standing', async () => {
      const opened = await demanding({ bounded: false })
      const events = captureDebugEvents('HAP-NodeJS:Camera:BufferRecorder')
      const open = performance.now()

      openRecording(opened.client, 1)
      await settle()
      hubClose(opened.client, 1, HDSProtocolSpecificErrorReason.NORMAL)
      await settle()

      expect([
        opened.ends,
        dataOf(opened.client),
        events.filter(({ kind }) => kind === 'recording-ended').map(({ dropped, seconds }) => ({ dropped, seconds })),
        endsOf(opened.delegate),
      ]).toEqual([
        [
          {
            outcome: 'ended',
            reason: HDSProtocolSpecificErrorReason.NORMAL,
            segments: 0,
            sensorUUID: SENSOR_UUID,
            streamId: 1,
            tierIds: [1],
          },
        ],
        [],
        [
          {
            dropped: 0,
            seconds: 0,
          },
        ],
        1,
      ])
      expect(await atFailsafe(opened, open)).toEqual([0, 1])
    })

    it.each([
      { cleared: false, ended: 0, motion: 'raised' },
      { cleared: true, ended: 1, motion: 'cleared before the close' },
    ])('ends a waiting recording at a hub\'s TIMEOUT close 16.5 seconds on as failed with one warning, motion $motion, and serves the hub\'s second open '
      + 'at once from the stream\'s latest keyframe where motion kept it', async ({ cleared, ended }) => {
      const opened = await demanding({ motion: true })
      const events = captureDebugEvents('HAP-NodeJS:Camera:BufferRecorder')

      openRecording(opened.client, 1)
      await settle()
      await vi.advanceTimersByTimeAsync(16500)

      if (cleared) {
        opened.camera.updateMotionDetected(false)
      }

      hubClose(opened.client, 1, HDSProtocolSpecificErrorReason.TIMEOUT)
      await settle()

      expect([
        opened.starts.length,
        opened.ends.map(({ outcome, reason, segments }) => [outcome, reason, segments]),
        timedOut(opened),
        events.filter(({ kind }) => kind === 'recording-ended').map(({ dropped, seconds }) => [dropped, seconds]),
        endsOf(opened.delegate),
      ]).toEqual([
        1,
        [
          ['failed', HDSProtocolSpecificErrorReason.TIMEOUT, 0],
        ],
        ['no-picture'],
        [
          [0, 0],
        ],
        ended,
      ])

      if (cleared) {
        return
      }

      await vi.advanceTimersByTimeAsync(5000)
      picture(opened.stream())
      openRecording(opened.client, 2)
      await settle()

      expect([
        dataOf(opened.client, 2).length,
        streamsOf(opened.delegate).length,
      ]).toEqual([1, 1])
    })

    it('names no-keyframe on the recording-timed-out warning of a waiting recording whose stream brings pictures and no decodable keyframe until a '
      + 'hub\'s TIMEOUT close 16.5 seconds on', async () => {
      const opened = await demanding()

      openRecording(opened.client, 1)
      await settle()

      const stream = opened.stream()

      // Half a second of frames at each half second of the clock through 16 seconds, its keyframes and its description holding no parameter sets.
      initialize(stream, { parameterSets: [] })
      frames(stream, 0, 15)

      for (let index = 15; index < 495; index += 15) {
        await vi.advanceTimersByTimeAsync(500)
        frames(stream, index, index + 15)
      }

      await vi.advanceTimersByTimeAsync(500)
      hubClose(opened.client, 1, HDSProtocolSpecificErrorReason.TIMEOUT)
      await settle()

      expect([
        opened.ends.map(({ outcome, reason, segments }) => [outcome, reason, segments]),
        timedOut(opened),
      ]).toEqual([
        [
          ['failed', HDSProtocolSpecificErrorReason.TIMEOUT, 0],
        ],
        ['no-keyframe'],
      ])
    })

    it('ends a waiting recording at its connection\'s close as failed with no reason, and ends the demand, leaving no failsafe standing', async () => {
      const opened = await demanding({ bounded: false })
      const open = performance.now()

      openRecording(opened.client, 1)
      await settle()
      opened.client.closeSocket()
      await settle()

      expect([
        opened.ends,
        endsOf(opened.delegate),
      ]).toStrictEqual([
        [
          {
            outcome: 'failed',
            segments: 0,
            sensorUUID: SENSOR_UUID,
            streamId: 1,
            tierIds: [1],
          },
        ],
        1,
      ])
      expect(await atFailsafe(opened, open)).toEqual([0, 1])
    })

    it.each([
      {
        closes: [HDSProtocolSpecificErrorReason.CANCELLED],
        stop: ({ allow }: Rig): void => allow(false),
        stopping: 'Recording Active off',
      },
      {
        closes: [HDSProtocolSpecificErrorReason.CANCELLED],
        stop: ({ services }: Rig): void => {
          services['cameraCapabilities:cameraCapabilities']!.getCharacteristic(Characteristic.ManuallyDisabled).updateValue(1)
        },
        stopping: 'Manually Disabled',
      },
      {
        closes: [HDSProtocolSpecificErrorReason.NOT_ALLOWED],
        stop: ({ camera }: Rig): void => {
          camera.recordingManagement!.operatingModeService.getCharacteristic(Characteristic.HomeKitCameraActive)
            .updateValue(Characteristic.HomeKitCameraActive.OFF)
        },
        stopping: 'HomeKit Camera Active off',
      },
      {
        closes: [HDSProtocolSpecificErrorReason.CANCELLED],
        stop: ({ camera }: Rig): void => camera.updateSourceState('away'),
        stopping: 'the source stated away',
      },
      {
        closes: [HDSProtocolSpecificErrorReason.CANCELLED],
        stop: ({ accessoryUUID, camera }: Rig): void => camera.handleAccessoryContext({
          accessoryInformation: new Service.AccessoryInformation('Camera') as AccessoryInformation,
          accessoryUUID,
          published: false,
          username: undefined,
        }),
        stopping: 'the unpublish',
      },
      {
        closes: [HDSProtocolSpecificErrorReason.CANCELLED],
        stop: ({ camera }: Rig): void => camera.handleFactoryReset(),
        stopping: 'a factory reset',
      },
      {
        closes: [HDSProtocolSpecificErrorReason.CANCELLED],
        stop: ({ camera }: Rig): void => camera.handleControllerRemoved(),
        stopping: 'the removal',
      },
    ])('ends a waiting recording at $stopping as cancelled once, the demand ended and no recording stream left, the hub sent no data, leaving no '
      + 'failsafe standing', async ({
      closes,
      stop,
    }) => {
      const opened = await demanding({ bounded: false })
      const management = opened.camera.recordingManagement!
      const open = performance.now()

      openRecording(opened.client, 1)
      await settle()
      stop(opened)
      await settle()

      expect([
        opened.ends.map(({ outcome }) => outcome),
        endsOf(opened.delegate),
        // @ts-expect-error: private access
        management.recordingStreams.get(SENSOR_UUID),
        dataOf(opened.client),
        closesOf(opened.client),
      ]).toEqual([
        ['cancelled'],
        1,
        undefined,
        [],
        closes,
      ])
      expect(await atFailsafe(opened, open)).toEqual([0, 1])
    })

    it('closes an opened recording that has sent its initialization segment and no media segment as cancelled at Recording Active off, sending no end '
      + 'marker', async () => {
      const opened = await demanding()

      openRecording(opened.client, 1)
      await settle()
      picture(opened.stream())
      await settle()
      opened.allow(false)
      await settle()

      expect([
        opened.ends.map(({ outcome, segments }) => [outcome, segments]),
        dataOf(opened.client).map(({ endOfStream, packets: [{ metadata }] }) => [metadata.dataType, endOfStream]),
        closesOf(opened.client),
        recordingStreamOf(opened),
      ]).toEqual([
        [
          ['cancelled', 0],
        ],
        [
          ['mediaInitialization', false],
        ],
        [HDSProtocolSpecificErrorReason.CANCELLED],
        undefined,
      ])
    })

    describe('its failsafe', () => {
      // The end of a waiting recording the failsafe ends, which carries no reason.
      const FAILED = {
        outcome: 'failed',
        segments: 0,
        sensorUUID: SENSOR_UUID,
        streamId: 1,
        tierIds: [1],
      }

      it('ends a waiting recording at its signal\'s abort as aborted with no reason, closed with CANCELLED, leaving no failsafe standing', async () => {
        const event = new AbortController()
        const opened = await demanding({
          bounded: false,
          shouldRecord: () => event.signal,
        })
        const open = performance.now()

        openRecording(opened.client, 1)
        await settle()
        event.abort()
        await settle()

        expect([
          opened.ends,
          closesOf(opened.client),
        ]).toStrictEqual([
          [
            {
              outcome: 'aborted',
              segments: 0,
              sensorUUID: SENSOR_UUID,
              streamId: 1,
              tierIds: [1],
            },
          ],
          [HDSProtocolSpecificErrorReason.CANCELLED],
        ])
        expect(await atFailsafe(opened, open)).toEqual([0, 1])
      })

      it('keeps a waiting recording through a refused first start, the keeper\'s ask after its first wait serving it from the next start\'s stream',
        async () => {
          const opened = await demanding()

          opened.delegate.tierDemandStarted.mockRejectedValueOnce(new Error('The camera is busy.'))
          openRecording(opened.client, 1)
          await settle()

          const refused = [opened.ends.length, streamsOf(opened.delegate).length]

          await vi.advanceTimersByTimeAsync(1000)
          picture(opened.stream())
          await settle()

          expect([
            refused,
            streamsOf(opened.delegate).length,
            dataOf(opened.client).map(({ packets: [{ metadata }] }) => metadata.dataType),
            opened.ends,
          ]).toEqual([
            [0, 1],
            2,
            ['mediaInitialization'],
            [],
          ])
        })

      it.each([
        {
          asked: [
            0,
            1000,
            3000,
            7000,
            15000,
            31000,
            61000,
          ],
          motion: true,
        },
        {
          asked: [0, 1000, 3000, 7000, 15000],
          motion: false,
        },
      ])('ends a waiting recording whose starts keep refusing 30 seconds after its open, still waiting at 29.999 seconds, as failed with no reason and '
        + 'closed with UNEXPECTED_FAILURE, motion raised $motion', async ({ asked, motion }) => {
        const opened = await demanding({ motion })
        const moments = refusing(opened.delegate)

        openRecording(opened.client, 1)
        await settle()
        await vi.advanceTimersByTimeAsync(29999)

        const waiting = [opened.ends.length, moments().length]

        await vi.advanceTimersByTimeAsync(1)

        const ended = opened.ends.map(end => ({ ...end }))

        await vi.advanceTimersByTimeAsync(31000)

        expect([
          waiting,
          ended,
          closesOf(opened.client),
          opened.alerts.filter(({ kind }) => kind === 'plugin-failure').length,
          opened.alerts.filter(({ kind }) => kind === 'tier-failed').length,
          moments(),
        ]).toStrictEqual([
          [0, 5],
          [FAILED],
          [HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE],
          asked.length,
          1,
          asked,
        ])
      })

      // The start's cut falls at the failsafe's moment too, and either may run first: the row reads the end and the close alone, which both orders give.
      it('ends a waiting recording whose start never settles 30 seconds after its open, still waiting at 29.999 seconds, closed with UNEXPECTED_FAILURE',
        async () => {
          const opened = await demanding()

          pendingStart(opened.delegate)
          openRecording(opened.client, 1)
          await settle()
          await vi.advanceTimersByTimeAsync(29999)

          const waiting = opened.ends.length

          await vi.advanceTimersByTimeAsync(1)

          expect([
            waiting,
            opened.ends,
            closesOf(opened.client),
          ]).toStrictEqual([
            0,
            [FAILED],
            [HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE],
          ])
        })

      it('ends a waiting recording whose start settled 5 seconds after its open and brought no picture 30 seconds after its open, before that stream\'s '
        + 'first-sample failure, still waiting at 29.999 seconds', async () => {
        const opened = await demanding()
        const pending = pendingStart(opened.delegate)

        openRecording(opened.client, 1)
        await settle()
        await vi.advanceTimersByTimeAsync(5000)
        pending.resolve()
        await vi.advanceTimersByTimeAsync(24999)

        const waiting = opened.ends.length

        await vi.advanceTimersByTimeAsync(1)

        expect([
          waiting,
          opened.ends,
          closesOf(opened.client),
        ]).toStrictEqual([
          0,
          [FAILED],
          [HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE],
        ])
      })

      it('ends a waiting recording whose stream brings pictures and no decodable keyframe 30 seconds after its open, those pictures moving its clocks on, '
        + 'still waiting at 29.999 seconds', async () => {
        const opened = await demanding()

        openRecording(opened.client, 1)
        await settle()

        const stream = opened.stream()

        // Half a second of frames at each half second of the clock through 29.5 seconds, its keyframes and its description holding no parameter sets.
        initialize(stream, { parameterSets: [] })
        frames(stream, 0, 15)

        for (let index = 15; index < 900; index += 15) {
          await vi.advanceTimersByTimeAsync(500)
          frames(stream, index, index + 15)
        }

        await vi.advanceTimersByTimeAsync(499)

        const waiting = opened.ends.length

        await vi.advanceTimersByTimeAsync(1)

        expect([
          waiting,
          opened.ends,
          closesOf(opened.client),
        ]).toStrictEqual([
          0,
          [FAILED],
          [HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE],
        ])
      })

      it('ends a waiting recording whose open joins a failed demand another holder keeps 30 seconds after its open, calling no tierDemandStarted, still '
        + 'waiting at 29.999 seconds', async () => {
        const opened = await demanding()
        // @ts-expect-error: private access
        const table = opened.recorder.options.tierTable(SENSOR_UUID) as TierTable

        // A hold of the tier table's joins the tier a second before the open, its start settling at once, and keeps the demand once its stream fails:
        // that second keeps the hold's own start bound and first-sample bound off the failsafe's moment.
        table.hold(table.videoTiers.get(1)!, {
          tierFailed: () => undefined,
        }, 'recording')
        opened.stream().fail('The camera went away.')
        await vi.advanceTimersByTimeAsync(1000)
        openRecording(opened.client, 1)
        await settle()

        const joined = streamsOf(opened.delegate).length

        await vi.advanceTimersByTimeAsync(29999)

        const waiting = opened.ends.length

        await vi.advanceTimersByTimeAsync(1)

        expect([
          joined,
          waiting,
          opened.ends,
          closesOf(opened.client),
        ]).toStrictEqual([
          1,
          0,
          [FAILED],
          [HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE],
        ])
      })

      // Each arm writes what it writes of the stream before the open and after it, and the row then writes half a second of frames at each half second of
      // the clock until 31 seconds after the open: one recording opens at its first decodable keyframe, its stream started a second after the open, and one
      // opens inside its serve on a tier kept running, a second of its stream written before the open.
      it.each([
        {
          after: async (opened: Rig): Promise<void> => {
            await vi.advanceTimersByTimeAsync(1000)
            initialize(opened.stream())
          },
          before: async (): Promise<void> => undefined,
          kept: false,
          opening: 'opens at its first decodable keyframe',
        },
        {
          after: async (): Promise<void> => undefined,
          before: async (opened: Rig, write: () => Promise<void>): Promise<void> => {
            initialize(opened.stream())
            await write()
            await write()
          },
          kept: true,
          opening: 'opens in its serve on a kept tier',
        },
      ])('leaves no failsafe standing on a recording that $opening, which tells no end and receives no close through 31 seconds from the open as its '
        + 'media segments leave', async ({ after, before, kept }) => {
        const opened = await demanding({ kept })
        let next = 0
        // Half a second of frames, and then half a second of the clock.
        const write = async (): Promise<void> => {
          frames(opened.stream(), next, next + 15)
          next += 15
          await vi.advanceTimersByTimeAsync(500)
        }

        await before(opened, write)

        const open = performance.now()

        openRecording(opened.client, 1)
        await settle()
        await after(opened)

        while (performance.now() - open < 31000) {
          await write()
        }

        expect([
          opened.ends,
          closesOf(opened.client),
          dataOf(opened.client).some(({ packets: [{ metadata }] }) => metadata.dataType === 'mediaFragment'),
        ]).toEqual([
          [],
          [],
          true,
        ])
      })

      it('keeps a second open waiting through the cut of a start the first open made, which falls 8.5 seconds into its wait, and serves it from the '
        + 'keeper\'s next ask', async () => {
        const opened = await demanding({ motion: true })

        pendingStart(opened.delegate)
        openRecording(opened.client, 1)
        await settle()
        await vi.advanceTimersByTimeAsync(16500)
        hubClose(opened.client, 1, HDSProtocolSpecificErrorReason.TIMEOUT)
        await vi.advanceTimersByTimeAsync(5000)
        openRecording(opened.client, 2)
        await settle()

        const joined = streamsOf(opened.delegate).length

        await vi.advanceTimersByTimeAsync(9000)

        const cut = opened.ends.length

        await vi.advanceTimersByTimeAsync(500)
        picture(opened.stream())
        await settle()

        expect([
          joined,
          cut,
          streamsOf(opened.delegate).length,
          opened.ends.map(({ outcome, streamId }) => [outcome, streamId]),
          dataOf(opened.client, 2).length,
        ]).toEqual([
          1,
          1,
          2,
          [
            ['failed', 1],
          ],
          1,
        ])
      })

      // Each arm makes its failure before the open, and answers how the row settles a start the arm left pending, within the keeper's first wait.
      it.each([
        {
          failure: 'a stream failed inside tierDemandStarted',
          made: (opened: Rig): (() => void) => {
            opened.delegate.tierDemandStarted.mockImplementationOnce(async (stream) => {
              stream.fail('The camera went away.')
            })

            return () => undefined
          },
        },
        {
          failure: 'a demand found failed at the join',
          made: (opened: Rig): (() => void) => {
            // @ts-expect-error: private access
            const table = opened.recorder.options.tierTable(SENSOR_UUID) as TierTable
            const pending = pendingStart(opened.delegate)
            const hold = table.hold(table.videoTiers.get(1)!, {
              tierFailed: () => undefined,
            }, 'recording')

            opened.stream().fail('The camera went away.')
            hold.release()

            return () => pending.resolve()
          },
        },
      ])('keeps a waiting recording through $failure, telling of its start and of no end, the keeper\'s ask after its first wait serving it', async ({
        made,
      }) => {
        const opened = await demanding()
        const settleStart = made(opened)

        openRecording(opened.client, 1)
        await settle()

        const waiting = [opened.starts.length, opened.ends.length]

        await vi.advanceTimersByTimeAsync(500)
        settleStart()
        await vi.advanceTimersByTimeAsync(500)
        picture(opened.stream())
        await settle()

        expect([
          waiting,
          dataOf(opened.client).length,
          opened.ends,
        ]).toEqual([
          [1, 0],
          1,
          [],
        ])
      })

      it('asks in the serving of a second open while the keeper waits to ask again after refused starts, and again a second on, one tier-failed standing '
        + 'across both opens', async () => {
        const opened = await demanding({ motion: true })
        const moments = refusing(opened.delegate)

        openRecording(opened.client, 1)
        await settle()
        await vi.advanceTimersByTimeAsync(16500)
        hubClose(opened.client, 1, HDSProtocolSpecificErrorReason.TIMEOUT)
        await vi.advanceTimersByTimeAsync(5000)

        const before = moments().length

        openRecording(opened.client, 2)
        await settle()

        const inServing = moments().slice(before)

        await vi.advanceTimersByTimeAsync(1000)

        expect([
          inServing,
          moments().slice(before),
          opened.alerts.filter(({ kind }) => kind === 'tier-failed').length,
        ]).toEqual([
          [21500],
          [21500, 22500],
          1,
        ])
      })

      /* Each arm writes its last frames at a moment from the open, the keeper's gap falling 10 seconds after them, and reads the recording a millisecond
       * before one moment and again at a later one: a gap 12.5 seconds after the open, read before it and a second past it as the keeper asks again,
       * still waiting, and a gap 28.5 seconds after the open, whose ask a second later raises a second demand, read still waiting before the failsafe's
       * moment and ended by the failsafe past it.
       */
      it.each([
        {
          after: 13500,
          before: 12500,
          closes: [],
          ends: [],
          last: 88,
          started: 2,
          waiting: [0, 1],
          written: 2.5,
        },
        {
          after: 31000,
          before: 30000,
          closes: [HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE],
          ends: [
            ['failed', 0],
          ],
          last: 570,
          started: 2,
          waiting: [0, 2],
          written: 18.5,
        },
      ])('takes no long gap of a waiting recording whose stream brings no decodable keyframe, its last pictures written $written seconds after the open, '
        + 'read a millisecond before $before ms and at $after ms', async ({
        after,
        before,
        closes,
        ends,
        last,
        started,
        waiting,
      }) => {
        const opened = await demanding()

        openRecording(opened.client, 1)
        await settle()

        const from = performance.now()
        const stream = opened.stream()

        // Half a second of frames at a time, the clock moving half a second after each, its keyframes and its description holding no parameter sets.
        initialize(stream, { parameterSets: [] })

        for (let index = 0; index < last; index += 15) {
          frames(stream, index, Math.min(index + 15, last))
          await vi.advanceTimersByTimeAsync(500)
        }

        await vi.advanceTimersByTimeAsync(from + before - 1 - performance.now())

        const early = [opened.ends.length, streamsOf(opened.delegate).length]

        await vi.advanceTimersByTimeAsync(after - before + 1)

        expect([
          early,
          opened.ends.map(({ outcome, segments }) => [outcome, segments]),
          closesOf(opened.client),
          streamsOf(opened.delegate).length,
        ]).toEqual([
          waiting,
          ends,
          closes,
          started,
        ])
      })
    })

    it('raises no demand at motion with no open, keeps the demand at a recording\'s end and through motion\'s fall during a recording, and ends it at '
      + 'motion\'s fall with none open and at Motion Enabled turning off', async () => {
      const opened = await demanding()
      const readings: number[][] = []
      const note = (): void => {
        readings.push([
          streamsOf(opened.delegate).length,
          endsOf(opened.delegate),
        ])
      }

      opened.camera.updateMotionDetected(true)
      await settle()
      note()
      openRecording(opened.client, 1)
      await settle()
      hubClose(opened.client, 1, HDSProtocolSpecificErrorReason.NORMAL)
      await settle()
      note()
      opened.camera.updateMotionDetected(false)
      await settle()
      note()
      opened.camera.updateMotionDetected(true)
      openRecording(opened.client, 2)
      await settle()
      opened.camera.updateMotionDetected(false)
      await settle()
      note()
      opened.camera.updateMotionDetected(true)
      hubClose(opened.client, 2, HDSProtocolSpecificErrorReason.NORMAL)
      await settle()
      note()
      opened.camera.motionService!.getCharacteristic(Characteristic.MotionEnabled).updateValue(false)
      await settle()
      note()

      expect(readings).toEqual([
        [0, 0],
        [1, 0],
        [1, 1],
        [2, 1],
        [2, 1],
        [2, 2],
      ])
    })

    it('keeps the demand for an open a hub writes beside its close of the recording before, with no settle between them, starting the stream once and '
      + 'telling two recordings started and one ended', async () => {
      const opened = await demanding()

      openRecording(opened.client, 1)
      await settle()
      hubClose(opened.client, 1, HDSProtocolSpecificErrorReason.NORMAL)
      openRecording(opened.client, 2)
      await settle()

      expect([
        streamsOf(opened.delegate).length,
        endsOf(opened.delegate),
        opened.starts.length,
        opened.ends.length,
      ]).toEqual([1, 0, 2, 1])
    })

    it('ends the demand motion keeps at recording turned off, and raises nothing at recording turned on again until the next open', async () => {
      const opened = await demanding({ motion: true })

      openRecording(opened.client, 1)
      await settle()
      hubClose(opened.client, 1, HDSProtocolSpecificErrorReason.NORMAL)
      await settle()

      const kept = endsOf(opened.delegate)

      opened.allow(false)
      await settle()

      const off = endsOf(opened.delegate)

      opened.allow(true)
      await settle()

      const on = streamsOf(opened.delegate).length

      openRecording(opened.client, 2)
      await settle()

      expect([
        kept,
        off,
        on,
        streamsOf(opened.delegate).length,
      ]).toEqual([0, 1, 1, 2])
    })

    it.each([
      {
        stop: ({ allow }: Rig): void => allow(false),
        stopping: 'turns Recording Active off',
      },
      {
        stop: ({ camera }: Rig): void => camera.updateSourceState('away'),
        stopping: 'states the source away',
      },
    ])('raises no demand for a recording whose recording-started listener $stopping, motion raised, and tells it ended as cancelled once', async ({ stop }) => {
      const opened = await demanding({ motion: true })

      opened.camera.on('recording-started', () => stop(opened))
      openRecording(opened.client, 1)
      await settle()

      expect([
        streamsOf(opened.delegate).length,
        opened.ends.map(({ outcome }) => outcome),
      ]).toEqual([
        0,
        ['cancelled'],
      ])
    })

    it('ends an opened recording whose description changes as failed, releasing its demand in a later turn than the write that carried the new '
      + 'initialization segment', async () => {
      const opened = await demanding()

      openRecording(opened.client, 1)
      await settle()

      const stream = opened.stream()

      picture(stream)
      await settle()
      stream.write(resized(1280, 720))

      const inWrite = disposedOf(opened.delegate, stream)

      await settle()

      expect([
        opened.ends.map(({ outcome }) => outcome),
        inWrite,
        disposedOf(opened.delegate, stream),
      ]).toEqual([
        ['failed'],
        0,
        1,
      ])
    })

    it('refuses as busy a second open while one waits, and admits an open made at once after the failsafe closed the waiting recording', async () => {
      const opened = await demanding()

      pendingStart(opened.delegate)
      openRecording(opened.client, 1)
      await settle()

      const busy = openRecording(opened.client, 2)

      await settle()
      await vi.advanceTimersByTimeAsync(30000)
      await settle()

      const admitted = openRecording(opened.client, 3)

      await settle()

      expect([
        opened.client.answerTo(busy)?.message,
        opened.ends.map(({ outcome, streamId }) => [outcome, streamId]),
        opened.client.answerTo(admitted)?.header.status,
      ]).toEqual([
        { status: HDSProtocolSpecificErrorReason.BUSY },
        [
          ['failed', 1],
        ],
        HDSStatus.SUCCESS,
      ])
    })

    it('raises the demand at an open of a doorbell with the block and no motion sensor, and ends it at the hub\'s normal close', async () => {
      const { delegate, options } = bufferCamera({ prebuffer: false })
      const [recordedSensor] = options.cameraCapabilities.videoSensors

      recordedSensor.tiers = recordingUses([1])

      const camera = new DoorbellController({
        ...options,
        sensors: { occupancy: true },
      })

      cameras.push(camera)
      camera.constructServices()
      camera.configureServices()
      handPublishedContext(camera)
      camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).updateValue(Characteristic.Active.ACTIVE)

      const client = await DataStreamClient.connect(camera.recordingManagement!.dataStreamManagement)

      openRecording(client, 1)
      await settle()

      const opened = streamsOf(delegate).length

      hubClose(client, 1, HDSProtocolSpecificErrorReason.NORMAL)
      await settle()

      expect([
        opened,
        endsOf(delegate),
      ]).toEqual([1, 1])
    })
  })

  describe('the tiers it records', () => {
    it('tells recording-started, recording-ended, shouldRecord\'s start and the recording-ended debug event the tiers it records, in its sensor\'s order '
      + 'whatever the order a row gives them in, and every tier where none states a use', async () => {
      const events = captureDebugEvents('HAP-NodeJS:Camera:BufferRecorder')
      // The tiers each telling of one recording carried, on a camera recording the tiers given.
      const told = async (tierIds: CameraRecordingTierIds | null): Promise<unknown[]> => {
        const shouldRecord = vi.fn<(start: CameraRecordingStart) => boolean>(() => true)
        const made = rig({ prebuffer: 1000, shouldRecord, tierIds })
        const served = streamsOf(made.delegate, 1)[0]

        initialize(served)
        frames(served, 0, 45)
        read(made.recorder.handleRecordingStreamRequest(1))
        await settle()
        made.recorder.closeRecordingStream(1, HDSProtocolSpecificErrorReason.NORMAL)
        await settle()

        return [
          shouldRecord.mock.calls.map(([start]) => start.tierIds),
          made.starts.map(start => start.tierIds),
          made.ends.map(end => end.tierIds),
          events.filter(({ accessoryUUID, kind }) => (accessoryUUID === made.accessoryUUID) && (kind === 'recording-ended')).map(({ tierIds }) => tierIds),
        ]
      }

      expect([
        await told([3, 1]),
        await told(null),
      ]).toEqual([
        [
          [
            [1, 3],
          ],
          [
            [1, 3],
          ],
          [
            [1, 3],
          ],
          [
            [1, 3],
          ],
        ],
        [
          [
            [1, 2, 3],
          ],
          [
            [1, 2, 3],
          ],
          [
            [1, 2, 3],
          ],
          [
            [1, 2, 3],
          ],
        ],
      ])
    })
  })

  describe('its video levels', () => {
    // The synthetic moment every row's streams count their wall clocks from.
    const START = Date.parse('2026-12-01T00:00:00.000Z')

    // Writes a tier stream's frames from one index up to another, a keyframe every gop frames, its picture's decode time zero stated on the wall clock the
    // given milliseconds after the start.
    function clocked(stream: TierStream, from: number, to: number, phase: number, gop: number, options: FrameOptions = {}): void {
      frames(stream, from, to, {
        clock: ntpTime(START + phase),
        gop,
        ...options,
      })
    }

    // The stream of each tier a rig's camera holds, by its tier.
    function tierStream({ delegate }: Rig, tierId: number): TierStream {
      return streamsOf(delegate, tierId)[0]
    }

    // The video level packets a recording yielded, in order.
    function levelsOf(reading: Reading): LevelPacket[] {
      return (reading.packets as RecorderPacket[]).filter((packet): packet is LevelPacket => packet.level !== undefined)
    }

    // Each level packet a recording yielded of a tier as its kind, and for the end of a run where it ends.
    function marksOf(reading: Reading, tierId = 2): (['end', bigint] | ['fragment'] | ['initialization'])[] {
      return levelsOf(reading).filter(({ level }) => level.tierId === tierId).map(({ data, level }) => (level.end !== undefined)
        ? ['end', level.end]
        : walkBoxes(data).boxes.some(({ type }) => type === 'moov')
          ? ['initialization']
          : ['fragment'])
    }

    // Each level fragment a recording yielded of a tier: its first picture's decode time and its pictures' durations.
    function fragmentsOf(reading: Reading, tierId = 2): [bigint, bigint][] {
      return levelsOf(reading).filter(({ data, level }) => (level.tierId === tierId) && walkBoxes(data).boxes.some(({ type }) => type === 'moof')).map(({ data }) => {
        const { video } = segmentOf(data)

        return [
          video[0].decodeTime,
          video.reduce((total, { duration }) => total + BigInt(duration!), 0n),
        ]
      })
    }

    // A hub's recording of a rig's camera opened over its data stream connection, its served recordings holding as a provisioned camera's do, and the
    // served recording the stream keeps.
    async function hubLevels(made: Rig): Promise<{ client: DataStreamClient, served: ServedRecording }> {
      // @ts-expect-error: private access
      const feed = made.camera.servedRecordings as ServedRecordings
      const begin = vi.spyOn(feed, 'begin')

      feed.holding = true

      const client = await DataStreamClient.connect(made.camera.recordingManagement!.dataStreamManagement)

      openRecording(client, 1)
      await settle()

      return { client, served: begin.mock.results[0].value as ServedRecording }
    }

    // The problems a rig's camera raised, each as its kind, level, sentence, sensor and tier name it.
    function fieldsOf({ alerts }: Rig): Partial<Record<string, unknown>>[] {
      return alerts.map(({ kind, level, sentence, sensorUUID, tierId }: Partial<Record<string, unknown>>) => ({
        kind,
        level,
        sensorUUID,
        sentence,
        tierId,
      }))
    }

    // Each fragment of a tier's latest level run a served recording keeps: the served fragment it hangs from, its decode time and its duration.
    function keptOf(served: ServedRecording, tierId = 2): [number, bigint, bigint][] {
      return (served.levels.get(tierId)?.at(-1)?.fragments ?? []).map(({ decodeTime, hangsFrom, timescaleDuration }) => [hangsFrom, decodeTime, timescaleDuration])
    }

    // Each run of a tier's level a served recording keeps: each of its fragments as the served fragment it hangs from and its decode time, and its settled
    // mark.
    function runsOf(served: ServedRecording, tierId = 2): [[number, bigint][], number][] {
      return (served.levels.get(tierId) ?? []).map(({ fragments, settled }) => [
        fragments.map(({ decodeTime, hangsFrom }) => [hangsFrom, decodeTime]),
        settled,
      ])
    }

    // The cause of each level-ended debug event a rig's camera told, in order.
    function causesOf(events: readonly Partial<Record<string, unknown>>[], { accessoryUUID }: Rig): unknown[] {
      return events.filter(event => (event.accessoryUUID === accessoryUUID) && (event.kind === 'level-ended')).map(({ cause }) => cause)
    }

    // Writes a tier stream's pictures alone from one index up to another, each lasting the ticks given on the timescale given, a keyframe every gop
    // pictures, each fragment behind a producer reference time box that states the synthetic start as its picture's decode time zero.
    function timescaled(stream: TierStream, from: number, to: number, { gop, ticks, timescale }: { gop: number, ticks: number, timescale: number }): void {
      for (let index = from; index < to; index++) {
        const pictureTime = BigInt(index * ticks)

        stream.write(Buffer.concat([
          prft({
            mediaTime: pictureTime,
            ntpTime: ntpTime(START) + (pictureTime << 32n) / BigInt(timescale),
            trackId: TIER_STREAM_PICTURE,
          }),
          tierStreamFragment({
            picture: [
              {
                ...tierPicture({ keyframe: index % gop === 0 }),
                duration: ticks,
              },
            ],
            pictureTime,
          }),
        ]))
      }
    }

    it('begins a level at its first keyframe a decoder can read dated at or after the served run\'s opening keyframe, less half its picture, buffered '
      + 'with its buffer holding keyframes half a second either side of it, and on demand at its next keyframe where its first lands just before it', async () => {
      const kept = rig({
        prebuffer: 1000,
        tierIds: [1, 2],
      })

      initialize(tierStream(kept, 1))
      initialize(tierStream(kept, 2))
      clocked(tierStream(kept, 1), 0, 45, 0, 30)
      clocked(tierStream(kept, 2), 0, 45, -500, 30)

      const buffered = read(kept.recorder.handleRecordingStreamRequest(1))

      clocked(tierStream(kept, 1), 45, 160, 0, 30)
      clocked(tierStream(kept, 2), 45, 160, -500, 30)

      const demand = rig({
        tierIds: [1, 2],
      })

      initialize(tierStream(demand, 1))
      clocked(tierStream(demand, 1), 0, 1, 0, 30)

      const onDemand = read(demand.recorder.handleRecordingStreamRequest(1))

      await settle()
      initialize(tierStream(demand, 2))
      clocked(tierStream(demand, 2), 0, 160, -100, 30)
      clocked(tierStream(demand, 1), 1, 160, 0, 30)
      await settle()

      // Each first fragment opens on the level's first keyframe past the recording's first picture, half a second or 900 ms after it at 90 kHz.
      expect([
        fragmentsOf(buffered)[0],
        fragmentsOf(onDemand)[0],
      ]).toEqual([
        [45000n, 360000n],
        [81000n, 360000n],
      ])
    })

    it('cuts each level fragment at its first keyframe 4 seconds or more from the one it opened on, where the served fragments close at keyframes of their '
      + 'own', async () => {
      const made = rig({
        prebuffer: 1000,
        tierIds: [1, 2],
      })

      initialize(tierStream(made, 1))
      initialize(tierStream(made, 2))
      clocked(tierStream(made, 1), 0, 45, 0, 30)
      clocked(tierStream(made, 2), 0, 45, 700, 90)

      const reading = read(made.recorder.handleRecordingStreamRequest(1))

      clocked(tierStream(made, 1), 45, 400, 0, 30)
      clocked(tierStream(made, 2), 45, 400, 700, 90)
      await settle()

      // Level keyframes every 3 seconds from 0.7 against served fragments cut every 4: the level closes at 6.7 and 12.7.
      expect(fragmentsOf(reading)).toEqual([
        [63000n, 540000n],
        [603000n, 540000n],
      ])
    })

    it('places a level that begins late at a keyframe the served tier does not share by the distance from the served run\'s opening keyframe\'s date to '
      + 'its own, in its own timescale, and cuts its fragment by its own keyframes', async () => {
      const made = rig({
        prebuffer: 1000,
        tierIds: [1, 2],
      })

      initialize(tierStream(made, 1))
      clocked(tierStream(made, 1), 0, 45, 0, 30)

      const reading = read(made.recorder.handleRecordingStreamRequest(1))

      initialize(tierStream(made, 2))
      clocked(tierStream(made, 2), 0, 150, 5300, 30)
      clocked(tierStream(made, 1), 45, 300, 0, 30)
      await settle()

      // The level's first keyframe, dated 5.3 seconds after the served run's opening keyframe, stands 5.3 seconds into the recording.
      expect(fragmentsOf(reading)[0]).toEqual([477000n, 360000n])
    })

    it.each([
      ['buffered', 1000],
      ['on demand', undefined],
    ])('places a level %s once, its fragments cut at its own keyframes and carried on by their durations, each hung where its decode time falls, while '
      + 'the served tier is fed late with its stamps late alike and then steps its stamps earlier', async (_supply, prebuffer) => {
      const made = rig({
        prebuffer,
        tierIds: [1, 2],
      })
      const served = tierStream(made, 1)

      initialize(served)

      // The level's stream runs a fifth of a second after the served tier's on the wall clock, and shares none of its keyframes.
      let level: TierStream

      if (prebuffer === undefined) {
        clocked(served, 0, 1, 0, 30)
      } else {
        level = tierStream(made, 2)
        initialize(level)
        clocked(served, 0, 45, 0, 30)
        clocked(level, 0, 45, 200, 30)
      }

      const { served: recording } = await hubLevels(made)

      if (prebuffer === undefined) {
        level = tierStream(made, 2)
        initialize(level)
        clocked(level, 0, 45, 200, 30)
        clocked(served, 1, 45, 0, 30)
      }

      // The level places its run as its first fragment closes, before the served tier's next pictures arrive, stamped 300 ms late: its clock moves later
      // by no more than its allowance. Its stamps then step 500 ms earlier, which moves its clock at once, and the level's later fragments close after it.
      clocked(level!, 45, 130, 200, 30)
      clocked(served, 45, 200, 300, 30)
      clocked(served, 200, 300, -500, 30)
      clocked(level!, 130, 400, 200, 30)
      clocked(served, 300, 500, -500, 30)
      await settle()

      expect(keptOf(recording)).toEqual([
        [0, 18000n, 360000n],
        [1, 378000n, 360000n],
        [2, 738000n, 360000n],
      ])
    })

    it('keeps waiting in the served recording a level fragment that closes before the served fragment its decode time falls in is sent, hangs it there as '
      + 'that fragment is added, and reports a level packet the stream refuses as one library-failure naming its tier', async () => {
      const made = rig({
        tierIds: [1, 2],
      })

      initialize(tierStream(made, 1))
      clocked(tierStream(made, 1), 0, 1, 0, 240)

      const { served } = await hubLevels(made)

      // Level fragments of 5 seconds from 0.5 against served fragments of 8: the third, from 10.5 seconds, closes while the served tier has sent its first
      // fragment alone.
      initialize(tierStream(made, 2))
      clocked(tierStream(made, 2), 0, 301, 500, 150)
      clocked(tierStream(made, 1), 1, 250, 0, 240)
      await settle()

      const placed = keptOf(served)

      clocked(tierStream(made, 2), 301, 451, 500, 150)
      await settle()

      const waiting = keptOf(served)

      clocked(tierStream(made, 1), 250, 500, 0, 240)
      await settle()

      const refusal = new Error('A level packet the stamp refused.')
      const admission = made.recorder.admit(2) as Extract<RecordingAdmission, { admitted: true }>

      admission.levelRefused(2, refusal)

      // Each library-failure's sentence is read to its first line, the error's stack left out.
      const failures = fieldsOf(made).filter(({ kind }) => kind === 'library-failure').map(fields => ({ ...fields, sentence: String(fields.sentence).split('\n')[0] }))

      expect([
        placed,
        waiting,
        keptOf(served),
        failures,
      ]).toEqual([
        [
          [0, 45000n, 450000n],
          [0, 495000n, 450000n],
        ],
        [
          [0, 45000n, 450000n],
          [0, 495000n, 450000n],
        ],
        [
          [0, 45000n, 450000n],
          [0, 495000n, 450000n],
          [1, 945000n, 450000n],
        ],
        [
          {
            kind: 'library-failure',
            level: 'error',
            sensorUUID: SENSOR_UUID,
            sentence: `The recording stream of stream 2 refused a packet of the video level of the video tier 2 of the video sensor "${SENSOR_UUID}", and `
              + 'dropped it: Error: A level packet the stamp refused.',
            tierId: 2,
          },
        ],
      ])
    })

    it('places a level whose keyframes the served tier shares exactly on them though its dates stand a millisecond off, every level fragment\'s bounds '
      + 'those of the served fragment it hangs from', async () => {
      const made = rig({
        prebuffer: 1000,
        tierIds: [1, 2],
      })
      const [served, level] = [
        tierStream(made, 1),
        tierStream(made, 2),
      ]

      initialize(served)
      initialize(level)
      clocked(served, 0, 45, 0, 30)
      clocked(level, 0, 45, 1, 30)

      const { served: recording } = await hubLevels(made)

      clocked(served, 45, 400, 0, 30)
      clocked(level, 45, 400, 1, 30)
      await settle()

      expect(keptOf(recording)).toEqual([0, 1, 2].map((index) => {
        const { runs, timescaleDuration } = recording.fragment(index)!

        return [index, runs.find(({ trackId }) => trackId === TIER_STREAM_PICTURE)!.baseMediaDecodeTime, timescaleDuration]
      }))
    })

    it('begins a level whose keyframes the served tier shares at the keyframe the served opening shares though its dates stand 5 milliseconds before '
      + 'them, inside half a picture, and places it exactly on them, every level fragment\'s bounds those of the served fragment it hangs from', async () => {
      const made = rig({
        prebuffer: 1000,
        tierIds: [1, 2],
      })
      const [served, level] = [
        tierStream(made, 1),
        tierStream(made, 2),
      ]

      initialize(served)
      initialize(level)
      clocked(served, 0, 45, 0, 30)
      clocked(level, 0, 45, -5, 30)

      const { served: recording } = await hubLevels(made)

      clocked(served, 45, 400, 0, 30)
      clocked(level, 45, 400, -5, 30)
      await settle()

      expect(keptOf(recording)).toEqual([0, 1, 2].map((index) => {
        const { runs, timescaleDuration } = recording.fragment(index)!

        return [index, runs.find(({ trackId }) => trackId === TIER_STREAM_PICTURE)!.baseMediaDecodeTime, timescaleDuration]
      }))
    })

    it('begins a level whose keyframes the served tier shares at the keyframe after the one the served opening shares where its dates stand 25 '
      + 'milliseconds before them, past half a picture and inside a whole one, and places it by its dates, 25 milliseconds before each served keyframe', async () => {
      const made = rig({
        prebuffer: 1000,
        tierIds: [1, 2],
      })
      const [served, level] = [
        tierStream(made, 1),
        tierStream(made, 2),
      ]

      initialize(served)
      initialize(level)
      clocked(served, 0, 45, 0, 30)
      clocked(level, 0, 45, -25, 30)

      const { served: recording } = await hubLevels(made)

      clocked(served, 45, 400, 0, 30)
      clocked(level, 45, 400, -25, 30)
      await settle()

      // A picture lasts 3000 ticks of the 90000 in a second, so half a picture is 1500 ticks and the level's 25 milliseconds are 2250: its second keyframe
      // stands 87750 ticks after the served opening by its dates, and each fragment after it 360000 on.
      expect(keptOf(recording)).toEqual([
        [0, 87750n, 360000n],
        [1, 447750n, 360000n],
        [2, 807750n, 360000n],
      ])
    })

    it('ends a level run whose reach stands more than 30 seconds of picture behind what the served tier has sent with one level-ended of cause limit and an '
      + 'end packet at its reach, its fragment in progress going, and begins again at its first keyframe inside the limit', async () => {
      const events = captureDebugEvents('HAP-NodeJS:Camera:BufferRecorder')
      const made = rig({
        prebuffer: 1000,
        tierIds: [1, 2],
      })
      const [served, level] = [
        tierStream(made, 1),
        tierStream(made, 2),
      ]

      initialize(served)
      initialize(level)
      clocked(served, 0, 45, 0, 30)
      clocked(level, 0, 45, 0, 30)

      const reading = read(made.recorder.handleRecordingStreamRequest(1))

      // The level's stream stops after its first fragment while the served tier sends on to 40 seconds: the send through 36 seconds leaves the level's
      // reach of 4 seconds 32 behind. Its stream then runs on, and its first keyframe inside the limit stands at 10 seconds.
      clocked(level, 45, 130, 0, 30)
      clocked(served, 45, 1300, 0, 30)
      clocked(level, 130, 450, 0, 30)
      await settle()

      expect([
        marksOf(reading).slice(0, 5),
        fragmentsOf(reading)[1],
        causesOf(events, made),
      ]).toEqual([
        [
          ['initialization'],
          ['fragment'],
          ['end', 360000n],
          ['initialization'],
          ['fragment'],
        ],
        [900000n, 360000n],
        ['limit'],
      ])
    })

    it('queues nothing of a level run before the served run\'s first segment, its initialization segment and fragments going behind that segment in order, '
      + 'and ends with nothing queued a run that holds more than 30 seconds of picture behind a gate that does not open', async () => {
      const events = captureDebugEvents('HAP-NodeJS:Camera:BufferRecorder')
      const gated = rig({
        tierIds: [1, 2],
      })

      initialize(tierStream(gated, 1))
      clocked(tierStream(gated, 1), 0, 1, 0, 30)

      const reading = read(gated.recorder.handleRecordingStreamRequest(1))

      await settle()
      initialize(tierStream(gated, 2))
      clocked(tierStream(gated, 2), 0, 150, 0, 30)
      clocked(tierStream(gated, 1), 1, 150, 0, 30)
      await settle()

      // A served tier that sends nothing past its opening keyframe beside a level whose stream runs 33 seconds.
      const held = rig({
        tierIds: [1, 2],
      })

      initialize(tierStream(held, 1))
      clocked(tierStream(held, 1), 0, 1, 0, 30)

      const { served } = await hubLevels(held)

      initialize(tierStream(held, 2))
      clocked(tierStream(held, 2), 0, 1000, 0, 30)
      await settle()

      expect([
        (reading.packets as RecorderPacket[]).slice(0, 4).map(({ data, level }) => (level === undefined)
          ? 'served'
          : walkBoxes(data).boxes.some(({ type }) => type === 'moov')
            ? 'initialization'
            : 'fragment'),
        causesOf(events, held),
        served.levels.get(2),
      ]).toEqual([
        [
          'served',
          'served',
          'initialization',
          'fragment',
        ],
        ['limit'],
        undefined,
      ])
    })

    it('queues behind the served run\'s first segment, in order, every whole fragment a level\'s buffer holds as a recording opens on the longest '
      + 'prebuffer, though they write more than 30 seconds of picture, telling no level-ended, and keeps its run on the served recording from its begin', async () => {
      const events = captureDebugEvents('HAP-NodeJS:Camera:BufferRecorder')
      // Two cameras alike on the longest prebuffer, the served tier's keyframes 20 seconds apart beside the level's every 7, each stream written to 36.9
      // seconds before the open and nothing after it, which means every packet read was queued in the open's own turn. Each buffer keeps from its keyframe
      // at or before 30 seconds behind its newest picture, the one at 0: the served tier opens there and sends its first segment through 20 seconds, and the
      // level's buffer holds five whole fragments of 7 seconds from its own keyframe there, 35 seconds of picture.
      const [kept, hub] = [0, 1].map(() => {
        const made = rig({
          prebuffer: 30000,
          tierIds: [1, 2],
        })

        initialize(tierStream(made, 1))
        initialize(tierStream(made, 2))
        clocked(tierStream(made, 1), 0, 1107, 0, 600)
        clocked(tierStream(made, 2), 0, 1107, 0, 210)

        return made
      })
      const reading = read(kept.recorder.handleRecordingStreamRequest(1))
      const { served } = await hubLevels(hub)

      await settle()

      // The served recording places the fragments that start inside its first fragment's 20 seconds, and the rest wait for the served fragments to come.
      expect([
        (reading.packets as RecorderPacket[]).findIndex(({ level }) => level !== undefined),
        marksOf(reading),
        fragmentsOf(reading),
        [
          causesOf(events, kept),
          causesOf(events, hub),
        ],
        runsOf(served),
      ]).toEqual([
        2,
        [
          ['initialization'],
          ...Array.from({ length: 5 }, () => ['fragment']),
        ],
        Array.from({ length: 5 }, (_, index) => [BigInt(index) * 630000n, 630000n]),
        [[], []],
        [
          [
            [
              [0, 0n],
              [0, 630000n],
              [0, 1260000n],
            ],
            1,
          ],
        ],
      ])
    })

    it('writes a level\'s initialization segment and fragments with its video alone, its stream\'s own sound left out', async () => {
      const made = rig({
        prebuffer: 1000,
        source: 'tier',
        tierIds: [1, 2],
      })

      initialize(tierStream(made, 1))
      initialize(tierStream(made, 2))
      clocked(tierStream(made, 1), 0, 45, 0, 30)
      clocked(tierStream(made, 2), 0, 45, 0, 30)

      const reading = read(made.recorder.handleRecordingStreamRequest(1))

      clocked(tierStream(made, 1), 45, 160, 0, 30)
      clocked(tierStream(made, 2), 45, 160, 0, 30)
      await settle()

      const [initialization, ...fragments] = levelsOf(reading).map(({ data }) => data)
      const moov = walkBoxes(initialization).boxes.find(({ type }) => type === 'moov')!

      expect(readTrackBoxes(initialization, moov).map(({ track }) => track.handler)).toEqual(['vide'])
      expect(fragments.map((data) => {
        const moof = walkBoxes(data).boxes.find(({ type }) => type === 'moof')!

        return walkBoxes(data, moof.payload, moof.end).boxes.filter(({ type }) => type === 'traf').length
      })).toEqual([1])
    })

    it('closes a level stretch that alone reaches the cap as it stands with one segment-over-cap problem naming the level\'s tier', async () => {
      const made = rig({
        prebuffer: 1000,
        tierIds: [1, 2],
      })

      initialize(tierStream(made, 1))
      clocked(tierStream(made, 1), 0, 45, 0, 30)
      read(made.recorder.handleRecordingStreamRequest(1))
      initialize(tierStream(made, 2))
      clocked(tierStream(made, 2), 0, 31, 300, 30, { keyframeOctets: 10000000 })
      await settle()

      expect(fieldsOf(made).filter(({ kind }) => kind === 'segment-over-cap')).toEqual([
        {
          kind: 'segment-over-cap',
          level: 'warning',
          sensorUUID: SENSOR_UUID,
          sentence: `The recording of the video tier 2 of the video sensor "${SENSOR_UUID}" sent a segment whose stretch from one keyframe to the next `
            + 'reached the cap of 10000000 octets on an uploaded segment: it left as it stood.',
          tierId: 2,
        },
      ])
    })

    it('cuts a level on demand at its own keyframes 5 seconds apart against served fragments of 8, its run going on', async () => {
      const made = rig({
        tierIds: [1, 2],
      })

      initialize(tierStream(made, 1))
      clocked(tierStream(made, 1), 0, 1, 0, 240)

      const reading = read(made.recorder.handleRecordingStreamRequest(1))

      await settle()
      clocked(tierStream(made, 1), 1, 620, 0, 240)
      initialize(tierStream(made, 2))
      clocked(tierStream(made, 2), 0, 601, 500, 150)
      await settle()

      expect(fragmentsOf(reading).slice(0, 4)).toEqual([
        [45000n, 450000n],
        [495000n, 450000n],
        [945000n, 450000n],
        [1395000n, 450000n],
      ])
    })

    it('closes a level fragment on demand at its last keyframe once its newest picture stands within half a second of the reach, where a keyframe under '
      + 'the segment target stands behind its opening one, and goes on with no end', async () => {
      const events = captureDebugEvents('HAP-NodeJS:Camera:BufferRecorder')
      const made = rig({
        tierIds: [1, 2],
      })

      initialize(tierStream(made, 1))
      clocked(tierStream(made, 1), 0, 1, 0, 60)

      const reading = read(made.recorder.handleRecordingStreamRequest(1))

      await settle()
      initialize(tierStream(made, 2))

      // Level keyframes at 0, 3.9 and 13.9 seconds at a reach of 10: the keyframe at 0 would leave the buffer before the one at 13.9 arrives.
      for (let frame = 0; frame < 420; frame++) {
        clocked(tierStream(made, 2), frame, frame + 1, 0, [0, 117, 417].includes(frame)
          ? 1
          : 1000000)
      }

      clocked(tierStream(made, 1), 1, 450, 0, 60)
      await settle()

      expect([
        fragmentsOf(reading),
        causesOf(events, made),
      ]).toEqual([
        [
          [0n, 351000n],
          [351000n, 900000n],
        ],
        [],
      ])
    })

    it('ends a level\'s run at its stream\'s run end and at a new description, each at its reach, each later keyframe opening a new run with its own '
      + 'initialization segment, and tells each end once', async () => {
      const events = captureDebugEvents('HAP-NodeJS:Camera:BufferRecorder')
      const made = rig({
        prebuffer: 1000,
        tierIds: [1, 2],
      })
      const [served, level] = [
        tierStream(made, 1),
        tierStream(made, 2),
      ]

      initialize(served)
      initialize(level)
      clocked(served, 0, 45, 0, 30)
      clocked(level, 0, 45, 200, 30)

      const reading = read(made.recorder.handleRecordingStreamRequest(1))

      clocked(served, 45, 150, 0, 30)
      clocked(level, 45, 150, 200, 30)
      level.discontinuity()
      clocked(level, 150, 300, 200, 30)
      clocked(served, 150, 300, 0, 30)
      initialize(level)
      clocked(level, 300, 450, 200, 30)
      clocked(served, 300, 450, 0, 30)
      await settle()

      expect(marksOf(reading)).toEqual([
        ['initialization'],
        ['fragment'],
        ['fragment'],
        ['end', 468000n],
        ['initialization'],
        ['fragment'],
        ['fragment'],
        ['end', 918000n],
        ['initialization'],
        ['fragment'],
      ])
      expect(events.filter(({ accessoryUUID, kind }) => (accessoryUUID === made.accessoryUUID) && (kind === 'level-ended')).map(({ cause, tierId }) => [
        tierId,
        cause,
      ])).toEqual([
        [2, 'run-ended'],
        [2, 'description'],
      ])
    })

    it('closes a level\'s fragment in progress at the recording\'s end with the pictures placed before the picture time the served tier sent through, and '
      + 'ends its run there', async () => {
      const made = rig({
        prebuffer: 1000,
        tierIds: [1, 2],
      })

      initialize(tierStream(made, 1))
      initialize(tierStream(made, 2))
      clocked(tierStream(made, 1), 0, 45, 0, 30)
      clocked(tierStream(made, 2), 0, 45, 200, 30)

      const reading = read(made.recorder.handleRecordingStreamRequest(1))

      clocked(tierStream(made, 1), 45, 150, 0, 30)
      clocked(tierStream(made, 2), 45, 150, 200, 30)
      made.camera.updateSourceState('away')
      await settle()

      // The served tier closes its segment from 4 seconds as it stands at 5, which leaves the level's fragment from 4.2 its pictures through 4.967.
      expect([
        reading.done,
        fragmentsOf(reading),
        marksOf(reading).at(-1),
      ]).toEqual([
        true,
        [
          [18000n, 360000n],
          [378000n, 72000n],
        ],
        ['end', 450000n],
      ])
    })

    it('ends every level\'s run at the served run\'s end, each reopening at its first keyframe at or after the recording\'s next opening keyframe', async () => {
      const events = captureDebugEvents('HAP-NodeJS:Camera:BufferRecorder')
      const made = rig({
        prebuffer: 1000,
        tierIds: [1, 2],
      })
      const [served, level] = [
        tierStream(made, 1),
        tierStream(made, 2),
      ]

      initialize(served)
      initialize(level)
      clocked(served, 0, 45, 0, 30)
      clocked(level, 0, 45, 200, 30)

      const reading = read(made.recorder.handleRecordingStreamRequest(1))

      clocked(served, 45, 150, 0, 30)
      clocked(level, 45, 150, 200, 30)
      initialize(served)
      clocked(served, 150, 300, 0, 30)
      clocked(level, 150, 300, 200, 30)
      await settle()

      // The served run reopens at 5 seconds, after a segment of 4 seconds and one of 1 closed as it stands, and the level at its keyframe at 5.2.
      expect([
        marksOf(reading),
        fragmentsOf(reading).at(-1),
      ]).toEqual([
        [
          ['initialization'],
          ['fragment'],
          ['fragment'],
          ['end', 450000n],
          ['initialization'],
          ['fragment'],
        ],
        [468000n, 360000n],
      ])
      expect(events.filter(({ accessoryUUID, kind }) => (accessoryUUID === made.accessoryUUID) && (kind === 'level-ended')).map(({ cause }) => cause))
        .toEqual(['served-run-ended'])
    })

    it('closes a level\'s fragment in progress at a hub\'s close as it stands with no picture placed past the served track\'s end, and keeps it on the '
      + 'served recording, the level ending where the served track ends', async () => {
      const made = rig({
        prebuffer: 1000,
        tierIds: [1, 2],
      })

      initialize(tierStream(made, 1))
      initialize(tierStream(made, 2))
      clocked(tierStream(made, 1), 0, 45, 0, 30)
      clocked(tierStream(made, 2), 0, 45, 200, 30)

      const { client, served } = await hubLevels(made)

      // The served fragment from 4 to 8 seconds is sent, and the level's pictures run past 8 seconds with no keyframe there yet.
      clocked(tierStream(made, 1), 45, 250, 0, 30)
      clocked(tierStream(made, 2), 45, 240, 200, 30)
      await settle()
      client.event(Protocols.DATA_SEND, Topics.CLOSE, { reason: HDSProtocolSpecificErrorReason.NORMAL, streamId: 1 })
      await settle()

      expect([
        keptOf(served),
        [0, 1].reduce((total, index) => total + served.fragment(index)!.timescaleDuration, 0n),
        served.levels.get(2)!.map(({ settled }) => settled),
      ]).toEqual([
        [
          [0, 18000n, 360000n],
          [1, 378000n, 342000n],
        ],
        720000n,
        [Infinity],
      ])
    })

    it('ends a recording once, in the microtask after its signal aborts inside a level-ended subscriber as a level\'s run ends at its limit, every run of '
      + 'the level ending with its end packet and no level packet queued after the recording\'s finish', async () => {
      const event = new AbortController()
      const made = rig({
        prebuffer: 1000,
        shouldRecord: () => event.signal,
        tierIds: [1, 2],
      })
      const [served, level] = [
        tierStream(made, 1),
        tierStream(made, 2),
      ]
      // A plugin's subscriber of the recorder's debug channel, which aborts its signal as a level's run ends, inside the served writer's step.
      const abortAtLevelEnd = (message: unknown): void => {
        if ((message as { kind?: string }).kind === 'level-ended') {
          event.abort()
        }
      }

      subscribe('HAP-NodeJS:Camera:BufferRecorder', abortAtLevelEnd)
      onTestFinished(() => {
        unsubscribe('HAP-NodeJS:Camera:BufferRecorder', abortAtLevelEnd)
      })
      initialize(served)
      initialize(level)
      clocked(served, 0, 45, 0, 30)
      clocked(level, 0, 45, 0, 30)

      const reading = read(made.recorder.handleRecordingStreamRequest(1))

      // The level's stream stops at 7.9 seconds, its fragment from 4 seconds still in progress with keyframes at 5, 6 and 7, while the served tier sends
      // on: its send through 36 seconds leaves the level's reach of 4 seconds 32 behind, and the level begins again at its keyframe of 6 seconds.
      clocked(level, 45, 238, 0, 30)
      clocked(served, 45, 1100, 0, 30)
      await settle()

      const marks = marksOf(reading).map(([kind]) => kind)

      expect([
        made.ends.map(({ outcome }) => outcome),
        reading.done,
        marks.filter(kind => kind === 'initialization').length === marks.filter(kind => kind === 'end').length,
        marks.at(-1),
      ]).toEqual([
        ['aborted'],
        true,
        true,
        'end',
      ])
    })

    it('keeps a level\'s fragment on the served recording, raising no library-failure, where the camera\'s source stated away before any media segment '
      + 'sends the segment in progress as the recording\'s first media segment and its last fragment, the hub sent nothing after it', async () => {
      const made = rig({
        prebuffer: 1000,
        tierIds: [1, 2],
      })

      initialize(tierStream(made, 1))
      initialize(tierStream(made, 2))
      clocked(tierStream(made, 1), 0, 45, 0, 30)
      clocked(tierStream(made, 2), 0, 45, 200, 30)

      const { client, served } = await hubLevels(made)

      // Three seconds of the served tier's picture, under the four-second target, and the level's beside it: no media segment has gone.
      clocked(tierStream(made, 1), 45, 90, 0, 30)
      clocked(tierStream(made, 2), 45, 90, 200, 30)
      await settle()
      made.camera.updateSourceState('away')
      await settle()

      // The closed segment opens the level's gate as the recording's first media segment, and the level's fragment from 0.2 seconds to the served end follows
      // it, hanging from it.
      expect([
        client.events(Protocols.DATA_SEND, Topics.DATA).map(({ endOfStream }) => endOfStream),
        client.events(Protocols.DATA_SEND, Topics.CLOSE),
        made.ends.map(({ outcome, segments }) => [outcome, segments]),
        fieldsOf(made).filter(({ kind }) => kind === 'library-failure'),
        keptOf(served),
      ]).toEqual([
        [false, true],
        [],
        [
          ['cancelled', 1],
        ],
        [],
        [
          [0, 18000n, 252000n],
        ],
      ])
    })

    it('ends a level run that closed no fragment with an end packet carrying no bytes past the stream\'s loop, which settles every served fragment for it, '
      + 'while the recording goes on', async () => {
      const made = rig({
        prebuffer: 1000,
        tierIds: [1, 2],
      })

      initialize(tierStream(made, 1))
      initialize(tierStream(made, 2))
      clocked(tierStream(made, 1), 0, 45, 0, 30)
      clocked(tierStream(made, 2), 0, 1, 200, 30, {
        stated: () => 0,
      })

      const { served } = await hubLevels(made)

      // The served run's first segment goes, which queues the level's initialization segment, and the level's lone picture of no length then ends its run.
      clocked(tierStream(made, 1), 45, 150, 0, 30)
      tierStream(made, 2).discontinuity()
      clocked(tierStream(made, 2), 1, 2, 200, 30, {
        stated: () => 0,
      })
      await settle()

      expect([
        served.closed,
        served.levels.get(2)!.map(({ fragments, settled }) => [fragments.length, settled]),
      ]).toEqual([
        false,
        [
          [0, Infinity],
        ],
      ])
    })

    it('keeps the run of a level on demand beside a buffered served tier whose place\'s keyframe is followed by one inside the segment target and then by '
      + 'none for more than 10 seconds, the level reaching by its own tier\'s prebuffer of nothing and telling no level-ended', async () => {
      const events = captureDebugEvents('HAP-NodeJS:Camera:BufferRecorder')
      const made = rig({
        onDemand: [2],
        prebuffer: 1000,
        tierIds: [1, 2],
      })
      const served = tierStream(made, 1)

      initialize(served)
      clocked(served, 0, 45, 0, 30)

      const reading = read(made.recorder.handleRecordingStreamRequest(1))
      const level = tierStream(made, 2)
      // The level's keyframes stand at 0, 2, 11 and 15 seconds. Its reach of 10 seconds presses its first fragment at 9.5 seconds, which closes it at the
      // keyframe of 2 seconds before its buffer, which spans nothing, trims the keyframe its place holds at 10 seconds.
      const keyframes = new Set([0, 60, 330, 450])

      initialize(level)

      for (let index = 0; index < 480; index++) {
        clocked(level, index, index + 1, 200, keyframes.has(index)
          ? 1
          : 480)
      }

      clocked(served, 45, 480, 0, 30)
      await settle()

      expect([
        reading.done,
        marksOf(reading),
        causesOf(events, made),
      ]).toEqual([
        false,
        [
          ['initialization'],
          ['fragment'],
          ['fragment'],
          ['fragment'],
        ],
        [],
      ])
    })

    it('ends a level whose keyframes stand past the reach where the trim takes its place off, queuing its end packet at its reach and telling one '
      + 'level-ended of cause displaced, the recording going on', async () => {
      const events = captureDebugEvents('HAP-NodeJS:Camera:BufferRecorder')
      const made = rig({
        prebuffer: 1000,
        tierIds: [1, 2],
      })
      const [served, level] = [
        tierStream(made, 1),
        tierStream(made, 2),
      ]

      initialize(served)
      initialize(level)
      clocked(served, 0, 45, 0, 30)
      clocked(level, 0, 45, 200, 450)

      const reading = read(made.recorder.handleRecordingStreamRequest(1))

      // The level's next keyframe stands 15 seconds after its first, past the reach of 11 seconds, which leaves the trim no later keyframe to keep.
      clocked(level, 45, 360, 200, 450)
      clocked(served, 45, 360, 0, 30)
      await settle()

      expect([
        reading.done,
        marksOf(reading),
        events.filter(({ accessoryUUID, kind }) => (accessoryUUID === made.accessoryUUID) && (kind === 'level-ended')).map(({ cause, tierId }) => [
          tierId,
          cause,
        ]),
      ]).toEqual([
        false,
        [
          ['initialization'],
          ['end', 18000n],
        ],
        [
          [2, 'displaced'],
        ],
      ])
    })

    it('ends a level whose own reading throws in a step the served writer asks of it with one library-failure naming its tier, its end packet and one '
      + 'level-ended of cause failed, the recording going on', async () => {
      const events = captureDebugEvents('HAP-NodeJS:Camera:BufferRecorder')
      const made = rig({
        prebuffer: 1000,
        tierIds: [1, 2],
      })
      const [served, level] = [
        tierStream(made, 1),
        tierStream(made, 2),
      ]

      initialize(served)
      initialize(level)
      clocked(served, 0, 45, 0, 30)
      clocked(level, 0, 45, 200, 30)

      const reading = read(made.recorder.handleRecordingStreamRequest(1))

      clocked(level, 45, 100, 200, 30)
      clocked(served, 45, 150, 0, 30)

      // The level's walk of its buffer throws from here on, which the served run's end asks of the level outside its buffer's step as it closes the level's
      // fragment in progress.
      // @ts-expect-error: private access
      vi.spyOn(made.recorder.options.tierTable(SENSOR_UUID)!.videoTiers.get(2)!.buffer, 'walk').mockImplementation(() => {
        throw new Error('A level\'s reading failed.')
      })
      initialize(served)
      await settle()

      // Each library-failure's sentence is read to its first line, the error's stack left out.
      const failures = fieldsOf(made).filter(({ kind }) => kind === 'library-failure').map(fields => ({ ...fields, sentence: String(fields.sentence).split('\n')[0] }))

      expect([
        reading.done,
        marksOf(reading),
        failures,
        events.filter(({ accessoryUUID, kind }) => (accessoryUUID === made.accessoryUUID) && (kind === 'level-ended')).map(({ cause, tierId }) => [
          tierId,
          cause,
        ]),
      ]).toEqual([
        false,
        [
          ['initialization'],
          ['end', 18000n],
        ],
        [
          {
            kind: 'library-failure',
            level: 'error',
            sensorUUID: SENSOR_UUID,
            sentence: `The video level of the video tier 2 of the video sensor "${SENSOR_UUID}" failed to write its recording, and writes no more of it: Error: `
              + 'A level\'s reading failed.',
            tierId: 2,
          },
        ],
        [
          [2, 'failed'],
        ],
      ])
    })

    it('tells the served recording nothing of a level run behind a gate that never opens, its served run\'s lone segment spanning no time, and holds the '
      + 'next run behind its own served run\'s gate', async () => {
      const made = rig({
        tierIds: [1, 2],
      })
      const served = tierStream(made, 1)

      initialize(served)
      clocked(served, 0, 1, 0, 240, {
        stated: () => 0,
      })

      const reading = read(made.recorder.handleRecordingStreamRequest(1))

      await settle()

      // The served run holds its opening keyframe alone, a picture that states no duration, whose segment at the run's end spans no time and is never sent.
      // The level's fragments wait behind that run's gate, and the next run opens at 8 seconds with no segment sent.
      const level = tierStream(made, 2)

      initialize(level)
      clocked(level, 0, 301, 500, 150)
      initialize(served)
      clocked(served, 240, 400, 0, 240)
      await settle()

      expect([
        reading.done,
        marksOf(reading),
      ]).toEqual([
        false,
        [],
      ])
    })

    it('drops at its served run\'s end a level run held behind a gate that never opened, and once the next served run sends, carries that run\'s level '
      + 'packets and nothing of the dropped run', async () => {
      const made = rig({
        tierIds: [1, 2],
      })
      const served = tierStream(made, 1)

      initialize(served)
      clocked(served, 0, 1, 0, 240, {
        stated: () => 0,
      })

      const reading = read(made.recorder.handleRecordingStreamRequest(1))

      await settle()

      // The served run holds its opening keyframe alone, whose segment spans no time and is never sent, and the level's run waits behind that run's gate
      // until a new description of the served stream ends the served run, the next opening at 8 seconds.
      const level = tierStream(made, 2)

      initialize(level)
      clocked(level, 0, 301, 500, 150)
      initialize(served)
      clocked(served, 240, 400, 0, 240)
      await settle()

      // The served and level streams then run on together from where they stopped, and the next run's first served segment opens its gate: that run's
      // level begins at its keyframe dated 10.5 seconds, 2.5 seconds into the recording after the served opening keyframe dated 8.
      for (let frame = 400; frame < 800; frame++) {
        clocked(served, frame, frame + 1, 0, 240)
        clocked(level, frame - 99, frame - 98, 500, 150)
      }

      await settle()

      expect([
        marksOf(reading),
        fragmentsOf(reading),
      ]).toEqual([
        [
          ['initialization'],
          ['fragment'],
          ['fragment'],
        ],
        [
          [225000n, 450000n],
          [675000n, 450000n],
        ],
      ])
    })

    it('drops at the served run\'s end each level fragment that waits in the served recording at or past the served end, none placed on the next run\'s '
      + 'fragments', async () => {
      const made = rig({
        prebuffer: 1000,
        tierIds: [1, 2],
      })
      const [served, level] = [
        tierStream(made, 1),
        tierStream(made, 2),
      ]

      initialize(served)
      initialize(level)
      clocked(served, 0, 45, 0, 30)
      clocked(level, 0, 45, 200, 30)

      const { served: recording } = await hubLevels(made)

      // The served tier sends its first fragment and the level runs on to 13.3 seconds, its fragments from 4.2 and 8.2 seconds waiting. The served run then
      // ends at 4.333 seconds: the fragment from 4.2 hangs from its last fragment, and the end drops the one from 8.2, which the next run's first fragment
      // would otherwise hold.
      clocked(served, 45, 130, 0, 30)
      clocked(level, 45, 400, 200, 30)
      initialize(served)
      clocked(served, 130, 400, 0, 30)
      await settle()

      expect([
        recording.length,
        runsOf(recording),
      ]).toEqual([
        4,
        [
          [
            [
              [0, 18000n],
              [1, 378000n],
            ],
            Infinity,
          ],
          [[], 0],
        ],
      ])
    })

    it('places later each level fragment that waits in the served recording as its stream\'s run ends, the run settled once none waits', async () => {
      const made = rig({
        prebuffer: 1000,
        tierIds: [1, 2],
      })
      const [served, level] = [
        tierStream(made, 1),
        tierStream(made, 2),
      ]

      initialize(served)
      initialize(level)
      clocked(served, 0, 45, 0, 30)
      clocked(level, 0, 45, 200, 30)

      const { served: recording } = await hubLevels(made)

      clocked(served, 45, 130, 0, 30)
      clocked(level, 45, 400, 200, 30)
      level.discontinuity()
      clocked(level, 400, 401, 200, 30)
      await settle()

      const ended = runsOf(recording)

      clocked(served, 130, 500, 0, 30)
      await settle()

      expect([
        ended,
        runsOf(recording),
      ]).toEqual([
        [
          [
            [
              [0, 18000n],
            ],
            1,
          ],
        ],
        [
          [
            [
              [0, 18000n],
              [1, 378000n],
              [2, 738000n],
              [3, 1098000n],
            ],
            Infinity,
          ],
        ],
      ])
    })

    it('drops a level\'s first fragment that reads as before the served opening as it closes, and places the next by its own reading', async () => {
      const made = rig({
        prebuffer: 1000,
        tierIds: [1, 2],
      })
      const [served, level] = [
        tierStream(made, 1),
        tierStream(made, 2),
      ]

      initialize(served)
      initialize(level)
      clocked(served, 0, 45, 0, 30)
      clocked(level, 0, 60, 200, 30)

      const reading = read(made.recorder.handleRecordingStreamRequest(1))

      // The level's stamps step half a second earlier at 2 seconds, which moves its clock at once: its opening keyframe then reads 0.3 seconds before the
      // served opening, and its keyframe at 4 seconds 3.7 after it.
      clocked(level, 60, 250, -300, 30)
      clocked(served, 45, 300, 0, 30)
      await settle()

      expect([
        marksOf(reading),
        fragmentsOf(reading),
      ]).toEqual([
        [
          ['initialization'],
          ['fragment'],
        ],
        [
          [333000n, 360000n],
        ],
      ])
    })

    it('places, opens and hangs a level on a timescale that does not divide the served tier\'s, the served tier on 15360 ticks and the level on 12800, in '
      + 'the level\'s ticks through a served run reopened at a picture time the ratio leaves a part of, no first fragment dropped and each keyframe the '
      + 'two share hung from its own served fragment', async () => {
      const made = rig({
        tierIds: [1, 2],
      })
      const served = tierStream(made, 1)
      const servedFrames = { gop: 30, ticks: 512, timescale: 15360 }
      const levelFrames = { gop: 25, ticks: 512, timescale: 12800 }

      served.write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS, sound: false, timescale: 15360 }))
      timescaled(served, 0, 1, servedFrames)

      const { served: recording } = await hubLevels(made)
      const level = tierStream(made, 2)

      // The served run ends after 101 pictures, 51712 ticks that stand at 43093 and a third on the level's timescale, and reopens at 4 seconds, where the
      // level's keyframe of 4 seconds joins it.
      level.write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS, sound: false, timescale: 12800 }))
      timescaled(level, 0, 110, levelFrames)
      timescaled(served, 1, 101, servedFrames)
      served.discontinuity()
      timescaled(served, 101, 300, servedFrames)
      timescaled(level, 110, 310, levelFrames)
      timescaled(served, 300, 400, servedFrames)
      await settle()

      expect(runsOf(recording)).toEqual([
        [
          [
            [0, 0n],
          ],
          Infinity,
        ],
        [
          [
            [1, 43093n],
            [2, 94293n],
          ],
          3,
        ],
      ])
    })

    it('places a level that begins later at a keyframe the served tier shares exactly on that keyframe, its dates a millisecond off, and one that begins at '
      + 'a keyframe the served tier does not share by its dates', async () => {
      const made = rig({
        prebuffer: 1000,
        tierIds: [1, 2, 3],
      })

      initialize(tierStream(made, 1))
      clocked(tierStream(made, 1), 0, 45, 0, 30)

      const reading = read(made.recorder.handleRecordingStreamRequest(1))

      // Both levels' streams begin at 5 seconds, the first's dates a millisecond after the served tier's and the second's half a second after.
      clocked(tierStream(made, 1), 45, 300, 0, 30)
      initialize(tierStream(made, 2))
      initialize(tierStream(made, 3))
      clocked(tierStream(made, 2), 150, 300, 1, 30)
      clocked(tierStream(made, 3), 150, 300, 500, 30)
      await settle()

      expect([
        fragmentsOf(reading, 2)[0],
        fragmentsOf(reading, 3)[0],
      ]).toEqual([
        [450000n, 360000n],
        [495000n, 360000n],
      ])
    })

    it('tells level-ended once at each end of a run while its recording goes on, the limit\'s among them, and none at the recording\'s own end', async () => {
      const events = captureDebugEvents('HAP-NodeJS:Camera:BufferRecorder')
      const made = rig({
        prebuffer: 1000,
        tierIds: [1, 2],
      })
      const [served, level] = [
        tierStream(made, 1),
        tierStream(made, 2),
      ]

      initialize(served)
      initialize(level)
      clocked(served, 0, 45, 0, 30)
      clocked(level, 0, 45, 0, 30)
      read(made.recorder.handleRecordingStreamRequest(1))

      // A run ends at its stream's restart and the next at a new description. The third, begun at 7 seconds, falls more than the limit behind the served
      // tier's 40 seconds, and the level's stream leaps to 40 seconds, where a fourth run begins and stands open at the recording's end.
      clocked(served, 45, 130, 0, 30)
      clocked(level, 45, 100, 0, 30)
      level.discontinuity()
      clocked(level, 100, 200, 0, 30)
      initialize(level)
      clocked(level, 200, 260, 0, 30)
      clocked(served, 130, 1300, 0, 30)
      clocked(level, 1200, 1260, 0, 30)
      made.recorder.closeRecordingStream(1, HDSProtocolSpecificErrorReason.NORMAL)
      await settle()

      expect(causesOf(events, made)).toEqual(['run-ended', 'description', 'limit'])
    })

    it('writes no level of a camera that records one tier, and tells the recording-ended debug event the served recording\'s seconds and segments alone '
      + 'on one that records two', async () => {
      const events = captureDebugEvents('HAP-NodeJS:Camera:BufferRecorder')
      const single = ready()
      const alone = read(single.recorder.handleRecordingStreamRequest(1))
      const made = rig({
        prebuffer: 1000,
        tierIds: [1, 2],
      })

      initialize(tierStream(made, 1))
      initialize(tierStream(made, 2))
      clocked(tierStream(made, 1), 0, 45, 0, 30)
      clocked(tierStream(made, 2), 0, 45, 700, 90)

      const reading = read(made.recorder.handleRecordingStreamRequest(1))

      frames(single.stream(), 45, 200)
      clocked(tierStream(made, 1), 45, 400, 0, 30)
      clocked(tierStream(made, 2), 45, 400, 700, 90)
      await settle()
      made.recorder.closeRecordingStream(1, HDSProtocolSpecificErrorReason.NORMAL)
      await settle()

      const [ended] = events.filter(({ accessoryUUID, kind }) => (accessoryUUID === made.accessoryUUID) && (kind === 'recording-ended'))

      expect([
        levelsOf(alone),
        fragmentsOf(reading).length > 0,
        [ended.seconds, ended.segments],
      ]).toEqual([
        [],
        true,
        [12, 3],
      ])
    })

    // A camera recording its tiers 1 and 2 buffered at a prebuffer of a second, each ready on a second and a half of its heavy pictures, its tiers sharing
    // their keyframes, once a second.
    function heavyRig(): Rig {
      const made = rig({
        prebuffer: 1000,
        tierIds: [1, 2],
      })

      for (const tierId of [1, 2]) {
        initialize(tierStream(made, tierId))
        clocked(tierStream(made, tierId), 0, 45, 0, 30, { octets: HEAVY })
      }

      return made
    }

    // Writes a second of heavy pictures to each tier, the served tier's first, from the frame given.
    function heavySecond(made: Rig, from: number): void {
      for (const tierId of [1, 2]) {
        clocked(tierStream(made, tierId), from, from + 30, 0, 30, { octets: HEAVY })
      }
    }

    it('ends a recording as failed once its queue, a video level\'s packets among it, passes the camera\'s limit on recorded video while no loop reads it, '
      + 'its served segments alone under the limit, and hands a later read what it queued and the end marker', async () => {
      const made = heavyRig()
      const recording = made.recorder.handleRecordingStreamRequest(1)
      // @ts-expect-error: private access
      const open: { queue: unknown[], queuedOctets: number } = made.recorder.recording
      const marks: [boolean, number][] = []

      for (let from = 45; from < 300; from += 30) {
        heavySecond(made, from)
        await settle()
        marks.push([open.queuedOctets > SERVED_RECORDINGS_CEILING, made.ends.length])
      }

      const reading = read(recording)

      await settle()

      const levels = new Set<RecordingPacket>(levelsOf(reading))
      const octets = (packets: RecordingPacket[]): number => packets.reduce((total, { data }) => total + data.length, 0)

      // The recording ends as the turn that took its queue past the limit has finished, and at no turn before.
      expect(new Set(marks.map(String))).toEqual(new Set(['false,0', 'true,1']))
      expect(made.ends.map(({ outcome }) => outcome)).toEqual(['failed'])
      expect([
        reading.done,
        reading.packets.at(-1),
        octets(reading.packets.filter(packet => !levels.has(packet))) < SERVED_RECORDINGS_CEILING,
        octets(reading.packets) > SERVED_RECORDINGS_CEILING,
        open.queue.length,
      ]).toEqual([
        true,
        MARKER,
        true,
        true,
        0,
      ])
    })

    it('ends a recording of one tier with no video level as failed once its queue passes the camera\'s limit on recorded video while no loop reads it, '
      + 'its end counting the media segments a later read is handed', async () => {
      const made = rig({ prebuffer: 1000 })
      const stream = tierStream(made, 1)

      initialize(stream)
      clocked(stream, 0, 45, 0, 30, { octets: HEAVY })

      const recording = made.recorder.handleRecordingStreamRequest(1)

      for (let from = 45; from < 600; from += 30) {
        clocked(stream, from, from + 30, 0, 30, { octets: HEAVY })
        await settle()
      }

      const reading = read(recording)

      await settle()

      const handed = segmentsOf(reading).length

      expect([
        reading.done,
        handed > 0,
        made.ends.map(({ outcome, segments }) => [outcome, segments]),
      ]).toEqual([
        true,
        true,
        [
          ['failed', handed],
        ],
      ])
    })

    it('keeps a recording open whose loop reads each packet as it queues, after more than the camera\'s limit on recorded video has passed through its '
      + 'queue', async () => {
      const made = heavyRig()
      const recording = made.recorder.handleRecordingStreamRequest(1)
      let passed = 0

      void (async () => {
        for await (const { data } of recording) {
          passed += data.length
        }
      })()

      for (let from = 45; from < 300; from += 30) {
        heavySecond(made, from)
        await settle()
      }

      expect([passed > SERVED_RECORDINGS_CEILING, made.ends]).toEqual([true, []])
    })
  })

  describe('a camera that records two sensors', () => {
    const SECOND_UUID = SECOND_VIDEO_SENSOR.uuid.toLowerCase()

    // The camera's two recorded sensors' recorders, its streaming delegate, the recording events told and the problems heard, and its recording
    // management's data stream.
    interface TwoSensors {
      readonly alerts: CameraProblem[]
      readonly camera: CameraController
      readonly delegate: ScriptedTierDelegate
      readonly ends: CameraRecordingEnd[]
      readonly recorders: readonly BufferRecorder[]
      readonly starts: CameraRecordingStart[]
      allow: (allowed: boolean) => void
    }

    // The stream of the tier 1 of the sensor given that the delegate's latest start was handed.
    function streamOf(delegate: ScriptedTierDelegate, sensorUUID: string): TierStream {
      return streamsOf(delegate, 1).findLast(({ tier }) => tier.sensorUUID === sensorUUID)!
    }

    /* The fixture's two-sensor camera recording the tier 1 of each of its sensors buffered at a prebuffer of a second, or on demand where the row says,
     * every other tier viewed alone, its recording allowed, configured and handed a published context of an accessory of its own, with the shouldRecord
     * and the tiers' keepRunning given, and each buffered tier's buffer ready unless the row names a sensor whose buffer it leaves empty.
     */
    function twoSensors({ empty, kept = false, onDemand = false, shouldRecord }: {
      empty?: string
      kept?: boolean
      onDemand?: boolean
      shouldRecord?: CameraBufferRecordingOptions['shouldRecord']
    } = {}): TwoSensors {
      const { delegate, options } = bufferCamera({ prebuffer: 1000, shouldRecord })

      for (const sensor of options.cameraCapabilities.videoSensors) {
        sensor.tiers = recordingUses([1], onDemand
          ? [1]
          : []).map(tier => keptRunning(tier, kept && (tier.id === 1)))
      }

      const camera = new CameraController(options)
      const accessoryUUID = uuid.generate(`two sensors spec camera ${cameras.length}`)
      const { problems: alerts } = problemsOf(accessoryUUID)
      const starts: CameraRecordingStart[] = []
      const ends: CameraRecordingEnd[] = []

      cameras.push(camera)
      camera.constructServices()
      camera.configureServices()
      handPublishedContext(camera, undefined, accessoryUUID)
      camera.on('recording-started', start => starts.push(start))
      camera.on('recording-ended', end => ends.push(end))

      const management = camera.recordingManagement!
      const allow = (allowed: boolean): void => {
        management.recordingManagementService.getCharacteristic(Characteristic.Active).updateValue(allowed
          ? Characteristic.Active.ACTIVE
          : Characteristic.Active.INACTIVE)
      }

      allow(true)

      for (const sensorUUID of [SENSOR_UUID, SECOND_UUID].filter(sensorUUID => !onDemand && (sensorUUID !== empty))) {
        const stream = streamOf(delegate, sensorUUID)

        initialize(stream)
        frames(stream, 0, 45)
      }

      // @ts-expect-error: private access
      const recorders: BufferRecorder[] = [SENSOR_UUID, SECOND_UUID].map(sensorUUID => camera.bufferRecorders.get(sensorUUID))

      return {
        alerts,
        allow,
        camera,
        delegate,
        ends,
        recorders,
        starts,
      }
    }

    // Opens a hub's recording of the stream given on a data stream connection, naming the sensor given by its 16 bytes.
    function openNamed(client: DataStreamClient, streamId: number, sensorUUID: string): number {
      return client.request(Protocols.DATA_SEND, Topics.OPEN, {
        metadata: {
          sensorUUID: uuid.write(sensorUUID),
        },
        reason: 'motion',
        streamId,
        target: 'controller',
        type: 'ipcamera.recording',
      })
    }

    // Each recording event's sensor and stream, in the stream's order.
    function bySensor(events: readonly (CameraRecordingStart | CameraRecordingEnd)[]): [string, number][] {
      return events.map(({ sensorUUID, streamId }): [string, number] => [sensorUUID, streamId]).sort(([, left], [, right]) => left - right)
    }

    it.each([
      [
        'recording turned off',
        ({ allow }: TwoSensors): void => allow(false),
      ],
      [
        'HomeKit Camera Active turned off',
        ({ camera }: TwoSensors): void => {
          camera.recordingManagement!.operatingModeService.updateCharacteristic(Characteristic.HomeKitCameraActive, false)
        },
      ],
      [
        'its source stated away',
        ({ camera }: TwoSensors): void => camera.updateSourceState('away'),
      ],
      [
        'its accessory unpublished',
        ({ camera }: TwoSensors): void => camera.handleAccessoryContext({
          accessoryInformation: new Service.AccessoryInformation() as AccessoryInformation,
          accessoryUUID: uuid.generate('two sensors unpublished'),
          published: false,
          username: undefined,
        }),
      ],
      [
        'a factory reset',
        ({ camera }: TwoSensors): void => camera.handleFactoryReset(),
      ],
      [
        'its removal',
        ({ camera }: TwoSensors): void => camera.handleControllerRemoved(),
      ],
    ])('ends each sensor\'s open recording as cancelled, with a recording-ended of its own, at %s', async (_name, end) => {
      const made = twoSensors()
      const client = await DataStreamClient.connect(made.camera.recordingManagement!.dataStreamManagement)

      openNamed(client, 2, SECOND_UUID)
      openNamed(client, 1, SENSOR_UUID)
      await settle()

      expect(bySensor(made.starts)).toEqual([
        [SENSOR_UUID, 1],
        [SECOND_UUID, 2],
      ])

      end(made)
      await settle()

      expect(bySensor(made.ends)).toEqual([
        [SENSOR_UUID, 1],
        [SECOND_UUID, 2],
      ])
      expect(made.ends.map(({ outcome }) => outcome)).toEqual(['cancelled', 'cancelled'])
    })

    it('ends each sensor\'s open recording on a connection at that connection\'s close, and a recording on another connection goes on', async () => {
      const made = twoSensors()
      const hubs = [
        await DataStreamClient.connect(made.camera.recordingManagement!.dataStreamManagement),
        await DataStreamClient.connect(made.camera.recordingManagement!.dataStreamManagement),
      ]

      openNamed(hubs[0], 1, SENSOR_UUID)
      openNamed(hubs[1], 1, SECOND_UUID)
      await settle()
      hubs[0].closeSocket()
      await settle()

      expect(bySensor(made.ends)).toEqual([
        [SENSOR_UUID, 1],
      ])

      hubs[1].closeSocket()
      await settle()

      expect(made.ends.map(({ sensorUUID }) => sensorUUID)).toEqual([SENSOR_UUID, SECOND_UUID])
    })

    it('leaves the second sensor\'s recording open where a listener of the first one\'s end turns recording on again as recording is turned off', async () => {
      const made = twoSensors()
      const client = await DataStreamClient.connect(made.camera.recordingManagement!.dataStreamManagement)

      openNamed(client, 1, SENSOR_UUID)
      openNamed(client, 2, SECOND_UUID)
      await settle()
      made.camera.once('recording-ended', () => made.allow(true))
      made.allow(false)
      await settle()

      expect([
        bySensor(made.ends),
        made.camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value,
      ]).toEqual([
        [
          [SENSOR_UUID, 1],
        ],
        Characteristic.Active.ACTIVE,
      ])
    })

    it('asks the camera\'s one shouldRecord at each sensor\'s open with that sensor\'s start, reports its wrong answer once for the configuration, and ends '
      + 'each recording one signal it answered for both opens', async () => {
      const controller = new AbortController()
      const answers: unknown[] = [
        'yes',
        'yes',
        controller.signal,
        controller.signal,
      ]
      const shouldRecord = vi.fn<NonNullable<CameraBufferRecordingOptions['shouldRecord']>>(() => answers.shift() as boolean)
      const made = twoSensors({ shouldRecord })
      const hubs = [
        await DataStreamClient.connect(made.camera.recordingManagement!.dataStreamManagement),
        await DataStreamClient.connect(made.camera.recordingManagement!.dataStreamManagement),
      ]

      openNamed(hubs[0], 1, SENSOR_UUID)
      openNamed(hubs[0], 2, SECOND_UUID)
      await settle()
      hubs[0].closeSocket()
      await settle()
      openNamed(hubs[1], 3, SENSOR_UUID)
      openNamed(hubs[1], 4, SECOND_UUID)
      await settle()
      controller.abort()
      await settle()

      expect([
        shouldRecord.mock.calls.map(([{ sensorUUID, streamId, tierIds }]) => [sensorUUID, streamId, tierIds]),
        made.alerts.filter(({ kind }) => kind === 'plugin-failure').map(({ sentence }) => sentence),
        made.ends.slice(2).map(({ outcome, sensorUUID }) => [outcome, sensorUUID]),
      ]).toEqual([
        [
          [
            SENSOR_UUID,
            1,
            [1],
          ],
          [
            SECOND_UUID,
            2,
            [1],
          ],
          [
            SENSOR_UUID,
            3,
            [1],
          ],
          [
            SECOND_UUID,
            4,
            [1],
          ],
        ],
        [
          `The shouldRecord function answered a recording of the video tier 1 of the video sensor "${SENSOR_UUID}" with something other than true, false or `
          + 'an AbortSignal, and HAP-NodeJS records it.',
        ],
        [
          ['aborted', SENSOR_UUID],
          ['aborted', SECOND_UUID],
        ],
      ])
    })

    it('holds one keeper of each sensor\'s recorded tier marked keepRunning, one demand each, and names the sensor whose buffer is not ready in the '
      + 'problem of an open it declines', async () => {
      const made = twoSensors({ empty: SECOND_UUID, kept: true })
      const client = await DataStreamClient.connect(made.camera.recordingManagement!.dataStreamManagement)

      openNamed(client, 1, SECOND_UUID)
      await settle()

      expect([
        streamsOf(made.delegate, 1).map(({ tier }) => tier.sensorUUID),
        made.alerts.filter(({ kind }) => kind === 'recording-declined').map(problem => ('sensorUUID' in problem) && problem.sensorUUID),
        made.recorders.length,
      ]).toEqual([
        [SENSOR_UUID, SECOND_UUID],
        [SECOND_UUID],
        2,
      ])
    })

    it('releases at Motion Detected\'s fall the tier on demand of each sensor whose own recording is not open, and keeps that of a sensor whose recording '
      + 'is open', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      const made = twoSensors({ onDemand: true })
      const client = await DataStreamClient.connect(made.camera.recordingManagement!.dataStreamManagement)
      const readings: string[][] = []
      // The sensors whose tier on demand the camera has released, in the order it released them.
      const note = (): void => {
        readings.push(endedOf(made.delegate).map(({ tier }) => tier.sensorUUID))
      }

      made.camera.updateMotionDetected(true)
      openNamed(client, 1, SENSOR_UUID)
      openNamed(client, 2, SECOND_UUID)
      await settle()
      client.event(Protocols.DATA_SEND, Topics.CLOSE, { reason: HDSProtocolSpecificErrorReason.NORMAL, streamId: 2 })
      await settle()
      note()
      made.camera.updateMotionDetected(false)
      await settle()
      note()
      made.camera.updateMotionDetected(true)
      client.event(Protocols.DATA_SEND, Topics.CLOSE, { reason: HDSProtocolSpecificErrorReason.NORMAL, streamId: 1 })
      await settle()
      note()
      made.camera.updateMotionDetected(false)
      await settle()
      note()

      expect([
        streamsOf(made.delegate, 1).map(({ tier }) => tier.sensorUUID),
        readings,
      ]).toEqual([
        [SENSOR_UUID, SECOND_UUID],
        [
          [],
          [SECOND_UUID],
          [SECOND_UUID],
          [SECOND_UUID, SENSOR_UUID],
        ],
      ])
    })

    it('ends the sound of each sensor\'s open recording when Recording Audio Active turns off, the segments sent before keeping theirs', async () => {
      const made = twoSensors()
      const streams = [SENSOR_UUID, SECOND_UUID].map(sensorUUID => streamOf(made.delegate, sensorUUID))

      recordingAudioActive(made).updateValue(true)

      const readings = made.recorders.map((recorder, index) => read(recorder.handleRecordingStreamRequest(index + 1)))

      for (const stream of streams) {
        frames(stream, 45, 165)
      }

      await settle()
      recordingAudioActive(made).updateValue(false)
      await settle()

      for (const stream of streams) {
        frames(stream, 165, 465)
      }

      await settle()

      // The setting turns off while each recording's second segment is in progress.
      expect(readings.map(reading => segmentsOf(reading).map(({ audio, video }) => [video.length, audio.length]))).toEqual([
        [
          [120, 200],
          [120, 0],
          [120, 0],
        ],
        [
          [120, 200],
          [120, 0],
          [120, 0],
        ],
      ])
    })

    it('ends at a long gap on one sensor\'s stream that sensor\'s recording alone, as a gap, and the other sensor\'s recording runs on', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })

      const made = twoSensors()
      const [first, second] = [SENSOR_UUID, SECOND_UUID].map(sensorUUID => streamOf(made.delegate, sensorUUID))
      const readings = made.recorders.map((recorder, index) => read(recorder.handleRecordingStreamRequest(index + 1)))

      frames(second, 45, 165)

      // The first sensor's stream runs on, a second of its pictures at a time, while the second's stands quiet past the long gap.
      for (let from = 45; from < 405; from += 30) {
        frames(first, from, from + 30)
        await vi.advanceTimersByTimeAsync(1000)
      }

      expect([
        made.ends.map(({ outcome, sensorUUID }) => [outcome, sensorUUID]),
        readings.map(({ done }) => done),
        readings.map(reading => segmentsOf(reading).length),
      ]).toEqual([
        [
          ['gap', SECOND_UUID],
        ],
        [false, true],
        [3, 2],
      ])
    })

    it('ends at a new initialization segment on one sensor\'s stream whose picture description differs that sensor\'s recording alone, as failed, and '
      + 'the other sensor\'s recording runs on', async () => {
      const made = twoSensors()
      const [first, second] = [SENSOR_UUID, SECOND_UUID].map(sensorUUID => streamOf(made.delegate, sensorUUID))
      const readings = made.recorders.map((recorder, index) => read(recorder.handleRecordingStreamRequest(index + 1)))

      frames(first, 45, 165)
      frames(second, 45, 165)
      await settle()
      second.write(tierStreamInitialization({
        parameterSets: TIER_STREAM_PARAMETER_SETS.slice(1),
      }))
      frames(first, 165, 345)
      await settle()

      expect([
        made.ends.map(({ outcome, sensorUUID }) => [outcome, sensorUUID]),
        readings.map(({ done }) => done),
        readings.map(reading => segmentsOf(reading).length),
      ]).toEqual([
        [
          ['failed', SECOND_UUID],
        ],
        [false, true],
        [2, 2],
      ])
    })

    it('ends the recording of one sensor whose queue passes the camera\'s limit on recorded video while no loop reads it, as failed, and the other '
      + 'sensor\'s recording runs on, its loop reading each packet as more than that limit passes through its own queue', async () => {
      const made = twoSensors()
      const streams = [SENSOR_UUID, SECOND_UUID].map(sensorUUID => streamOf(made.delegate, sensorUUID))
      const [looped, unread] = made.recorders.map((recorder, index) => recorder.handleRecordingStreamRequest(index + 1))
      let passed = 0

      void (async () => {
        for await (const { data } of looped) {
          passed += data.length
        }
      })()

      for (let from = 45; from < 600; from += 30) {
        for (const stream of streams) {
          frames(stream, from, from + 30, { octets: HEAVY })
        }

        await settle()
      }

      const backlog = read(unread)

      await settle()

      expect([
        passed > SERVED_RECORDINGS_CEILING,
        made.ends.map(({ outcome, sensorUUID }) => [outcome, sensorUUID]),
        backlog.done,
      ]).toEqual([
        true,
        [
          ['failed', SECOND_UUID],
        ],
        true,
      ])
    })
  })
})
