import type { CameraBufferRecordingOptions, CameraCapabilitiesOptions, CameraControllerOptions } from '../controller/index.js'
import type { CameraTierUse, CameraVideoSensor, CameraVideoTier, CameraVideoTierOptions, MultiTierStreamingOptions } from './StreamingOptions.js'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  capabilitiesCameraOptions,
  idleStreaming,
  keptRunning,
  recordedAlone,
  recordingUses,
  savedMapOf,
  videoSensor,
} from '../../test-utils/cameraFixtures.js'
import { captureDebug, captureDebugEvents } from '../../test-utils/engineDebug.js'
import { Characteristic } from '../Characteristic.js'
import { CameraController, DoorbellController } from '../controller/index.js'
import * as uuid from '../util/uuid.js'
import { CameraSensorIntent, CameraSensorType, decodeCameraCapabilities } from './capabilities/cameraSensors.js'
import {
  CameraVideoQuality,
  decodeSupportedAudioStreamTiers,
  decodeSupportedVideoStreamTiers,
  TieredAudioBitDepth,
  TieredAudioCodecType,
  TieredAudioSampleRate,
  TieredVideoCodecType,
} from './capabilities/streamTiers.js'
import { MultiTierStreamManagement } from './MultiTierStreamManagement.js'
import { SensorRegistry } from './SensorRegistry.js'
import { validateVideoSensors } from './StreamingOptions.js'

import '../definitions/index.js'

const SENSOR_A = videoSensor('a1b2c3d4-0000-4000-8000-000000000001')
const SENSOR_B = videoSensor('b0000002-0000-4000-8000-000000000002')

function withCapabilities(videoSensors: CameraVideoSensor[], streaming: MultiTierStreamingOptions = idleStreaming(), strict?: boolean): CameraControllerOptions {
  return capabilitiesCameraOptions({
    videoSensors,
    streaming,
    strict,
  })
}

// The first sensor with its tiers changed by the row.
function tiersWith(change: (tiers: CameraVideoTier[]) => CameraVideoTier[]): CameraVideoSensor {
  return {
    ...SENSOR_A,
    tiers: change(SENSOR_A.tiers),
  }
}

// A sensor whose audio states the source given.
function sourced(sensor: CameraVideoSensor, source: CameraVideoSensor['audio']['source']): CameraVideoSensor {
  return {
    ...sensor,
    audio: { ...sensor.audio, source },
  }
}

// The first sensor stating the uses of a camera that records the tiers given by their identifiers, each other tier viewed alone, those listed as on
// demand stating recordOnDemand.
function recordingOf(tierIds: readonly number[], onDemand: readonly number[] = []): CameraVideoSensor {
  return {
    ...SENSOR_A,
    tiers: recordingUses(tierIds, onDemand),
  }
}

/* The first sensor of the form's own example: tier 1, High, viewed alone, tiers 2 and 3 viewed and recorded, tier 3 on demand, and a 4K High tier 4
 * recorded alone, which a camera that buffers serves from, its sound under 'tier' taken from tier 1, the best tier a viewer is offered. Tier 4 on demand
 * where the row says, which serves from tier 2.
 */
function formExample(onDemand = false): CameraVideoSensor {
  return {
    ...SENSOR_A,
    tiers: [
      ...recordingUses([2, 3], [3]),
      recordedAlone(onDemand),
    ],
  }
}

// The first sensor with each tier offered to viewers alone and a 4K tier 4 recorded alone, the camera's one recorded tier.
const RECORDED_ALONE_ONLY: CameraVideoSensor = {
  ...SENSOR_A,
  tiers: [
    ...recordingUses([]),
    recordedAlone(),
  ],
}

// A sensor whose tiers given by their identifiers state the use given, each such tier its encoding and its use alone, and whose every other tier is as it is.
function withUses(sensor: CameraVideoSensor, uses: Readonly<Record<number, CameraTierUse>>): CameraVideoSensor {
  return {
    ...sensor,
    tiers: sensor.tiers.map(({ bitrate, frameRate, height, id, quality, width }, index) => (id in uses)
      ? {
          bitrate,
          frameRate,
          height,
          id,
          quality,
          use: uses[id],
          width,
        }
      : sensor.tiers[index]),
  }
}

// A sensor every one of whose tiers states the use 'view', which a camera that records views alone.
function viewedAlone(sensor: CameraVideoSensor): CameraVideoSensor {
  return withUses(sensor, Object.fromEntries(sensor.tiers.map(({ id }) => [id, 'view'])))
}

// The first sensor's tiers as their encodings alone, on which a row states a member a tier's use refuses, as an untyped caller can.
const ENCODINGS = SENSOR_A.tiers.map(({ bitrate, frameRate, height, id, quality, width }) => ({
  bitrate,
  frameRate,
  height,
  id,
  quality,
  width,
}))

// The supply a row expects the boundary to settle: the camera's prebuffer, and each recorded tier by its id with its own, in the order given.
function supplied(prebuffer: number, prebuffers: readonly (readonly [number, number])[]): { prebuffer: number, prebuffers: Map<number, number> } {
  return {
    prebuffer,
    prebuffers: new Map(prebuffers),
  }
}

// The second sensor advertising its tiers smallest first, its identifiers reversed: its best tier is its last, tier 3.
const SMALLEST_FIRST: CameraVideoSensor = {
  ...SENSOR_B,
  tiers: SENSOR_B.tiers.map(tier => ({ ...tier, id: 4 - tier.id })).reverse(),
}

/* The cases of a sensor's sound, each named short enough to print whole in a title: the sensors a camera states, each tier stating its use or following
 * the camera, the recording option, if any, the one whose tier set a row reads, by its index, the source and the sound tier the options boundary settles
 * on that set, and the tiers whose settled entry reads that their stream must carry the sensor's sound. A lesser tier is one that is not its sensor's
 * best. The case of a sensor that is not the recorded sensor records the first sensor's tier 2, which means the second sensor's best tier is neither its
 * first nor the one whose identifier the served tier carries.
 */
const SOUND_CASES: {
  readonly name: string
  readonly sensors: CameraVideoSensor[]
  readonly recording?: CameraBufferRecordingOptions | false
  readonly read: number
  readonly audioSource: 'shared' | 'tier'
  readonly soundTierId: number
  readonly sounding: number[]
}[] = [
  {
    audioSource: 'tier',
    name: 'states no source',
    read: 0,
    sensors: [SENSOR_A],
    soundTierId: 1,
    sounding: [1, 2, 3],
  },
  {
    audioSource: 'tier',
    name: 'states \'tier\'',
    read: 0,
    sensors: [
      sourced(SENSOR_A, 'tier'),
    ],
    soundTierId: 1,
    sounding: [1, 2, 3],
  },
  {
    audioSource: 'shared',
    name: 'is shared and recorded by default',
    read: 0,
    sensors: [
      sourced(SENSOR_A, 'shared'),
    ],
    soundTierId: 1,
    sounding: [1],
  },
  {
    audioSource: 'shared',
    name: 'is shared and recorded on a lesser tier',
    read: 0,
    sensors: [
      sourced(recordingOf([2]), 'shared'),
    ],
    soundTierId: 2,
    sounding: [2],
  },
  {
    audioSource: 'shared',
    name: 'is shared and not the recorded sensor',
    read: 1,
    sensors: [
      recordingOf([2]),
      sourced(viewedAlone(SMALLEST_FIRST), 'shared'),
    ],
    soundTierId: 3,
    sounding: [3],
  },
  {
    audioSource: 'shared',
    name: 'is shared and recorded on two lesser tiers',
    read: 0,
    sensors: [
      sourced(recordingOf([2, 3]), 'shared'),
    ],
    soundTierId: 2,
    sounding: [2],
  },
  {
    audioSource: 'shared',
    name: 'is shared and served from a tier no viewer is offered',
    read: 0,
    recording: { prebuffer: true },
    sensors: [
      sourced(formExample(), 'shared'),
    ],
    soundTierId: 4,
    sounding: [4],
  },
  {
    audioSource: 'shared',
    name: 'is shared and records a tier no viewer is offered alone',
    read: 0,
    sensors: [
      sourced(RECORDED_ALONE_ONLY, 'shared'),
    ],
    soundTierId: 4,
    sounding: [4],
  },
  {
    audioSource: 'shared',
    name: 'is shared, a tier alone on demand',
    read: 0,
    recording: { prebuffer: true },
    sensors: [
      sourced(formExample(true), 'shared'),
    ],
    soundTierId: 2,
    sounding: [2],
  },
  {
    audioSource: 'shared',
    name: 'is shared and records nothing',
    read: 0,
    recording: false,
    sensors: [
      sourced(SMALLEST_FIRST, 'shared'),
    ],
    soundTierId: 3,
    sounding: [3],
  },
  {
    audioSource: 'tier',
    name: 'states \'tier\', recorded on a lesser tier',
    read: 0,
    sensors: [
      sourced(recordingOf([2]), 'tier'),
    ],
    soundTierId: 1,
    sounding: [1, 2, 3],
  },
  {
    audioSource: 'tier',
    name: 'states \'tier\' and is served from a better tier no viewer is offered',
    read: 0,
    recording: { prebuffer: true },
    sensors: [
      formExample(),
    ],
    soundTierId: 1,
    sounding: [1, 2, 3, 4],
  },
  {
    audioSource: 'tier',
    name: 'states \'tier\' and records on demand a tier no viewer is offered',
    read: 0,
    recording: { prebuffer: true },
    sensors: [
      formExample(true),
    ],
    soundTierId: 1,
    sounding: [1, 2, 3],
  },
]

interface MinimumOutcome {
  debug: string[]
  strict: unknown
  warnings: unknown[][]
}

// What a minimum does to a construction by default and then under strict: the lines it adds to the row's one capture of the camera controller's debug
// name, the warnings it prints and the error it throws under strict, which a minimum writes as one debug line, warns of never and throws as a TypeError.
function minimumOutcome(lines: string[], sensor: CameraVideoSensor, streaming: MultiTierStreamingOptions = idleStreaming()): MinimumOutcome {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const written = lines.length
  const warned = warn.mock.calls.length
  const construct = (strict?: boolean): CameraController => new CameraController(withCapabilities([sensor], streaming, strict))
  const outcome = (strict: unknown): MinimumOutcome => ({
    debug: lines.slice(written),
    strict,
    warnings: warn.mock.calls.slice(warned),
  })

  construct()

  try {
    construct(true)
  } catch (error) {
    return outcome(error)
  }

  return outcome(undefined)
}

function minimum(sentence: string): MinimumOutcome {
  return {
    debug: [sentence],
    strict: new TypeError(sentence),
    warnings: [],
  }
}

// A configured camera's Camera Capabilities value, decoded.
function capabilitiesOf(camera: CameraController): ReturnType<typeof decodeCameraCapabilities> {
  const service = savedMapOf(camera)[SensorRegistry.SERVICE_KEY]!

  return decodeCameraCapabilities(service.getCharacteristic(Characteristic.CameraCapabilitiesData).value as string)
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('multi-tier streaming options', () => {
  it('constructs a camera with the fixture streaming and warns nothing', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    expect(() => new CameraController(withCapabilities([SENSOR_A, SENSOR_B]))).not.toThrow()
    expect(warn).not.toHaveBeenCalled()
  })

  it('refuses a block without video sensors', () => {
    const construct = (): CameraController => new CameraController(withCapabilities([]))

    expect(construct).toThrow(TypeError)
    expect(construct).toThrow('The camera capabilities block lists no video sensors, but it needs at least one.')
  })

  it('refuses a videoSensors that is no array, a streaming that is no object, a streaming delegate without tierDemandStarted and an entry that is no '
    + 'object, naming its index, each in that order and before any sensor\'s UUID is read', () => {
    // A camera whose block holds the members given in place of the fixture's, as an untyped caller can give them.
    const construct = (members: Partial<Record<'streaming' | 'videoSensors', unknown>>) => (): CameraController => new CameraController(
      capabilitiesCameraOptions({
        streaming: idleStreaming(),
        videoSensors: [SENSOR_A],
        ...members,
      } as CameraCapabilitiesOptions),
    )
    const videoSensors = new TypeError('The camera capabilities block has no videoSensors list, which states each video sensor.')
    const streaming = new TypeError('The camera capabilities block has no streaming member, which states the multi-tier streaming delegate.')
    const tierDemandStarted = new TypeError('The camera capabilities block\'s streaming delegate has no tierDemandStarted function, which starts each video '
      + 'tier\'s stream.')

    for (const members of [
      { videoSensors: undefined },
      { videoSensors: SENSOR_A },
      { streaming: undefined, videoSensors: 'sensors' },
    ]) {
      expect(construct(members)).toThrow(videoSensors)
    }

    for (const members of [
      { streaming: undefined },
      { streaming: null },
      {
        streaming: 5,
        videoSensors: [null],
      },
    ]) {
      expect(construct(members)).toThrow(streaming)
    }

    for (const delegate of [
      undefined,
      {},
      { tierDemandStarted: 'start' },
    ]) {
      expect(construct({
        streaming: { delegate },
      })).toThrow(tierDemandStarted)
    }

    expect(construct({
      streaming: { delegate: {} },
      videoSensors: [null],
    })).toThrow(tierDemandStarted)
    expect(construct({
      videoSensors: [null],
    })).toThrow(new TypeError('The video sensor at index 0 is not an object.'))
    expect(construct({
      videoSensors: [SENSOR_A, 7],
    })).toThrow(new TypeError('The video sensor at index 1 is not an object.'))
    expect(construct({
      videoSensors: [
        { ...SENSOR_A, uuid: 'not a UUID' },
        null,
      ],
    })).toThrow(new TypeError('The video sensor at index 1 is not an object.'))
  })

  it('refuses two video tiers sharing an identifier', () => {
    const sensor = tiersWith(tiers => tiers.map(tier => ({
      ...tier,
      id: Math.min(tier.id, 2),
    })))
    const construct = (): CameraController => new CameraController(withCapabilities([sensor]))

    expect(construct).toThrow(TypeError)
    expect(construct).toThrow('The video sensor "a1b2c3d4-0000-4000-8000-000000000001" has two tiers with the id 2.')
  })

  it('refuses a video sensor whose intent is not a sensor intent, and accepts it once its intent is one', () => {
    const construct = (intent: CameraSensorIntent): CameraController => new CameraController(withCapabilities([
      { ...SENSOR_A, intent },
    ]))

    expect(() => construct(7 as CameraSensorIntent))
      .toThrow(new TypeError('The intent of the video sensor "a1b2c3d4-0000-4000-8000-000000000001", 7, is not a sensor intent.'))

    for (const intent of Object.values(CameraSensorIntent)) {
      expect(() => construct(intent)).not.toThrow()
    }
  })

  it('refuses a video tier whose quality is not a video quality, and accepts it once its quality is one', () => {
    const construct = (quality: CameraVideoQuality): CameraController => new CameraController(withCapabilities([
      tiersWith(tiers => tiers.map(tier => tier.id === 2
        ? { ...tier, quality }
        : tier)),
    ]))

    expect(() => construct(7 as CameraVideoQuality))
      .toThrow(new TypeError('The quality of the tier 2 of the video sensor "a1b2c3d4-0000-4000-8000-000000000001", 7, is not a video quality.'))
    expect(() => construct(CameraVideoQuality.MEDIUM)).not.toThrow()
  })

  it('refuses stream tiers the stream tier codec cannot encode, carrying the codec\'s error', () => {
    const sensor = tiersWith(tiers => tiers.map(tier => ({
      ...tier,
      frameRate: 300,
    })))
    const construct = (): CameraController => new CameraController(withCapabilities([sensor]))

    expect(construct).toThrow(TypeError)
    expect(construct).toThrow('The video sensor "a1b2c3d4-0000-4000-8000-000000000001" has tiers the stream tier codec cannot encode.')
    expect(construct).toThrow(expect.objectContaining({
      cause: expect.any(RangeError),
    }))
  })

  it('refuses a tier whose use is \'record\' the stream tier codec cannot encode on a camera that records nothing, as it refuses any tier', () => {
    const sensor: CameraVideoSensor = {
      ...SENSOR_A,
      tiers: [
        ...SENSOR_A.tiers,
        {
          ...recordedAlone(),
          frameRate: 300,
        },
      ],
    }
    const construct = (): ReturnType<typeof validateVideoSensors> => validateVideoSensors([sensor], idleStreaming(), false, false)

    expect(construct).toThrow(new TypeError('The video sensor "a1b2c3d4-0000-4000-8000-000000000001" has tiers the stream tier codec cannot encode.'))
    expect(construct).toThrow(expect.objectContaining({
      cause: expect.any(RangeError),
    }))
  })

  it('advertises each entry in the plugin\'s order, the first Primary and the rest Generic, with one capability for each tier and the values only the '
    + 'library fills in', () => {
    const packageSensor = videoSensor('C3000003-0000-4000-8000-000000000003', {
      dimensions: { width: 1280, height: 720 },
      intent: CameraSensorIntent.PACKAGE,
    })
    const mainSensor = videoSensor('a1b2c3d4-0000-4000-8000-000000000001', {
      audio: { bitrate: 32, packetTime: 40 },
      tiers: SENSOR_A.tiers.map(tier => tier.id === 2
        ? { ...tier, peakBitrate: 900 }
        : tier),
    })
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const camera = new CameraController(withCapabilities([packageSensor, mainSensor]))
    const map = savedMapOf(camera)
    const capabilityOf = (sensor: CameraVideoSensor, tier: CameraVideoTier, peakBitRate: number): object => ({
      identifier: uuid.generate(`${sensor.uuid.toLowerCase()}:${tier.id}`),
      videoQuality: tier.quality,
      width: tier.width,
      height: tier.height,
      framesPerSecond: tier.frameRate,
      averageBitRate: tier.bitrate,
      peakBitRate,
    })

    expect(capabilitiesOf(camera)).toEqual({
      version: 1,
      cameraSensors: [
        {
          sensorDimensions: { width: 1280, height: 720 },
          sensorUUID: 'c3000003-0000-4000-8000-000000000003',
          sensorType: CameraSensorType.PRIMARY,
          sensorIntent: CameraSensorIntent.PACKAGE,
          videoStreamCapabilities: [
            capabilityOf(packageSensor, packageSensor.tiers[0], 1800),
            capabilityOf(packageSensor, packageSensor.tiers[1], 800),
            capabilityOf(packageSensor, packageSensor.tiers[2], 190),
          ],
        },
        {
          sensorDimensions: { width: 1920, height: 1080 },
          sensorUUID: 'a1b2c3d4-0000-4000-8000-000000000001',
          sensorType: CameraSensorType.GENERIC,
          sensorIntent: CameraSensorIntent.MAIN,
          videoStreamCapabilities: [
            capabilityOf(mainSensor, mainSensor.tiers[0], 1800),
            capabilityOf(mainSensor, mainSensor.tiers[1], 900),
            capabilityOf(mainSensor, mainSensor.tiers[2], 190),
          ],
        },
      ],
    })

    for (const [sensor, packetTime, bitrate] of [
      [packageSensor, 20, 24000],
      [mainSensor, 40, 32000],
    ] as const) {
      const service = map[MultiTierStreamManagement.serviceKey(sensor.uuid)]!

      expect(decodeSupportedVideoStreamTiers(service.getCharacteristic(Characteristic.SupportedVideoStreamTiers).value as string)).toEqual({
        codec: TieredVideoCodecType.H265,
        payloadType: 99,
        tiers: sensor.tiers.map(tier => ({
          identifier: tier.id,
          quality: tier.quality,
          targetAverageBitrate: tier.bitrate,
          width: tier.width,
          height: tier.height,
          frameRate: tier.frameRate,
        })),
      })
      expect(decodeSupportedAudioStreamTiers(service.getCharacteristic(Characteristic.SupportedAudioStreamTiers).value as string)).toEqual({
        codec: TieredAudioCodecType.OPUS,
        payloadType: 110,
        tiers: [
          {
            identifier: 1,
            targetAverageBitrate: bitrate,
            sampleRate: TieredAudioSampleRate.KHZ_48,
            bitDepth: TieredAudioBitDepth.BITS_16,
            packetTime,
            numberOfChannels: 1,
          },
        ],
      })
    }
  })

  it('advertises a capability and a stream tier for each tier a viewer is offered, in the sensor\'s order, and none for a tier whose use is \'record\'', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const sensor = formExample()
    const camera = new CameraController(withCapabilities([sensor]))
    const service = savedMapOf(camera)[MultiTierStreamManagement.serviceKey(sensor.uuid)]!
    const offered = [1, 2, 3]

    expect(capabilitiesOf(camera).cameraSensors[0].videoStreamCapabilities.map(({ identifier }) => identifier))
      .toEqual(offered.map(id => uuid.generate(`${sensor.uuid}:${id}`)))
    expect(decodeSupportedVideoStreamTiers(service.getCharacteristic(Characteristic.SupportedVideoStreamTiers).value as string).tiers
      .map(({ identifier }) => identifier)).toEqual(offered)
  })

  it('advertises each tier\'s peak as given, or as its class\'s maximum where its bitrate is at or under it, or as its bitrate otherwise', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const peaksOf = (change: Partial<CameraVideoTierOptions>): number[] => {
      const sensor = tiersWith(tiers => tiers.map(candidate => candidate.id === 1
        ? {
            ...candidate,
            ...change,
          } as CameraVideoTier
        : candidate))

      return capabilitiesOf(new CameraController(withCapabilities([sensor]))).cameraSensors[0].videoStreamCapabilities.map(({ peakBitRate }) => peakBitRate)
    }

    expect(peaksOf({})[0]).toBe(1800)
    expect(peaksOf({ bitrate: 2000 })[0]).toBe(2000)
    expect(peaksOf({ bitrate: 900, height: 500, width: 1000 })[0]).toBe(900)
    expect(peaksOf({ peakBitrate: 2500 })[0]).toBe(2500)
  })

  it('refuses each entry the boundary cannot state with a TypeError naming its member, warning nothing, a UUID that is no UUID ahead of every other', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const a = 'a1b2c3d4-0000-4000-8000-000000000001'
    const unencodable = tiersWith(tiers => tiers.map(tier => ({ ...tier, frameRate: 300 })))
    const cases: [CameraVideoSensor[], string][] = [
      [
        [
          { ...SENSOR_A, tiers: undefined as unknown as CameraVideoTier[] },
        ],
        `The tiers of the video sensor "${a}" are missing or empty, but each sensor takes at least one.`,
      ],
      [
        [
          { ...SENSOR_A, tiers: [] },
        ],
        `The tiers of the video sensor "${a}" are missing or empty, but each sensor takes at least one.`,
      ],
      [
        [
          tiersWith(tiers => [
            ...tiers,
            { ...tiers[0] },
          ]),
        ],
        `The video sensor "${a}" has two tiers with the id 1.`,
      ],
      [
        [
          tiersWith(tiers => tiers.map(tier => ({ ...tier, peakBitrate: tier.bitrate - 100 }))),
        ],
        `The peakBitrate of the tier 1 of the video sensor "${a}", 1600 kbps, is below its bitrate of 1700 kbps.`,
      ],
      [
        [
          { ...SENSOR_A, motionZones: 'zones' as unknown as CameraVideoSensor['motionZones'] },
        ],
        `The motionZones of the video sensor "${a}" is not a function.`,
      ],
      [
        [
          tiersWith(tiers => tiers.map(tier => keptRunning(tier, 'yes' as unknown as boolean))),
        ],
        `The keepRunning of the tier 1 of the video sensor "${a}" is not a boolean.`,
      ],
      [
        [
          {
            ...SENSOR_A,
            tiers: [
              { ...ENCODINGS[0], use: 'all' as unknown as CameraTierUse },
              ...ENCODINGS.slice(1),
            ],
          },
        ],
        `The use of the tier 1 of the video sensor "${a}", all, is not 'view', 'record' or 'both'.`,
      ],
      [
        [
          {
            ...SENSOR_A,
            tiers: [
              { ...ENCODINGS[0], recordOnDemand: 'yes' as unknown as boolean },
              ...ENCODINGS.slice(1),
            ],
          },
        ],
        `The recordOnDemand of the tier 1 of the video sensor "${a}" is not a boolean.`,
      ],
      [
        [
          {
            ...SENSOR_A,
            tiers: [
              // @ts-expect-error The types refuse a keepRunning on a tier whose use is 'record', which an untyped caller can still give.
              { ...ENCODINGS[0], keepRunning: false, use: 'record' },
              ...ENCODINGS.slice(1),
            ],
          },
        ],
        `The tier 1 of the video sensor "${a}" takes no keepRunning, since its use is 'record' and no viewer takes it: a prebuffer keeps a recorded tier `
        + 'running.',
      ],
      [
        [
          {
            ...SENSOR_A,
            tiers: [
              // @ts-expect-error The types refuse a recordOnDemand on a tier whose use is 'view', which an untyped caller can still give.
              { ...ENCODINGS[0], recordOnDemand: false, use: 'view' },
              ...ENCODINGS.slice(1),
            ],
          },
        ],
        `The tier 1 of the video sensor "${a}" takes no recordOnDemand, since its use is 'view' and the camera does not record it.`,
      ],
      [
        [
          withUses(SENSOR_A, { 1: 'record', 2: 'record', 3: 'record' }),
        ],
        `The video sensor "${a}" offers a viewer no tier, since the use of each of its tiers is 'record', but each sensor offers at least one.`,
      ],
      [
        [
          { ...SENSOR_A, audio: undefined as unknown as CameraVideoSensor['audio'] },
        ],
        `The video sensor "${a}" has no audio, which each sensor states with its bitrate.`,
      ],
      [
        [
          { ...SENSOR_A, audio: {} as CameraVideoSensor['audio'] },
        ],
        `The audio of the video sensor "${a}" has no bitrate, which each sensor's audio states.`,
      ],
      [
        [
          sourced(SENSOR_A, 'every' as unknown as CameraVideoSensor['audio']['source']),
        ],
        `The audio of the video sensor "${a}" takes a source of 'shared' or 'tier', but every is neither.`,
      ],
      [
        [
          { ...SENSOR_A, dimensions: undefined as unknown as CameraVideoSensor['dimensions'] },
        ],
        `The video sensor "${a}" has no dimensions, which each sensor states with its width and height.`,
      ],
      [
        [
          { ...SENSOR_A, dimensions: null as unknown as CameraVideoSensor['dimensions'] },
        ],
        `The video sensor "${a}" has no dimensions, which each sensor states with its width and height.`,
      ],
      [
        [
          tiersWith(tiers => [null as unknown as CameraVideoTier, ...tiers]),
        ],
        `The tiers of the video sensor "${a}" hold an entry at index 0 that is not an object.`,
      ],
      [
        [
          tiersWith(tiers => [
            tiers[0],
            7 as unknown as CameraVideoTier,
            ...tiers.slice(1),
          ]),
        ],
        `The tiers of the video sensor "${a}" hold an entry at index 1 that is not an object.`,
      ],
      [
        [unencodable],
        `The video sensor "${a}" has tiers the stream tier codec cannot encode.`,
      ],
      [
        [
          { ...SENSOR_A, tiers: [] },
          { ...SENSOR_B, uuid: undefined as unknown as string },
        ],
        'The video sensor at index 1 has the sensor UUID "undefined", which is not a UUID.',
      ],
    ]

    for (const [sensors, sentence] of cases) {
      expect(() => new CameraController(withCapabilities(sensors))).toThrow(new TypeError(sentence))
    }

    expect(() => new CameraController(withCapabilities([unencodable]))).toThrow(expect.objectContaining({
      cause: expect.any(RangeError),
    }))
    expect(warn).not.toHaveBeenCalled()
  })

  it('reads nothing of a recorded member a JavaScript plugin gives its tiers, two marked true and one marked 1, and records every tier of a sensor that '
    + 'states no use, settling the use \'both\' on each of them and \'view\' on every other', () => {
    // An untyped caller can still write the member on its tiers, none of them the first sensor's best.
    const marked = (sensor: CameraVideoSensor, marks: Record<number, unknown>): CameraVideoSensor => ({
      ...sensor,
      tiers: sensor.tiers.map(tier => (tier.id in marks)
        ? { ...tier, recorded: marks[tier.id] } as unknown as CameraVideoTier
        : tier),
    })
    const sensors = [
      marked(SENSOR_A, { 2: true, 3: true }),
      marked(viewedAlone(SENSOR_B), { 1: 1 }),
    ]

    const { recorded, tierSets } = validateVideoSensors(sensors, idleStreaming(), false)

    expect(() => new CameraController(withCapabilities(sensors))).not.toThrow()
    expect(recorded).toEqual([
      {
        ...supplied(0, [
          [1, 0],
          [2, 0],
          [3, 0],
        ]),
        sensorUUID: SENSOR_A.uuid,
        served: 1,
        tierIds: [1, 2, 3],
      },
    ])
    expect(tierSets.map(({ tiers }) => Array.from(tiers.values(), ({ recordOnDemand, use }) => [use, recordOnDemand]))).toEqual([
      [
        ['both', true],
        ['both', true],
        ['both', true],
      ],
      [
        ['view', false],
        ['view', false],
        ['view', false],
      ],
    ])
  })

  it('settles each tier of the recorded sensor whose use is \'both\' or \'record\' in the sensor\'s order, every tier where none states one, the served '
    + 'tier the best of them and never the first in that order', () => {
    // The second sensor advertises its tiers smallest first, which means its best tier, tier 3, is the last in its order.
    const settled = (sensors: CameraVideoSensor[], recording?: CameraBufferRecordingOptions): unknown => validateVideoSensors(sensors, idleStreaming(), false,
      recording).recorded

    expect([
      settled([
        SENSOR_A,
        viewedAlone(SMALLEST_FIRST),
      ]),
      settled([
        withUses(SENSOR_A, { 2: 'view' }),
        viewedAlone(SMALLEST_FIRST),
      ]),
      settled([
        viewedAlone(SENSOR_A),
        SMALLEST_FIRST,
      ]),
      settled([
        viewedAlone(SENSOR_A),
        withUses(SMALLEST_FIRST, { 3: 'view' }),
      ]),
    ]).toEqual([
      [
        {
          ...supplied(0, [
            [1, 0],
            [2, 0],
            [3, 0],
          ]),
          sensorUUID: SENSOR_A.uuid,
          served: 1,
          tierIds: [1, 2, 3],
        },
      ],
      [
        {
          ...supplied(0, [
            [1, 0],
            [3, 0],
          ]),
          sensorUUID: SENSOR_A.uuid,
          served: 1,
          tierIds: [1, 3],
        },
      ],
      [
        {
          ...supplied(0, [
            [1, 0],
            [2, 0],
            [3, 0],
          ]),
          sensorUUID: SMALLEST_FIRST.uuid,
          served: 3,
          tierIds: [1, 2, 3],
        },
      ],
      [
        {
          ...supplied(0, [
            [1, 0],
            [2, 0],
          ]),
          sensorUUID: SMALLEST_FIRST.uuid,
          served: 2,
          tierIds: [1, 2],
        },
      ],
    ])
  })

  it('settles the served tier the best buffered tier the camera records, a better tier it records on demand passed over, and the best tier it records '
    + 'where every one is on demand, a shared sound following the served tier', () => {
    // The served tier and the sound tier the boundary settles for a camera of the first sensor, its sound shared, recording the tiers given, those listed
    // as on demand stating recordOnDemand, at the prebuffer given.
    const servedOf = (tierIds: readonly number[], onDemand: readonly number[], prebuffer?: boolean | number): [number, number] => {
      const { recorded, tierSets } = validateVideoSensors([
        sourced(recordingOf(tierIds, onDemand), 'shared'),
      ], idleStreaming(), false, { prebuffer })

      return [recorded[0].served, tierSets[0].soundTierId]
    }

    expect([
      servedOf([1, 2, 3], [1], true),
      servedOf([1, 3], [1], 2000),
      servedOf([1, 2, 3], [1, 2, 3], true),
      servedOf([2, 3], []),
    ]).toEqual([
      [2, 2],
      [3, 3],
      [1, 1],
      [2, 2],
    ])
  })

  it('settles the use \'both\' on the entry of every tier the camera records and offers and \'view\' on every other, every tier of a sensor that '
    + 'states no use by default, and recordOnDemand true on a tier it records on demand alone', () => {
    const uses = (sensors: CameraVideoSensor[], recording?: CameraBufferRecordingOptions): [CameraTierUse, boolean][][] => validateVideoSensors(sensors,
      idleStreaming(), false, recording).tierSets.map(({ tiers }) => Array.from(tiers.values(), ({ recordOnDemand, use }) => [use, recordOnDemand]))

    expect([
      uses([
        SENSOR_A,
        viewedAlone(SENSOR_B),
      ], { prebuffer: true }),
      uses([
        recordingOf([2]),
        viewedAlone(SENSOR_B),
      ], { prebuffer: true }),
      uses([
        viewedAlone(SENSOR_A),
        withUses(SENSOR_B, { 2: 'view' }),
      ]),
      uses([
        recordingOf([1, 2], [2]),
        viewedAlone(SENSOR_B),
      ], { prebuffer: true }),
    ]).toEqual([
      [
        [
          ['both', false],
          ['both', false],
          ['both', false],
        ],
        [
          ['view', false],
          ['view', false],
          ['view', false],
        ],
      ],
      [
        [
          ['view', false],
          ['both', false],
          ['view', false],
        ],
        [
          ['view', false],
          ['view', false],
          ['view', false],
        ],
      ],
      [
        [
          ['view', false],
          ['view', false],
          ['view', false],
        ],
        [
          ['both', true],
          ['view', false],
          ['both', true],
        ],
      ],
      [
        [
          ['both', false],
          ['both', true],
          ['view', false],
        ],
        [
          ['view', false],
          ['view', false],
          ['view', false],
        ],
      ],
    ])
  })

  it('serves the best buffered tier over every tier the camera records, offered or not, recording them in the sensor\'s order: the form\'s example from '
    + 'its 4K tier, no viewer offered it, its sound under \'tier\' from tier 1, from tier 2 where its 4K tier is on demand, and a camera recording that '
    + 'tier alone from it, a shared sound beside it', () => {
    const example = validateVideoSensors([
      formExample(),
    ], idleStreaming(), false, { prebuffer: true })
    const onDemand = validateVideoSensors([
      formExample(true),
    ], idleStreaming(), false, { prebuffer: true })
    const alone = validateVideoSensors([
      sourced(RECORDED_ALONE_ONLY, 'shared'),
    ], idleStreaming(), false)

    expect([example.recorded, example.tierSets[0].soundTierId]).toEqual([
      [
        {
          ...supplied(5000, [
            [2, 5000],
            [3, 0],
            [4, 5000],
          ]),
          sensorUUID: SENSOR_A.uuid,
          served: 4,
          tierIds: [2, 3, 4],
        },
      ],
      1,
    ])
    expect(onDemand.recorded).toEqual([
      {
        ...supplied(5000, [
          [2, 5000],
          [3, 0],
          [4, 0],
        ]),
        sensorUUID: SENSOR_A.uuid,
        served: 2,
        tierIds: [2, 3, 4],
      },
    ])
    expect([alone.recorded, alone.tierSets[0].soundTierId]).toEqual([
      [
        {
          ...supplied(0, [
            [4, 0],
          ]),
          sensorUUID: SENSOR_A.uuid,
          served: 4,
          tierIds: [4],
        },
      ],
      4,
    ])
  })

  it('reads each tier\'s use alone: the default written out on every tier records as no use does, and a use of \'view\' on one tier changes no other', () => {
    const settledOf = (sensors: CameraVideoSensor[]): ReturnType<typeof validateVideoSensors> => validateVideoSensors(sensors, idleStreaming(), false,
      { prebuffer: true })
    const unmarked = settledOf([
      SENSOR_A,
      viewedAlone(SENSOR_B),
    ])

    expect(settledOf([
      withUses(SENSOR_A, { 1: 'both', 2: 'both', 3: 'both' }),
      withUses(SENSOR_B, { 1: 'view', 2: 'view', 3: 'view' }),
    ])).toEqual(unmarked)
    expect(settledOf([
      withUses(SENSOR_A, { 2: 'view' }),
      viewedAlone(SENSOR_B),
    ]).recorded[0].tierIds).toEqual([1, 3])
    expect(Array.from(settledOf([
      withUses(SENSOR_A, { 2: 'view' }),
      viewedAlone(SENSOR_B),
    ]).tierSets[0].tiers.values(), ({ use }) => use)).toEqual(['both', 'view', 'both'])
  })

  it('records every sensor that has a tier whose use is \'both\' or \'record\', one entry each in the sensors\' order, a tier that states no use reading '
    + '\'both\' on every sensor, and views alone a sensor whose every tier reads \'view\', refusing it nothing', () => {
    const settledOf = (sensors: CameraVideoSensor[]): ReturnType<typeof validateVideoSensors> => validateVideoSensors(sensors, idleStreaming(), false,
      { prebuffer: true })
    const both = settledOf([SENSOR_A, SENSOR_B])
    const entry = (sensorUUID: string): unknown => ({
      ...supplied(5000, [
        [1, 5000],
        [2, 5000],
        [3, 5000],
      ]),
      sensorUUID,
      served: 1,
      tierIds: [1, 2, 3],
    })

    expect(both.recorded).toEqual([
      entry(SENSOR_A.uuid),
      entry(SENSOR_B.uuid),
    ])
    expect(both.tierSets.map(({ tiers }) => Array.from(tiers.values(), ({ use }) => use))).toEqual([
      ['both', 'both', 'both'],
      ['both', 'both', 'both'],
    ])
    expect(settledOf([
      viewedAlone(SENSOR_A),
      SENSOR_B,
    ]).recorded).toEqual([
      entry(SENSOR_B.uuid),
    ])
  })

  it('reads two recorded tiers of one quality within each sensor alone: a High tier recorded on each of two sensors records both, and a second High tier '
    + 'on the second sensor is refused naming that sensor', () => {
    const second = {
      ...SENSOR_B,
      tiers: [
        ...SENSOR_B.tiers,
        recordedAlone(),
      ],
    }

    expect(validateVideoSensors([SENSOR_A, SENSOR_B], idleStreaming(), false).recorded.map(({ tierIds }) => tierIds)).toEqual([
      [1, 2, 3],
      [1, 2, 3],
    ])
    expect(() => validateVideoSensors([SENSOR_A, second], idleStreaming(), false)).toThrow(new TypeError(`The video sensor "${SENSOR_B.uuid}" records the `
      + 'tiers 1 and 4, which share the quality CameraVideoQuality.HIGH, but a camera records no two tiers of one quality: give the use \'view\' to a tier '
      + 'it need not record, or drop one.'))
  })

  it('takes a shared sound on each recorded sensor from that sensor\'s own served tier', () => {
    const { recorded, tierSets } = validateVideoSensors([
      sourced(recordingOf([2]), 'shared'),
      sourced({
        ...SENSOR_B,
        tiers: recordingUses([3]),
      }, 'shared'),
    ], idleStreaming(), false)

    expect([
      recorded.map(({ served }) => served),
      tierSets.map(({ soundTierId }) => soundTierId),
      tierSets.map(({ tiers }) => Array.from(tiers.values()).filter(({ sound }) => sound).map(({ id }) => id)),
    ]).toEqual([
      [2, 3],
      [2, 3],
      [
        [2],
        [3],
      ],
    ])
  })

  it('settles no recorded tier for a recording option of false, the use of every tier \'view\', one stated \'both\' among them, a tier whose use is '
    + '\'record\' used for nothing and in no tier set, and refuses true as an option that is not an object', () => {
    const sensor: CameraVideoSensor = {
      ...withUses(SENSOR_A, { 1: 'both' }),
      tiers: [
        ...withUses(SENSOR_A, { 1: 'both' }).tiers,
        recordedAlone(),
      ],
    }
    const { configurations, recorded, tierSets, unused } = validateVideoSensors([sensor, SENSOR_B], idleStreaming(), false, false)

    expect(recorded).toEqual([])
    expect(tierSets.map(({ tiers }) => Array.from(tiers.values(), ({ recordOnDemand, use }) => [use, recordOnDemand]))).toEqual([
      [
        ['view', false],
        ['view', false],
        ['view', false],
      ],
      [
        ['view', false],
        ['view', false],
        ['view', false],
      ],
    ])
    expect(tierSets.map(({ encodings, tiers, videoStreamTiers }) => [
      Array.from(tiers.keys()),
      Array.from(encodings.keys()),
      videoStreamTiers.tiers.map(({ identifier }) => identifier),
    ])).toEqual([
      [
        [1, 2, 3],
        [1, 2, 3],
        [1, 2, 3],
      ],
      [
        [1, 2, 3],
        [1, 2, 3],
        [1, 2, 3],
      ],
    ])
    expect(unused).toEqual([
      {
        sensorUUID: SENSOR_A.uuid,
        tierId: 4,
      },
    ])
    expect(configurations.map(({ videoStreamCapabilities }) => videoStreamCapabilities.length)).toEqual([3, 3])
    // @ts-expect-error The types refuse a recording option of true, which an untyped caller can still give.
    expect(() => validateVideoSensors([SENSOR_A], idleStreaming(), false, true)).toThrow(new TypeError(
      'The recording option of the camera capabilities block is not an object.',
    ))
  })

  it.each(SOUND_CASES)('settles on its tier set the source and the sound tier of a sensor that $name', ({ audioSource, read, recording, sensors, soundTierId }) => {
    const { tierSets } = validateVideoSensors(sensors, idleStreaming(), false, recording)

    expect({ audioSource: tierSets[read].audioSource, soundTierId: tierSets[read].soundTierId }).toEqual({ audioSource, soundTierId })
  })

  it.each(SOUND_CASES)('freezes on each settled entry of a sensor that $name whether its stream must carry the sensor\'s sound', ({
    read,
    recording,
    sensors,
    sounding,
  }) => {
    const { tiers } = validateVideoSensors(sensors, idleStreaming(), false, recording).tierSets[read]
    const entries = Array.from(tiers.values(), entry => ({
      frozen: Object.isFrozen(entry),
      sound: entry.sound,
      tierId: entry.id,
    }))

    expect(entries).toEqual(Array.from(tiers.keys(), tierId => ({
      frozen: true,
      sound: sounding.includes(tierId),
      tierId,
    })))
  })

  it('writes a debug line and no warning for fewer than three video tiers, and throws it under strict', () => {
    const lines = captureDebug('HAP-NodeJS:Camera:Controller')

    expect(minimumOutcome(lines, tiersWith(tiers => tiers.slice(0, 2))))
      .toEqual(minimum('The video sensor "a1b2c3d4-0000-4000-8000-000000000001" offers 2 video stream tiers, but the specification requires at least three.'))
  })

  it('names a single video tier in the singular in its minimum', () => {
    const lines = captureDebug('HAP-NodeJS:Camera:Controller')

    expect(minimumOutcome(lines, tiersWith(tiers => tiers.slice(0, 1))))
      .toEqual(minimum('The video sensor "a1b2c3d4-0000-4000-8000-000000000001" offers 1 video stream tier, but the specification requires at least three.'))
  })

  it('counts the tiers a viewer is offered toward the minimum of three, a tier whose use is \'record\' beside three of them writing no minimum and beside '
    + 'two the minimum of two', () => {
    const lines = captureDebug('HAP-NodeJS:Camera:Controller')
    const beside = (offered: CameraVideoTier[]): CameraVideoSensor => ({
      ...SENSOR_A,
      tiers: [
        ...offered,
        recordedAlone(),
      ],
    })

    expect(minimumOutcome(lines, beside(recordingUses([2, 3])))).toEqual({ debug: [], strict: undefined, warnings: [] })
    expect(minimumOutcome(lines, beside(recordingUses([2, 3]).slice(1))))
      .toEqual(minimum('The video sensor "a1b2c3d4-0000-4000-8000-000000000001" offers 2 video stream tiers, but the specification requires at least three.'))
  })

  it('publishes a minimum as a below-minimum debug event carrying no accessory UUID, since the camera holds no accessory while it is built', () => {
    const events = captureDebugEvents('HAP-NodeJS:Camera:Controller')
    const sensor = tiersWith(tiers => tiers.slice(0, 2))

    expect(() => new CameraController(withCapabilities([sensor]))).not.toThrow()
    expect(events).toStrictEqual([
      {
        kind: 'below-minimum',
        sentence: 'The video sensor "a1b2c3d4-0000-4000-8000-000000000001" offers 2 video stream tiers, but the specification requires at least three.',
      },
    ])
  })

  it('publishes a tier-unused debug event for each tier whose use is \'record\' on a camera that records nothing, before strict throws its first minimum',
    () => {
      const events = captureDebugEvents('HAP-NodeJS:Camera:Controller')
      const construct = (strict: boolean) => (): CameraController => new CameraController(capabilitiesCameraOptions({
        recording: false,
        streaming: idleStreaming(),
        strict,
        videoSensors: [
          {
            ...SENSOR_A,
            tiers: [
              ...recordingUses([2]).slice(1),
              recordedAlone(),
            ],
          },
        ],
      }))
      const unused = {
        kind: 'tier-unused',
        sensorUUID: SENSOR_A.uuid,
        sentence: `The tier 4 of the video sensor "${SENSOR_A.uuid}" is used for nothing: its use is 'record' and the camera records nothing.`,
        tierId: 4,
      }
      const offers = `The video sensor "${SENSOR_A.uuid}" offers 2 video stream tiers, but the specification requires at least three.`

      expect(construct(false)).not.toThrow()
      expect(construct(true)).toThrow(new TypeError(offers))
      expect(events).toStrictEqual([
        unused,
        {
          kind: 'below-minimum',
          sentence: offers,
        },
        unused,
      ])
    })

  it('writes a debug line and no warning for an opus audio tier at a packet time of 40 ms as one not at 48 kHz with a 20 ms packet time and one channel, '
    + 'and throws it under strict', () => {
    const lines = captureDebug('HAP-NodeJS:Camera:Controller')

    expect(minimumOutcome(lines, {
      ...SENSOR_A,
      audio: { bitrate: 24, packetTime: 40 },
    })).toEqual(minimum(`The audio stream tier 1 of the video sensor "${SENSOR_A.uuid}" is not at 48 kHz with a 20 ms packet time and one channel.`))
  })

  it('writes a debug line and no warning for a highest tier without both a 4K and a 2K tier, and throws it under strict', () => {
    const lines = captureDebug('HAP-NodeJS:Camera:Controller')

    expect(minimumOutcome(lines, tiersWith(tiers => [
      {
        bitrate: 4500,
        frameRate: 30,
        height: 2160,
        id: 4,
        quality: CameraVideoQuality.HIGHEST,
        width: 3840,
      },
      ...tiers,
    ]))).toEqual(minimum('The video sensor "a1b2c3d4-0000-4000-8000-000000000001" offers a Highest video stream tier without both a 4K and a 2K tier.'))
  })

  it('writes a debug line and no warning for a video tier above its resolution\'s maximum bitrate, and throws it under strict', () => {
    const lines = captureDebug('HAP-NodeJS:Camera:Controller')

    expect(minimumOutcome(lines, tiersWith(tiers => tiers.map(tier => tier.id === 1
      ? { ...tier, bitrate: 1900 }
      : tier))))
      .toEqual(minimum(`The video stream tier 1 of the video sensor "${SENSOR_A.uuid}" targets 1900 kbps, above the specification's maximum of 1800 kbps.`))
  })

  it('writes a debug line and no warning for a tier no viewer is offered above its resolution\'s maximum bitrate, saying so, and throws it under strict',
    () => {
      const lines = captureDebug('HAP-NodeJS:Camera:Controller')

      expect(minimumOutcome(lines, {
        ...SENSOR_A,
        tiers: [
          ...recordingUses([2, 3]),
          {
            ...recordedAlone(),
            bitrate: 5200,
          },
        ],
      })).toEqual(minimum(`The video tier 4 of the video sensor "${SENSOR_A.uuid}", which no viewer is offered, targets 5200 kbps, above the `
        + 'specification\'s maximum of 5000 kbps.'))
    })

  it('types a tier by its use, refusing a keepRunning on a tier whose use is \'record\', a recordOnDemand on one whose use is \'view\' and a widened use '
    + 'beside either, and taking a widened use alone and both on a tier that states no use or the use \'both\'', () => {
    const [tier] = ENCODINGS
    const use = 'view' as CameraTierUse
    // @ts-expect-error The types refuse a keepRunning on a tier whose use is 'record', at any value.
    const keptRecording: CameraVideoTier = { ...tier, keepRunning: false, use: 'record' }
    // @ts-expect-error The types refuse a recordOnDemand on a tier whose use is 'view', at any value.
    const viewedOnDemand: CameraVideoTier = { ...tier, recordOnDemand: false, use: 'view' }
    // @ts-expect-error The types refuse a widened use beside a keepRunning.
    const widenedKept: CameraVideoTier = { ...tier, keepRunning: true, use }
    // @ts-expect-error The types refuse a widened use beside a recordOnDemand.
    const widenedOnDemand: CameraVideoTier = { ...tier, recordOnDemand: true, use }
    const widened: CameraVideoTier = { ...tier, use }
    const unmarked: CameraVideoTier = { ...tier, keepRunning: true, recordOnDemand: true }
    const both: CameraVideoTier = {
      ...tier,
      keepRunning: true,
      recordOnDemand: true,
      use: 'both',
    }

    expect([
      keptRecording,
      viewedOnDemand,
      widenedKept,
      widenedOnDemand,
      widened,
      unmarked,
      both,
    ].map(({ id }) => id)).toEqual([1, 1, 1, 1, 1, 1, 1])
  })

  it('refuses a maxSessions that is not a positive integer whatever the switch', () => {
    for (const maxSessions of [0, 2.5, Number.NaN]) {
      const construct = (strict?: boolean): CameraController => new CameraController(withCapabilities([SENSOR_A], {
        ...idleStreaming(),
        maxSessions,
      }, strict))

      expect(() => construct()).toThrow(new TypeError(`The multi-tier streaming takes a maxSessions that is a positive integer, but ${maxSessions} is not one.`))
      expect(() => construct(true)).toThrow(TypeError)
    }
  })

  it('writes a debug line and no warning for a maxSessions below five, and throws it under strict, and does neither at five or by default', () => {
    const lines = captureDebug('HAP-NodeJS:Camera:Controller')
    const neither = { debug: [], strict: undefined, warnings: [] }

    expect(minimumOutcome(lines, SENSOR_A, {
      ...idleStreaming(),
      maxSessions: 5,
    })).toEqual(neither)
    expect(minimumOutcome(lines, SENSOR_A)).toEqual(neither)
    expect(minimumOutcome(lines, SENSOR_A, {
      ...idleStreaming(),
      maxSessions: 4,
    }))
      .toEqual(minimum('The multi-tier streaming holds at most 4 sessions per video sensor, but the specification requires at least five.'))
  })

  it('names a maxSessions of one in the singular in its minimum', () => {
    const lines = captureDebug('HAP-NodeJS:Camera:Controller')

    expect(minimumOutcome(lines, SENSOR_A, {
      ...idleStreaming(),
      maxSessions: 1,
    }))
      .toEqual(minimum('The multi-tier streaming holds at most 1 session per video sensor, but the specification requires at least five.'))
  })

  it('reads the minimums once every refusal has passed, which is why a camera below one with a bad prebuffer throws the prebuffer\'s refusal, under strict too, '
    + 'and writes no minimum', () => {
    const lines = captureDebug('HAP-NodeJS:Camera:Controller')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const construct = (strict: boolean, prebuffer: number | null = -1) => (): CameraController => new CameraController(capabilitiesCameraOptions({
      // An untyped caller alone can state a prebuffer of null.
      recording: { prebuffer: prebuffer as number },
      streaming: idleStreaming(),
      strict,
      videoSensors: [
        tiersWith(tiers => tiers.slice(0, 2)),
      ],
    }))
    const refusal = new TypeError('The prebuffer of the camera capabilities block\'s recording option, -1, is neither a boolean nor a whole number of '
      + 'milliseconds from 0 to 30000.')
    const nullRefusal = new TypeError('The prebuffer of the camera capabilities block\'s recording option, null, is neither a boolean nor a whole number of '
      + 'milliseconds from 0 to 30000.')

    expect(construct(false)).toThrow(refusal)
    expect(construct(true)).toThrow(refusal)
    expect(construct(false, null)).toThrow(nullRefusal)
    expect(construct(true, null)).toThrow(nullRefusal)
    expect(lines).toEqual([])
    expect(warn).not.toHaveBeenCalled()
  })

  it('throws the registry\'s sentence before validating the streaming options', () => {
    const construct = (): CameraController => new CameraController(withCapabilities([
      { ...SENSOR_A, tiers: [] },
      videoSensor('front door'),
    ]))

    expect(construct).toThrow(TypeError)
    expect(construct).toThrow('The video sensor at index 1 has the sensor UUID "front door", which is not a UUID.')
  })

  it('validates the streaming options from the doorbell constructor', () => {
    const construct = (): DoorbellController => new DoorbellController(withCapabilities([]))

    expect(construct).toThrow(TypeError)
    expect(construct).toThrow('The camera capabilities block lists no video sensors, but it needs at least one.')
  })
})
