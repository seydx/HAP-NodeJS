// The camera fixtures every camera spec shares, in a module of their own. No spec imports another and each spec's rows run once.
import type { Mock } from 'vitest'

import type { SerializedAccessory } from '../lib/Accessory.js'
import type {
  CameraRecordingOptions,
  CameraStreamingOptions,
  CameraVideoSensor,
  CameraVideoTier,
  CameraVideoTierOptions,
  MultiTierStreamingDelegate,
  MultiTierStreamingOptions,
  RecordingPacket,
  SnapshotRequest,
  TierStream,
  WebRTCStreamingOptions,
} from '../lib/camera/index.js'
import type { SensorStreamTiers } from '../lib/camera/StreamingOptions.js'
import type {
  CameraBufferRecordingOptions,
  CameraCapabilitiesOptions,
  CameraController,
  CameraControllerCapabilitiesOptions,
  CameraControllerLegacyOptions,
  CameraControllerServiceMap,
  CameraRecordingDelegate,
  CameraStreamingDelegate,
  SnapshotRequestCallback,
} from '../lib/controller/index.js'
import type { AccessoryInformation } from '../lib/definitions/index.js'
import type { HAPConnection } from '../lib/util/eventedhttp.js'
import type { SampleFixture } from './mp4Fixtures.js'
import type { Deferred } from './settle.js'

import { Buffer } from 'node:buffer'
import crypto from 'node:crypto'

import { onTestFinished, vi } from 'vitest'

import { Accessory, Categories, MDNSAdvertiser } from '../lib/Accessory.js'
import { encodeSetupEndpointsRequest } from '../lib/camera/capabilities/setupEndpoints.js'
import {
  AudioBitrate,
  AudioRecordingCodecType,
  AudioRecordingSamplerate,
  AudioStreamingCodecType,
  AudioStreamingSamplerate,
  CameraSensorIntent,
  CameraVideoQuality,
  H264Level,
  H264Profile,
  MediaContainerType,
  SRTPCryptoSuites,
  VideoCodecType,
} from '../lib/camera/index.js'
import { validateVideoSensors } from '../lib/camera/StreamingOptions.js'
import { IdentifierCache } from '../lib/model/IdentifierCache.js'
import { Service } from '../lib/Service.js'
import * as uuid from '../lib/util/uuid.js'
import { prft, soundSample, TIER_STREAM_PICTURE, tierPicture, tierStreamFragment, writeTierFrame } from './mp4Fixtures.js'
import { deferred } from './settle.js'

export { buildEmitterConnection } from './connectionFixtures.js'
export { openingStamp } from './openingStamp.js'

/**
 * A multi-tier streaming delegate whose methods are mocks. A row reads each demand the library raised, writes the stream it handed out and reads the
 * demand's end. A start the row does not script registers a fresh disposable bound to the stream it was handed, at its first line, whose disposal the
 * delegate keeps by that stream, hears its signal, whose abort the delegate keeps by that stream too, and answers nothing. Each start's signal is the
 * second argument its call recorded. A demand's end is read from the disposal alone, which the library makes once at every end, a withdrawal's among them.
 */
export interface ScriptedTierDelegate {
  readonly aborts: Map<TierStream, Mock<() => void>>
  readonly disposals: Map<TierStream, Mock<() => Promise<void>>>
  readonly talkbackStarted: Mock<Required<MultiTierStreamingDelegate>['talkbackStarted']>
  readonly tierDemandStarted: Mock<MultiTierStreamingDelegate['tierDemandStarted']>
}

/**
 * A camera that records from its camera buffer as a row builds it: its options, its scripted streaming delegate, and the stream that delegate's latest
 * demand handed out, the recorded tier's where the camera records one tier and the recorder alone holds a tier. A camera that records several, every tier
 * by default, starts the served tier first, which is why a row that feeds the served tier reads that tier's stream by its tier.
 */
export interface BufferCamera {
  readonly delegate: ScriptedTierDelegate
  readonly options: CameraControllerCapabilitiesOptions & { cameraCapabilities: { streaming: { delegate: ScriptedTierDelegate } } }
  readonly stream: () => TierStream
}

// The ticks of a frame on a tier stream's 90 kHz picture track at 30 frames a second, and of a 20 ms sound on its 48 kHz sound track.
export const FRAME_TICKS = 3000
export const SOUND_TICKS = 960

const FRAMES_PER_SECOND = 30
const PICTURE_TICKS_PER_SECOND = BigInt(FRAME_TICKS * FRAMES_PER_SECOND)

// How far a row's clock moves from one picture a kept stream hands over to the next, in milliseconds: well inside a demand's long-gap time, and a step
// whose pictures stand no more than the buffer's jump limit ahead of their arrival on a clock that does not move.
const KEPT_STREAM_STEP = 500

// A sound's octets: by default a table-of-contents octet whose second frame's length runs past the packet, which means the voice reader reads no duration. For
// a readable sound the table-of-contents octet states a single frame of the speech layer's 20 ms.
export const UNREAD_SOUND = Buffer.alloc(40, 0x5A)
const READ_SOUND = Buffer.concat([
  Buffer.from([0x08]),
  Buffer.alloc(39, 0x5A),
])

/**
 * How {@link frames} writes a tier stream's frames.
 */
export interface FrameOptions {
  // A keyframe every this many frames, counted from frame 0.
  gop?: number
  // Each picture's octets, and each keyframe's when it differs.
  octets?: number
  keyframeOctets?: number
  // The count of frames each fragment's sound is timed behind its own, none by default: a fragment carries the sound timed inside the frame that many
  // frames before its own, which means the sound of a keyframe's frame arrives after the keyframe.
  lag?: number
  // Whether the stream carries sound.
  sound?: boolean
  // Whether each sound opens with a table-of-contents octet the voice reader reads as its 20 ms, where by default it reads none.
  readable?: boolean
  // Whether each keyframe carries the parameter sets in band.
  inBand?: boolean
  // The duration the last sample of each run states in place of its step, from that step and its index, as a muxer that cuts a fragment at every frame
  // states 0 or half a step before the next fragment's decode time moves on by a whole one. A run's other samples state the steps their decode times are
  // read from.
  stated?: (step: number, index: number) => number
  // The decode time a fragment's sound run states in place of the one its index times it at, from that index and that time, which lets a row move the sound
  // against its picture.
  retimeSound?: (index: number, decodeTime: number) => number
  // The NTP time the stream states for its picture's decode time zero, through a producer reference time box in front of each fragment, the box stating
  // that time moved on to its own picture's decode time. Absent, the stream carries no box.
  clock?: bigint
}

export const MOCK_IMAGE = crypto.randomBytes(64)

export const mockStreamingOptions: CameraStreamingOptions = {
  supportedCryptoSuites: [SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80],
  video: {
    codec: {
      profiles: [H264Profile.BASELINE, H264Profile.MAIN, H264Profile.HIGH],
      levels: [H264Level.LEVEL3_1, H264Level.LEVEL3_2, H264Level.LEVEL4_0],
    },
    resolutions: [
      [1920, 1080, 30], // width, height, framerate
      [1280, 960, 30],
      [1280, 720, 30],
      [1024, 768, 30],
      [640, 480, 30],
      [640, 360, 30],
      [480, 360, 30],
      [480, 270, 30],
      [320, 240, 30],
      [320, 240, 15],
      [320, 180, 30],
    ],
  },
  audio: {
    twoWayAudio: true,
    codecs: [
      {
        type: AudioStreamingCodecType.AAC_ELD,
        samplerate: AudioStreamingSamplerate.KHZ_24,
      },
    ],
  },
}

export const mockRecordingOptions: CameraRecordingOptions = {
  prebufferLength: 4000,
  mediaContainerConfiguration: [
    {
      type: MediaContainerType.FRAGMENTED_MP4,
      fragmentLength: 8000,
    },
  ],

  video: {
    type: VideoCodecType.H264,
    parameters: mockStreamingOptions.video.codec,
    resolutions: mockStreamingOptions.video.resolutions,
  },
  audio: {
    codecs: [
      {
        type: AudioRecordingCodecType.AAC_ELD,
        audioChannels: 1,
        bitrateMode: AudioBitrate.VARIABLE,
        samplerate: AudioRecordingSamplerate.KHZ_48,
      },
    ],
  },
}

export class MockDelegate implements CameraStreamingDelegate, CameraRecordingDelegate {
  handleSnapshotRequest(_request: SnapshotRequest, callback: SnapshotRequestCallback): void {
    callback(undefined, MOCK_IMAGE)
  }

  handleStreamRequest(): void {
    throw new Error('Unsupported!')
  }

  prepareStream(): void {
    throw new Error('Unsupported!')
  }

  async* handleRecordingStreamRequest(): AsyncGenerator<RecordingPacket> {
    yield {
      data: Buffer.alloc(64, 0),
      isLast: true,
    }
  }

  closeRecordingStream(): void {
    // do nothing
  }

  updateRecordingActive(): void {
    // do nothing
  }

  updateRecordingConfiguration(): void {
    // do nothing
  }
}

export function createCameraControllerOptions(
  recordingOptions: CameraRecordingOptions = mockRecordingOptions,
  streamingOptions: CameraStreamingOptions = mockStreamingOptions,
  cameraStreamCount = 2,
  delegate: CameraStreamingDelegate & CameraRecordingDelegate = new MockDelegate(),
): CameraControllerLegacyOptions {
  return {
    cameraStreamCount,
    delegate,
    streamingOptions,
    recording: {
      options: recordingOptions,
      delegate,
    },
    sensors: {
      motion: true,
      occupancy: true,
    },
  }
}

// A block's snapshot function that answers every snapshot with the mock picture at once, a mock, which lets a row read each call it was made.
export function snapshotFunction(): Mock<CameraCapabilitiesOptions['snapshot']> {
  return vi.fn<CameraCapabilitiesOptions['snapshot']>().mockResolvedValue(MOCK_IMAGE)
}

/* The whole options of a camera with the camera capabilities block given, its snapshot function a fresh snapshotFunction() where the block gives none,
 * and the controller's own motion and occupancy sensors, the motion sensor such a camera needs. Every camera with the block a spec builds takes its form
 * from here.
 */
export function capabilitiesCameraOptions(
  block: Omit<CameraCapabilitiesOptions, 'snapshot'> & Partial<Pick<CameraCapabilitiesOptions, 'snapshot'>>,
): CameraControllerCapabilitiesOptions {
  return {
    cameraCapabilities: {
      snapshot: snapshotFunction(),
      ...block,
    },
    sensors: {
      motion: true,
      occupancy: true,
    },
  }
}

// A camera's service map without its undefined entries, taken from a given map or from the services a camera constructs: a row restores over it as over
// the map an accessory saved, which holds only the services.
export function definedEntries(map: CameraControllerServiceMap): CameraControllerServiceMap {
  return Object.fromEntries(Object.entries(map).filter(([, service]) => service !== undefined))
}

export function savedMapOf(camera: CameraController): CameraControllerServiceMap {
  return definedEntries(camera.constructServices())
}

// The Setup Endpoints golden vectors, computed by an independent TLV8 writer over the R15 tables and read by the codec's spec and the legacy stream
// management's. The hub request has the shape and length of a hub's write, and the hub answer the shape and length of an accessory's answer to it.
export const SETUP_ENDPOINTS_HUB_REQUEST = 'ARChssPUAABAAIAAAAAAAACxAxcBAQACCjE5Mi4wLjIuMTkDAlrDBAJcwwQlAQEAAhABAgMEBQYHCAkKCwwNDg8QAw4REhMUFRYXGBkaGxwdHgUlAQEAAhAhIiMkJ'
  + 'SYnKCkqKywtLi8wAw4xMjM0NTY3ODk6Ozw9Pg=='
export const SETUP_ENDPOINTS_HUB_ANSWER = 'ARChssPUAABAAIAAAAAAAACxAgEAAxgBAQACCzE5Mi4wLjIuMTMwAwJCxwQCRMcEJQEBAAIQoaKjpKWmp6ipqqusra6vsAMOsbKztLW2t7i5uru8vb4FJQEBAAIQwc'
  + 'LDxMXGx8jJysvMzc7P0AMO0dLT1NXW19jZ2tvc3d4GBA0MCwoHBBEQDw4='
// RFC 3711 appendix B.3's master key and salt, from which the RFC derives its session values and under which ffmpeg protected the SRTP vectors.
export const SRTP_MASTER_KEY = Buffer.from('e1f97a0d3e018be0d64fa32c06de4139', 'hex')
export const SRTP_MASTER_SALT = Buffer.from('0ec675ad498afeebb6960b3aabe6', 'hex')

// This is the fixture request without its port fields.
export const SETUP_ENDPOINTS_WITHOUT_PORTS = 'ARARERERERERERERERERERERAw4BAQACCTEyNy4wLjAuMQQlAQEAAhAAAAAAAAAAAAAAAAAAAAAAAw4AAAAAAAAAAAAAAAAAAAUlAQEAAhAAAAAAAAAAAAAAAAA'
  + 'AAAAAAw4AAAAAAAAAAAAAAAAAAA=='
// This is an IPv6 request whose ports, 80 and 81, are each written at one byte.
export const SETUP_ENDPOINTS_NARROW_PORTS = 'ARAzMzMzMzMzMzMzMzMzMzMzAxIBAQECB2ZlODA6OjEDAVAEAVEEJQEBAAIQAAAAAAAAAAAAAAAAAAAAAAMOAAAAAAAAAAAAAAAAAAAFJQEBAAIQAAAAAAAAAAAA'
  + 'AAAAAAAAAAMOAAAAAAAAAAAAAAAAAAA='
// This is a request under the Disabled suite, its video parameters carrying no key or salt field and its audio parameters zero-length ones.
export const SETUP_ENDPOINTS_DISABLED_SUITE = 'ARBEREREREREREREREREREREAxUBAQACCDEwLjAuMC4yAwJwFwQCchcEAwEBAgUHAQECAgADAA=='

// A Setup Endpoints request for the session given, or, without ports, the fixed request above, which names the default session.
export function buildSetupEndpointsTlv(withPorts = true, sessionIdentifier = '11111111-1111-1111-1111-111111111111'): string {
  if (!withPorts) {
    return SETUP_ENDPOINTS_WITHOUT_PORTS
  }

  const srtp = {
    cryptoSuite: SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80,
    masterKey: Buffer.alloc(16),
    masterSalt: Buffer.alloc(14),
  }

  return encodeSetupEndpointsRequest({
    sessionIdentifier,
    controllerAddress: {
      addressVersion: 'ipv4',
      address: '127.0.0.1',
      videoRTPPort: 5000,
      audioRTPPort: 5001,
    },
    videoSRTPParameters: srtp,
    audioSRTPParameters: srtp,
  })
}

// Multi-tier streaming through a delegate that does nothing, for a camera whose rows raise no demand of their own.
export function idleStreaming(): MultiTierStreamingOptions {
  return {
    delegate: {
      tierDemandStarted: () => undefined,
    },
  }
}

// A disposable bound to a stream, whose disposal the delegate keeps by that stream: what a scripted start registers, and what a row's own script registers.
export function disposableFor(delegate: Pick<ScriptedTierDelegate, 'disposals'>, stream: TierStream): AsyncDisposable {
  const dispose = vi.fn<() => Promise<void>>(async () => undefined)

  delegate.disposals.set(stream, dispose)

  return { [Symbol.asyncDispose]: dispose }
}

// Hears a start's signal in the start's call, and a row reads the moment a withdrawal aborted it.
function hear(delegate: ScriptedTierDelegate, stream: TierStream, signal: AbortSignal): void {
  const aborted = vi.fn<() => void>()

  delegate.aborts.set(stream, aborted)
  signal.addEventListener('abort', aborted, { once: true })
}

export function scriptedTierDelegate(): ScriptedTierDelegate {
  const delegate: ScriptedTierDelegate = {
    aborts: new Map(),
    disposals: new Map(),
    talkbackStarted: vi.fn<Required<MultiTierStreamingDelegate>['talkbackStarted']>(() => undefined),
    tierDemandStarted: vi.fn<MultiTierStreamingDelegate['tierDemandStarted']>(async (stream, signal) => {
      stream.use(disposableFor(delegate, stream))
      hear(delegate, stream, signal)
    }),
  }

  return delegate
}

// The streams the delegate's starts were handed, in the order of the starts, those of one video tier where a row names it.
export function streamsOf(delegate: Pick<ScriptedTierDelegate, 'tierDemandStarted'>, tierId?: number): TierStream[] {
  return delegate.tierDemandStarted.mock.calls.map(([stream]) => stream).filter(stream => (tierId === undefined) || (stream.tier.id === tierId))
}

// The signal a stream's start was handed.
export function signalOf(delegate: Pick<ScriptedTierDelegate, 'tierDemandStarted'>, stream: TierStream): AbortSignal {
  return delegate.tierDemandStarted.mock.calls.find(([started]) => started === stream)![1]
}

// How many times the library released the disposable a stream's start registered.
export function disposedOf(delegate: Pick<ScriptedTierDelegate, 'disposals'>, stream: TierStream): number {
  return delegate.disposals.get(stream)?.mock.calls.length ?? 0
}

// Scripts the delegate's next start to register a disposable bound to its stream at its first line, and then to wait until the row resolves or rejects the
// deferred it answers, answering nothing.
export function pendingStart(delegate: ScriptedTierDelegate, pending: Deferred = deferred()): Deferred {
  delegate.tierDemandStarted.mockImplementationOnce(async (stream, signal) => {
    stream.use(disposableFor(delegate, stream))
    hear(delegate, stream, signal)
    await pending.promise
  })

  return pending
}

// The streams whose demands the library ended, in the order it ended them: each release of the disposable a stream's start registered.
export function endedOf(delegate: Pick<ScriptedTierDelegate, 'disposals'>): TierStream[] {
  const moments = [...delegate.disposals].flatMap(([stream, end]) => end.mock.invocationCallOrder.map(order => [order, stream] as const))

  return moments.sort(([first], [second]) => first - second).map(([, stream]) => stream)
}

/* How many times the library ended the demands of a video tier, or of every tier where a row names none: each release of the disposable a stream's start
 * registered, one at each end. A withdrawal's abort, which comes before its release, is not counted beside it.
 */
export function endsOf(delegate: Pick<ScriptedTierDelegate, 'disposals' | 'tierDemandStarted'>, tierId?: number): number {
  return streamsOf(delegate, tierId).reduce((ends, stream) => ends + disposedOf(delegate, stream), 0)
}

// The conformant video tiers, each within its class's maximum, which every fixture sensor offers, each stating its encoding alone.
const FIXTURE_TIERS: readonly Omit<CameraVideoTierOptions, 'keepRunning' | 'recordOnDemand' | 'use'>[] = [
  {
    bitrate: 1700,
    frameRate: 30,
    height: 1080,
    id: 1,
    quality: CameraVideoQuality.HIGH,
    width: 1920,
  },
  {
    bitrate: 768,
    frameRate: 30,
    height: 720,
    id: 2,
    quality: CameraVideoQuality.MEDIUM,
    width: 1280,
  },
  {
    bitrate: 180,
    frameRate: 15,
    height: 360,
    id: 3,
    quality: CameraVideoQuality.LOW,
    width: 640,
  },
]

// A video sensor entry at the given UUID with the fixture's tiers and audio and the first sensor's dimensions and intent, each changed as the row gives.
export function videoSensor(uuid: string, change: Partial<CameraVideoSensor> = {}): CameraVideoSensor {
  return {
    audio: { bitrate: 24 },
    dimensions: { width: 1920, height: 1080 },
    intent: CameraSensorIntent.MAIN,
    tiers: FIXTURE_TIERS.map(tier => ({ ...tier })),
    uuid,
    ...change,
  }
}

// A video sensor's tier set as the options boundary builds it from the sensor's entry. No row states a wire value.
export function tierSetOf(sensor: CameraVideoSensor): SensorStreamTiers {
  return validateVideoSensors([sensor], idleStreaming(), false).tierSets[0]
}

// The WebRTC settings of a camera that wires the block and opens no session, each at its default.
export function webRTCStreamingOptions(): WebRTCStreamingOptions {
  return {}
}

// The first video sensor of the two-sensor camera, whose dimensions differ from the second's. A row tells one sensor's bounds from the other's.
export const FIRST_VIDEO_SENSOR: CameraVideoSensor = videoSensor('D1000001-0000-4000-8000-000000000001')

// The second video sensor of the two-sensor camera, set apart from the first by its smaller dimensions and its package intent, and Generic by its place.
export const SECOND_VIDEO_SENSOR: CameraVideoSensor = videoSensor('D2000002-0000-4000-8000-000000000002', {
  dimensions: { width: 1280, height: 720 },
  intent: CameraSensorIntent.PACKAGE,
})

// The motionZones functions of the two-sensor camera's sensors, each given to its own sensor.
export interface TwoSensorZones {
  readonly first?: CameraVideoSensor['motionZones']
  readonly second?: CameraVideoSensor['motionZones']
}

// A camera with the camera capabilities block over the first and the second video sensor, in that order, which states no recording option, records every
// tier of both sensors on demand from its camera buffer, and which the motion sensor's and the zones' wiring rows drive as a camera with more than one
// video sensor, each sensor taking the motionZones function given for it.
export function twoSensorCameraOptions(zones: TwoSensorZones = {}): CameraControllerCapabilitiesOptions {
  return capabilitiesCameraOptions({
    videoSensors: [
      { ...FIRST_VIDEO_SENSOR, motionZones: zones.first },
      { ...SECOND_VIDEO_SENSOR, motionZones: zones.second },
    ],
    streaming: idleStreaming(),
  })
}

/* A sensor's tiers, the fixture's, of a camera that records the tiers a row gives by their ids: each given tier follows the camera, which records it, and
 * states recordOnDemand where the row lists it as on demand, and every other tier states the use 'view', which is how a row leaves the sensor out of
 * recording where it gives none. The camera records them in the sensor's order, whatever the order a row gives them in.
 */
export function recordingUses(tierIds: readonly number[], onDemand: readonly number[] = []): CameraVideoTier[] {
  return FIXTURE_TIERS.map((tier): CameraVideoTier => {
    if (!tierIds.includes(tier.id)) {
      return { ...tier, use: 'view' }
    }

    return onDemand.includes(tier.id)
      ? { ...tier, recordOnDemand: true }
      : { ...tier }
  })
}

// A 4K tier of the first sensor that the camera records and offers to no viewer, its fourth beside the fixture's tiers, and on demand where the row
// says. Beside the fixture's High tier it is recorded only where that tier is viewed alone.
export function recordedAlone(recordOnDemand?: boolean): CameraVideoTier {
  return {
    bitrate: 4500,
    frameRate: 30,
    height: 2160,
    id: 4,
    quality: CameraVideoQuality.HIGH,
    recordOnDemand,
    use: 'record',
    width: 3840,
  }
}

// A tier marked keepRunning as the row gives, through the union: a tier whose use is 'record' takes no keepRunning, and passes as it stands.
export function keptRunning(tier: CameraVideoTier, keepRunning: boolean): CameraVideoTier {
  return (tier.use === 'record')
    ? tier
    : { ...tier, keepRunning }
}

/* The two-sensor camera with its block's recording option the one given, and its streaming delegate a script. Every tier of its second sensor states the
 * use 'view', which means the camera records its first sensor alone and views its second: a row goes on testing one recorded sensor beside a sensor the
 * camera does not record, and a row that records both states the second sensor's uses. A row that states no prebuffer records buffered at the default:
 * the option left out, and an object given without a prebuffer key, take a prebuffer of true, which by default records every tier of the first sensor
 * buffered at 5000 milliseconds. Any other value goes through untouched, a prebuffer the row states and a value that is no object among them, which is
 * how a row holds the refusal of a recording option that is not an object, and how a row states a camera on demand.
 */
export function bufferCamera(recording?: CameraBufferRecordingOptions): BufferCamera {
  const options = twoSensorCameraOptions()
  const block = options.cameraCapabilities!
  const [first, second] = block.videoSensors
  const delegate = scriptedTierDelegate()
  const buffered = (recording === undefined) || ((typeof recording === 'object') && (recording !== null) && !('prebuffer' in recording))
    ? { prebuffer: true, ...recording }
    : recording

  return {
    delegate,
    options: {
      ...options,
      cameraCapabilities: {
        ...block,
        recording: buffered,
        streaming: { ...block.streaming, delegate },
        videoSensors: [
          first,
          {
            ...second,
            tiers: recordingUses([]),
          },
        ],
      },
    },
    stream: () => delegate.tierDemandStarted.mock.calls.at(-1)![0],
  }
}

// Writes a tier stream's frames from one index up to another at 30 a second, one fragment a frame, a keyframe every gop frames, the picture timed at its
// index and each fragment carrying the 20 ms sounds timed inside its frame, or inside the frame `lag` frames before it when the sound lags, behind a
// producer reference time box where a clock is given.
export function frames(stream: TierStream, from: number, to: number, options: FrameOptions = {}): void {
  const {
    gop = FRAMES_PER_SECOND,
    inBand = false,
    keyframeOctets,
    lag = 0,
    octets = 100,
    readable = false,
    clock,
    retimeSound,
    sound = true,
    stated,
  } = options
  const restated = (sample: SampleFixture, step: number, index: number): SampleFixture => stated === undefined
    ? sample
    : {
        ...sample,
        duration: stated(step, index),
      }

  for (let index = from; index < to; index++) {
    const keyframe = index % gop === 0
    const timed = index - lag
    // The sounds whose 20 ms start falls inside a frame of a thirtieth of a second, five for every three frames.
    const first = Math.ceil(timed * 5 / 3)
    const last = Math.ceil((timed + 1) * 5 / 3)
    const pictureTime = index * FRAME_TICKS
    const soundTime = Math.max(first, 0) * SOUND_TICKS
    const fragment = tierStreamFragment({
      picture: [
        restated(tierPicture({
          inBand,
          keyframe,
          octets: keyframe
            ? keyframeOctets ?? octets
            : octets,
        }), FRAME_TICKS, index),
      ],
      pictureTime: BigInt(pictureTime),
      sound: sound && (timed >= 0)
        ? Array.from({ length: last - first }, (_, offset) => {
            const sample = soundSample(readable
              ? READ_SOUND
              : UNREAD_SOUND)

            return first + offset === last - 1
              ? restated(sample, SOUND_TICKS, first + offset)
              : sample
          })
        : [],
      soundTime: BigInt(retimeSound?.(index, soundTime) ?? soundTime),
    })

    stream.write(clock === undefined
      ? fragment
      : Buffer.concat([
          prft({
            mediaTime: BigInt(pictureTime),
            ntpTime: clock + (BigInt(pictureTime) << 32n) / PICTURE_TICKS_PER_SECOND,
            trackId: TIER_STREAM_PICTURE,
          }),
          fragment,
        ]))
  }
}

// The fake clock's asynchronous advance, which runs each due timer's reactions before the next timer is due, for a row that keeps a stream through it.
export async function advanceAsync(step: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(step)
}

/**
 * How {@link keepStreaming} keeps tier streams handing over pictures.
 */
export interface KeptStreamOptions {
  // Moves the row's clock by one step: the fake clock's own synchronous advance by default, or an asynchronous one, whose promise the helper waits on
  // before each next picture and answers a promise of its own for.
  readonly advance?: (step: number) => unknown
  // The decode time of the first picture, in microseconds from each stream's initialization segment, 0 by default, each later picture a step on: a row
  // that keeps a stream again, or writes its own frame after, times it at or past the time the run before reached.
  readonly from?: number
}

/**
 * Keeps tier streams handing over pictures while a row moves its clock, for a row whose subject is another timer, which means no silence bound of a
 * stream's demand runs out: before each step of the kept stream, or the rest of the time where less is left, each stream is written one picture that is no
 * keyframe, its decode time the step's distance from the one before. A viewer waiting for a keyframe is sent none of them, and each demand counts every
 * one. Each picture keeps step with its arrival where the row fakes the steady clock, and runs ahead of it where the steady clock is real, the pacer then
 * holding a later frame of the stream back by up to its ceiling. A stream the suites have written nothing to is written its initialization segment
 * first, through writeTierFrame.
 * @param streams - The streams, a view from away's every tier among them.
 * @param time - How long the row's clock moves, in milliseconds.
 * @param options - How the clock moves and where the pictures' decode times start.
 * @returns A promise settled after the last step where the advance is asynchronous, and nothing where it is synchronous.
 */
export function keepStreaming(streams: readonly TierStream[], time: number, options: KeptStreamOptions & { readonly advance: (step: number) => Promise<unknown> }):
Promise<void>
export function keepStreaming(streams: readonly TierStream[], time: number, options?: KeptStreamOptions): void
export function keepStreaming(streams: readonly TierStream[], time: number, options: KeptStreamOptions = {}): Promise<void> | void {
  const { advance = (step: number): unknown => vi.advanceTimersByTime(step), from = 0 } = options
  const { data } = tierPicture()
  const run = (elapsed: number): Promise<void> | void => {
    let moved = elapsed

    while (moved < time) {
      for (const stream of streams) {
        writeTierFrame(stream, 'video', { data, time: from + moved * 1000 })
      }

      const step = Math.min(KEPT_STREAM_STEP, time - moved)
      const reached = moved + step
      const advanced = advance(step)

      if (advanced instanceof Promise) {
        return advanced.then(() => run(reached))
      }

      moved = reached
    }
  }

  return run(0)
}

// A sensor's motionZones function that applies every call at once, a mock, which lets a row read each call it was made.
export function motionZonesFunction(): Mock<NonNullable<CameraVideoSensor['motionZones']>> {
  return vi.fn<NonNullable<CameraVideoSensor['motionZones']>>().mockResolvedValue(undefined)
}

export function buildMockConnection(): HAPConnection {
  return {
    localAddress: '127.0.0.1',
    getLocalAddress: vi.fn().mockReturnValue('127.0.0.1'),
    setMaxListeners: vi.fn(),
    getMaxListeners: vi.fn().mockReturnValue(10),
    isAlive: vi.fn().mockReturnValue(true),
    isAuthenticated: vi.fn().mockReturnValue(true),
    on: vi.fn(),
    removeListener: vi.fn(),
  } as unknown as HAPConnection
}

// The identity every numbered accessory of the camera specs takes where a row hands none. A row numbers over an identifier cache of its own, and no row
// reads another's numbers.
export const NUMBERED_ACCESSORY_UUID = uuid.generate('numbered camera accessory')
export const NUMBERED_USERNAME = 'AA:BB:CC:DD:EE:FF'

/**
 * Hands a camera the context of a published accessory: the numbered accessory's UUID, the username the row names or none, and a fresh Accessory Information service named
 * `Camera`, as the numbered accessory is, which means a problem the camera prints opens with that name. A published context with no username is
 * one no accessory hands: a row that reads neither the clip path's identity nor the restore-complete mark leaves each as its configure left it, and the
 * camera's accessory reads published from here on.
 * @param camera - The camera, configured.
 * @param username - The username the context carries, none where the row names none.
 * @param accessoryUUID - The accessory's UUID, the numbered accessory's where the row names none, which a row gives each of its cameras its own of where it
 * reads each camera's problems apart.
 */
export function handPublishedContext(camera: CameraController, username?: string, accessoryUUID = NUMBERED_ACCESSORY_UUID): void {
  camera.handleAccessoryContext({
    accessoryInformation: new Service.AccessoryInformation('Camera') as AccessoryInformation,
    accessoryUUID,
    published: true,
    username,
  })
}

// An accessory carrying the given camera, configured and then numbered over the given cache, as a publish numbers it.
export function numberedAccessory(
  camera: CameraController,
  cache = new IdentifierCache(NUMBERED_USERNAME),
  accessory = new Accessory('Camera', NUMBERED_ACCESSORY_UUID),
): Accessory {
  accessory.configureController(camera)
  accessory._assignIDs(cache)

  return accessory
}

// A saved accessory restored as a cached accessory restores at startup, carrying the given camera and numbered over the given cache.
export function restoredAccessory(saved: Accessory, camera: CameraController, cache = new IdentifierCache(NUMBERED_USERNAME)): Accessory {
  return numberedAccessory(camera, cache, Accessory.deserialize(Accessory.serialize(saved)))
}

// Every number an accessory holds: a service's under its identifier, and a characteristic's under its service's identifier and its own UUID.
export function numbersOf(accessory: Accessory): Record<string, number> {
  const numbers: Record<string, number> = {}

  for (const service of accessory.services) {
    const id = service.getServiceId()
    numbers[id] = service.iid!

    for (const characteristic of service.characteristics) {
      numbers[`${id}|${characteristic.UUID}`] = characteristic.iid!
    }
  }

  return numbers
}

// The accessory's debounce of the configuration pass a configure enqueues, one second, and a margin past it, which lets a run read the number the pass leaves.
const CONFIGURATION_PASS_WAIT = 1100

/**
 * One run of a camera's accessory in the restart harness: the accessory as the run left it, unpublished, and its configuration number at its publish and
 * after the configure's debounced configuration pass.
 */
export interface RestartRun {
  readonly accessory: Accessory
  readonly atPublish: number
  readonly afterPass: number
}

/**
 * A camera's accessory over restarts under one username of its own, each run as Homebridge runs one: the last run's accessory taken through
 * `Accessory.serialize` and `Accessory.deserialize`, or a fresh accessory at the first run, the camera configured before or after the publish, the
 * publish through the suite's mocked advertiser, what the row does on the running camera, the configure's debounced configuration pass run, then the
 * accessory unpublished, which settles once its records, its controller data among them, are on disk, and the accessory serialized, since Homebridge's
 * shutdown unpublishes each accessory before it saves the accessory cache. A run never destroys the accessory, since a destroy deletes the accessory
 * record, the identifier cache and the controller data the next run restores. The row's end removes each run's camera and deletes the username's data.
 */
export interface RestartHarness {
  readonly username: string
  run: (camera: CameraController, configure: 'after' | 'before', act?: (accessory: Accessory) => void) => Promise<RestartRun>
}

export function restartHarness(): RestartHarness {
  const username = Array.from(crypto.randomBytes(6), octet => octet.toString(16).padStart(2, '0').toUpperCase()).join(':')
  const cameras: CameraController[] = []
  let saved: SerializedAccessory | undefined

  onTestFinished(() => {
    for (const camera of cameras) {
      camera.handleControllerRemoved()
    }

    Accessory.cleanupAccessoryData(username)
  })

  return {
    username,
    run: async (camera, configure, act) => {
      const accessory = saved
        ? Accessory.deserialize(saved)
        : new Accessory('Camera', NUMBERED_ACCESSORY_UUID)

      cameras.push(camera)

      if (configure === 'before') {
        accessory.configureController(camera)
      }

      await accessory.publish({
        advertiser: MDNSAdvertiser.BONJOUR,
        category: Categories.CAMERA,
        pincode: '031-45-154',
        username,
      })

      const atPublish = accessory._accessoryInfo!.getConfigVersion()

      if (configure === 'after') {
        accessory.configureController(camera)
      }

      act?.(accessory)
      await new Promise(resolve => setTimeout(resolve, CONFIGURATION_PASS_WAIT))

      const afterPass = accessory._accessoryInfo!.getConfigVersion()

      await accessory.unpublish()
      saved = Accessory.serialize(accessory)

      return { accessory, afterPass, atPublish }
    },
  }
}
