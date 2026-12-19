import type { Mock } from 'vitest'

import type { WithUUID } from '../../types.js'
import type { CameraControllerOptions, CameraControllerServiceMap, CameraLiveView } from '../controller/index.js'
import type { AccessoryInformation, CameraWebRTCStreamManagement } from '../definitions/index.js'
import type { HAPConnection } from '../util/eventedhttp.js'
import type { SupportedAudioStreamTiersPayload, SupportedVideoStreamTiersPayload } from './capabilities/streamTiers.js'
import type {
  SFrameKeyData,
  SFrameKID,
  WebRTCICECandidate,
  WebRTCReofferResponse,
  WebRTCSessionStatusResponse,
  WebRTCSolicitOfferResponse,
} from './capabilities/webrtc.js'
import type { CameraReporter } from './diagnostics/CameraReporter.js'
import type { StreamGate, StreamingEnabledChange } from './OperatingModePolicy.js'
import type { CameraVideoSensor } from './StreamingOptions.js'
import type {
  WebRTCOffer,
  WebRTCReofferAnswer,
  WebRTCStreamEngine,
  WebRTCStreamingOptions,
  WebRTCStreamManagementOptions,
} from './WebRTCStreamManagement.js'

import { Buffer } from 'node:buffer'
import { getEventListeners } from 'node:events'

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import * as hap from '../../index.js'
import {
  buildEmitterConnection,
  capabilitiesCameraOptions,
  createCameraControllerOptions,
  handPublishedContext,
  idleStreaming,
  NUMBERED_ACCESSORY_UUID,
  NUMBERED_USERNAME,
  numberedAccessory,
  numbersOf,
  restoredAccessory,
  savedMapOf,
  tierSetOf,
  videoSensor,
} from '../../test-utils/cameraFixtures.js'
import { captureDebug, captureDebugEvents } from '../../test-utils/engineDebug.js'
import { detachedReporter, problemsOf } from '../../test-utils/reporterFixtures.js'
import { deferred, fakeTimeoutSignals, settle } from '../../test-utils/settle.js'
import { Accessory, Categories, MDNSAdvertiser } from '../Accessory.js'
import { Characteristic, CharacteristicEventTypes } from '../Characteristic.js'
import { CameraController, CameraControllerEvents, DoorbellController } from '../controller/index.js'
import { HAPStatus } from '../HAPServer.js'
import { IdentifierCache } from '../model/IdentifierCache.js'
import { Service } from '../Service.js'
import { CommandQueue } from '../util/commandQueue.js'
import { HAPConnectionEvent } from '../util/eventedhttp.js'
import * as tlv from '../util/tlv.js'
import * as uuid from '../util/uuid.js'
import { CameraSensorIntent } from './capabilities/cameraSensors.js'
import {
  CameraVideoQuality,
  decodeSupportedAudioStreamTiers,
  decodeSupportedVideoStreamTiers,
  TieredAudioBitDepth,
  TieredAudioCodecType,
  TieredAudioSampleRate,
  TieredVideoCodecType,
} from './capabilities/streamTiers.js'
import {
  decodeWebRTCReofferResponse,
  decodeWebRTCSessionStatusResponse,
  decodeWebRTCSolicitOfferResponse,
  encodeWebRTCProvideAnswerRequest,
  encodeWebRTCReofferRequest,
  encodeWebRTCSolicitOfferRequest,
  encodeWebRTCStreamingControlRequest,
  encodeWebRTCUpdateSessionRequest,
  WebRTCSolicitOfferStatus,
  WebRTCStreamingCommand,
  WebRTCStreamingStatus,
} from './capabilities/webrtc.js'
import * as webrtc from './capabilities/webrtc.js'
import { ConnectionSessions } from './session/ConnectionSessions.js'
import { StreamingEnabledSwitch } from './session/StreamingEnabledSwitch.js'
import { TierTable } from './TierTable.js'
import { WebRTCEngine } from './webrtc/WebRTCEngine.js'
import { loadWerift } from './webrtc/werift.js'
import { WebRTCStreamManagement } from './WebRTCStreamManagement.js'

// An uppercase sensor UUID, which lets the rows see the service's subtype and the offer request take its lowercase form.
const SENSOR_UUID = '7D3E0F9A-1B2C-4D5E-8F60-718293A4B5C6'
const UNKNOWN_SESSION = 'e7f1c3a2-5b4d-4e6f-9a8b-0c1d2e3f4a5b'
const SDP_ANSWER = 'v=0 answer'
const SDP_REOFFER = 'v=0 reoffer'

// The username a controller's connection names as it completes Pair Verify, made up.
const CONTROLLER_USERNAME = '5e1f2a3b-4c5d-4e6f-8a7b-9c0d1e2f3a4b'

// The reporter of no camera a harness's management reports through and hands the engine, unless a row hands its own.
const REPORTER = detachedReporter()

const VIDEO_TIERS: SupportedVideoStreamTiersPayload = {
  codec: TieredVideoCodecType.H265,
  payloadType: 99,
  tiers: [
    {
      identifier: 1,
      quality: CameraVideoQuality.HIGHEST,
      targetAverageBitrate: 2000,
      width: 1920,
      height: 1080,
      frameRate: 30,
    },
  ],
}

const AUDIO_TIERS: SupportedAudioStreamTiersPayload = {
  codec: TieredAudioCodecType.OPUS,
  payloadType: 111,
  tiers: [
    {
      identifier: 1,
      targetAverageBitrate: 32000,
      sampleRate: TieredAudioSampleRate.KHZ_48,
      bitDepth: TieredAudioBitDepth.BITS_16,
      packetTime: 20,
      numberOfChannels: 1,
    },
  ],
}

const CANDIDATE: WebRTCICECandidate = {
  candidate: 'candidate:1 1 udp 2130706431 192.168.1.10 50000 typ host',
  sdpMid: '0',
  sdpMLineIndex: 0,
}

const OFFER: WebRTCOffer = {
  sdpOffer: 'v=0 offer',
  additionalCandidates: [CANDIDATE],
}

const CONTROL_POINTS: WithUUID<{ new (): Characteristic }>[] = [
  Characteristic.WebRTCSolicitOffer,
  Characteristic.WebRTCProvideAnswer,
  Characteristic.WebRTCStreamingControl,
  Characteristic.WebRTCReoffer,
  Characteristic.WebRTCUpdateSession,
]

type ScriptedEngine = { [Method in keyof WebRTCStreamEngine]: Mock<WebRTCStreamEngine[Method]> }

interface Harness {
  engine: ScriptedEngine
  gate: { reads: StreamGate }
  management: WebRTCStreamManagement
  service: CameraWebRTCStreamManagement
}

// A scripted engine: every call is recorded and answers at once by default, and a row queues its own answers, such as a deferred promise for a slow call.
function scriptedEngine(): ScriptedEngine {
  return {
    createOffer: vi.fn<WebRTCStreamEngine['createOffer']>(async () => ({ ...OFFER })),
    acceptAnswer: vi.fn<WebRTCStreamEngine['acceptAnswer']>(async () => undefined),
    reoffer: vi.fn<WebRTCStreamEngine['reoffer']>(async () => ({ sdpAnswer: SDP_ANSWER })),
    updateReceiveKeys: vi.fn<WebRTCStreamEngine['updateReceiveKeys']>(async () => undefined),
    endSession: vi.fn<WebRTCStreamEngine['endSession']>(async () => undefined),
  }
}

// A management over a scripted engine and a stream gate a row sets, open by default, holding the specification's floor of six sessions unless a row
// hands its own bound, as the camera controller hands the bound it validated, and reporting through the rows' reporter of no camera unless a row hands its
// own.
function harness(options: Partial<WebRTCStreamManagementOptions> = {}, service?: CameraWebRTCStreamManagement): Harness {
  const engine = scriptedEngine()
  const gate: { reads: StreamGate } = { reads: 'open' }
  const management = new WebRTCStreamManagement({
    engine,
    reporter: REPORTER,
    maxSessions: 6,
    videoStreamTiers: VIDEO_TIERS,
    audioStreamTiers: AUDIO_TIERS,
    sensorUUID: SENSOR_UUID,
    ...options,
  }, () => gate.reads, service)

  return {
    engine,
    gate,
    management,
    service: management.getService(),
  }
}

function constructionError(options: Partial<WebRTCStreamManagementOptions>): unknown {
  try {
    harness(options)
  } catch (error) {
    return error
  }

  return undefined
}

async function write(service: CameraWebRTCStreamManagement, type: WithUUID<{ new (): Characteristic }>, value: string, connection?: HAPConnection): Promise<string> {
  return await service.getCharacteristic(type).handleSetRequest(value, connection) as string
}

async function solicit(service: CameraWebRTCStreamManagement, connection: HAPConnection, sframeEnabled = false): Promise<WebRTCSolicitOfferResponse> {
  return decodeWebRTCSolicitOfferResponse(await write(service, Characteristic.WebRTCSolicitOffer, encodeWebRTCSolicitOfferRequest({
    options: { sframeEnabled },
  }), connection))
}

async function answer(service: CameraWebRTCStreamManagement, connection: HAPConnection, sessionIdentifier: string): Promise<WebRTCSessionStatusResponse> {
  return decodeWebRTCSessionStatusResponse(await write(service, Characteristic.WebRTCProvideAnswer, encodeWebRTCProvideAnswerRequest({
    sessionIdentifier,
    sdpAnswer: SDP_ANSWER,
    additionalCandidates: [CANDIDATE],
  }), connection))
}

async function end(service: CameraWebRTCStreamManagement, connection: HAPConnection, sessionIdentifier: string): Promise<WebRTCSessionStatusResponse> {
  return decodeWebRTCSessionStatusResponse(await write(service, Characteristic.WebRTCStreamingControl, encodeWebRTCStreamingControlRequest({
    sessionIdentifier,
    command: WebRTCStreamingCommand.END,
  }), connection))
}

async function reoffer(service: CameraWebRTCStreamManagement, connection: HAPConnection, sessionIdentifier: string): Promise<WebRTCReofferResponse> {
  return decodeWebRTCReofferResponse(await write(service, Characteristic.WebRTCReoffer, encodeWebRTCReofferRequest({
    sessionIdentifier,
    sdpOffer: SDP_REOFFER,
    options: { sframeEnabled: true },
  }), connection))
}

async function updateSession(
  service: CameraWebRTCStreamManagement,
  connection: HAPConnection,
  sessionIdentifier: string,
  receiveKeysToAdd: SFrameKeyData[] = [
    {
      key: Buffer.alloc(16, 0x11),
      kid: 1n,
    },
  ],
  receiveKIDsToRemove: SFrameKID[] = [
    { kid: 2n },
  ],
): Promise<WebRTCSessionStatusResponse> {
  return decodeWebRTCSessionStatusResponse(await write(service, Characteristic.WebRTCUpdateSession, encodeWebRTCUpdateSessionRequest({
    sessionIdentifier,
    receiveKeysToAdd,
    receiveKIDsToRemove,
  }), connection))
}

// The identifier of a session a solicit opened; a solicit that opened none fails the row here.
function sessionOf(response: WebRTCSolicitOfferResponse): string {
  if (response.status !== WebRTCSolicitOfferStatus.SUCCESS) {
    throw new Error(`The solicit answered status ${response.status}.`)
  }

  return response.sessionIdentifier
}

// Solicits a session and answers its offer, which means the session is connected.
async function connect(service: CameraWebRTCStreamManagement, connection: HAPConnection): Promise<string> {
  const sessionIdentifier = sessionOf(await solicit(service, connection))
  expect(await answer(service, connection, sessionIdentifier)).toEqual({ sessionIdentifier, status: WebRTCStreamingStatus.SUCCESS })

  return sessionIdentifier
}

function activeSessions(service: CameraWebRTCStreamManagement): unknown {
  return service.getCharacteristic(Characteristic.WebRTCNumberOfActiveSessions).value
}

/* Whether any of the targets is reachable from a management through its own objects, as the engine's suite walks the engine's: the management, its
 * session table, its queue and its switch, the session the table holds under an identifier, and the plain values they hold. The service, a connection,
 * a signal and the engine's recorded calls are the library's, the HAP server's and the row's own, and a function is never walked.
 */
function managementReaches(management: WebRTCStreamManagement, sessionIdentifier: string, targets: readonly unknown[]): boolean {
  const seen = new Set<unknown>()
  const pending: unknown[] = [management]
  const owned = (value: object): boolean => [
    Array.prototype,
    CommandQueue.prototype,
    ConnectionSessions.prototype,
    Map.prototype,
    Object.prototype,
    Set.prototype,
    StreamingEnabledSwitch.prototype,
    WebRTCStreamManagement.prototype,
  ].includes(Object.getPrototypeOf(value) as object) || ((value as { sessionIdentifier?: unknown }).sessionIdentifier === sessionIdentifier)

  while (pending.length > 0) {
    const value = pending.pop()

    if (targets.includes(value)) {
      return true
    }

    if ((typeof value !== 'object') || (value === null) || seen.has(value) || !owned(value)) {
      continue
    }

    seen.add(value)
    pending.push(...(value instanceof Map
      ? value.values()
      : Object.values(value)))
  }

  return false
}

// Each new value Number of Active Sessions reports, in order.
function countChanges(service: CameraWebRTCStreamManagement): unknown[] {
  const values: unknown[] = []
  service.getCharacteristic(Characteristic.WebRTCNumberOfActiveSessions).on(CharacteristicEventTypes.CHANGE, ({ newValue }) => {
    values.push(newValue)
  })

  return values
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('webRTCStreamManagement', () => {
  describe('construction', () => {
    it('builds a service keyed by the sensor UUID with its static characteristics and transient control points', () => {
      const { management, service } = harness()

      expect(service).toBeInstanceOf(Service.CameraWebRTCStreamManagement)
      expect(service.subtype).toBe(SENSOR_UUID.toLowerCase())
      expect(service.getCharacteristic(Characteristic.SensorUUID).value).toBe(uuid.write(SENSOR_UUID).toString('base64'))
      expect(decodeSupportedVideoStreamTiers(service.getCharacteristic(Characteristic.WebRTCSupportedVideoStreamTiers).value as string)).toEqual(VIDEO_TIERS)
      expect(decodeSupportedAudioStreamTiers(service.getCharacteristic(Characteristic.WebRTCSupportedAudioStreamTiers).value as string)).toEqual(AUDIO_TIERS)
      expect(service.getCharacteristic(Characteristic.StreamingEnabled).value).toBe(true)
      expect(activeSessions(service)).toBe(0)
      expect(CONTROL_POINTS.map(type => service.getCharacteristic(type).props.transient)).toEqual([true, true, true, true, true])
      expect(CONTROL_POINTS.filter(type => service.getCharacteristic(type).props.sensitive)).toEqual([
        Characteristic.WebRTCSolicitOffer,
        Characteristic.WebRTCReoffer,
        Characteristic.WebRTCUpdateSession,
      ])
      expect(management.serialize()).toEqual({ streamingEnabled: true })
    })

    it('refuses a sensor UUID that is not a UUID with a type error naming the rule', () => {
      const error = constructionError({ sensorUUID: 'not-a-uuid' })

      expect(error).toBeInstanceOf(TypeError)
      expect((error as TypeError).message).toBe('The WebRTC stream management takes a sensor UUID, but "not-a-uuid" is not one.')
    })

    it.each([
      { count: 0, tiers: [] },
      {
        count: 2,
        tiers: [AUDIO_TIERS.tiers[0], AUDIO_TIERS.tiers[0]],
      },
    ])('refuses $count audio stream tiers with a type error naming the rule', ({ count, tiers }) => {
      const error = constructionError({
        audioStreamTiers: { ...AUDIO_TIERS, tiers },
      })

      expect(error).toBeInstanceOf(TypeError)
      expect((error as TypeError).message).toBe(`The WebRTC stream management takes exactly one audio stream tier, but ${count} were supplied.`)
    })

    it('refuses stream tiers their characteristic cannot encode with a type error carrying the encoder\'s error', () => {
      const error = constructionError({
        videoStreamTiers: { ...VIDEO_TIERS, payloadType: 256 },
      })

      expect(error).toBeInstanceOf(TypeError)
      expect((error as TypeError).message).toBe('The WebRTC stream management has stream tiers that WebRTC Supported Video or Audio Stream Tiers cannot encode.')
      expect((error as TypeError).cause).toBeInstanceOf(RangeError)
    })

    it('adopts a saved service and serves its writes', async () => {
      const saved = new Service.CameraWebRTCStreamManagement('', 'saved')
      saved.updateCharacteristic(Characteristic.StreamingEnabled, true)
      const { engine, service } = harness({}, saved)
      const connection = buildEmitterConnection()

      expect(service).toBe(saved)
      expect(service.subtype).toBe('saved')
      expect(sessionOf(await solicit(service, connection))).toBe(engine.createOffer.mock.calls[0][0].sessionIdentifier)
      expect(engine.createOffer.mock.calls[0][0].sensorUUID).toBe(SENSOR_UUID.toLowerCase())
    })

    it('keeps the cached streaming enabled false of an adopted service', async () => {
      const saved = new Service.CameraWebRTCStreamManagement('', 'saved')
      saved.updateCharacteristic(Characteristic.StreamingEnabled, false)
      const { engine, management, service } = harness({}, saved)

      expect(service.getCharacteristic(Characteristic.StreamingEnabled).value).toBe(false)
      expect(management.serialize()).toEqual({ streamingEnabled: false })
      expect(await solicit(service, buildEmitterConnection())).toEqual({ status: WebRTCSolicitOfferStatus.PRIVACY_MODE_ACTIVE })
      expect(engine.createOffer).not.toHaveBeenCalled()
    })
  })

  describe('solicit offer', () => {
    it('answers a solicit without sframe with a fresh lowercase identifier and the delegate\'s offer', async () => {
      const { engine, service } = harness()
      const connection = buildEmitterConnection()
      const response = await solicit(service, connection)
      const sessionIdentifier = sessionOf(response)

      expect(uuid.isValid(sessionIdentifier)).toBe(true)
      expect(sessionIdentifier).toBe(sessionIdentifier.toLowerCase())
      expect(response).toEqual({
        status: WebRTCSolicitOfferStatus.SUCCESS,
        sessionIdentifier,
        sdpOffer: OFFER.sdpOffer,
        additionalCandidates: OFFER.additionalCandidates,
      })
      expect(engine.createOffer).toHaveBeenCalledExactlyOnceWith({
        options: { sframeEnabled: false },
        sessionIdentifier,
        sensorUUID: SENSOR_UUID.toLowerCase(),
        connection,
        signal: expect.any(AbortSignal),
        reporter: REPORTER,
        tierChanged: expect.any(Function),
      })
      expect(activeSessions(service)).toBe(0)
    })

    it('answers a solicit of the empty value as a solicit without sframe, opening one session', async () => {
      const { engine, service } = harness()
      const connection = buildEmitterConnection()
      const response = decodeWebRTCSolicitOfferResponse(await write(service, Characteristic.WebRTCSolicitOffer, '', connection))
      const sessionIdentifier = sessionOf(response)

      expect(response).toEqual({
        status: WebRTCSolicitOfferStatus.SUCCESS,
        sessionIdentifier,
        sdpOffer: OFFER.sdpOffer,
        additionalCandidates: OFFER.additionalCandidates,
      })
      expect(engine.createOffer).toHaveBeenCalledExactlyOnceWith({
        options: { sframeEnabled: false },
        sessionIdentifier,
        sensorUUID: SENSOR_UUID.toLowerCase(),
        connection,
        signal: expect.any(AbortSignal),
        reporter: REPORTER,
        tierChanged: expect.any(Function),
      })
      expect(await answer(service, connection, sessionIdentifier)).toEqual({ sessionIdentifier, status: WebRTCStreamingStatus.SUCCESS })
      expect(activeSessions(service)).toBe(1)
    })

    it('answers a solicit with sframe with the delegate\'s sframe configuration', async () => {
      const { engine, service } = harness()
      const sframeConfiguration = {
        key: Buffer.alloc(16, 0x07),
        kid: 2n ** 53n + 1n,
      }
      engine.createOffer.mockResolvedValueOnce({ ...OFFER, sframeConfiguration })
      const response = await solicit(service, buildEmitterConnection(), true)

      expect(response).toEqual({
        status: WebRTCSolicitOfferStatus.SUCCESS,
        sessionIdentifier: sessionOf(response),
        sdpOffer: OFFER.sdpOffer,
        additionalCandidates: OFFER.additionalCandidates,
        sframeConfiguration: {
          key: Buffer.alloc(16, 0x07),
          kid: 2n ** 53n + 1n,
        },
      })
      expect(engine.createOffer.mock.calls[0][0].options).toEqual({ sframeEnabled: true })
    })

    it('answers privacy mode active when the gate reads switched off, before capacity, with every slot full', async () => {
      const { engine, gate, service } = harness()
      const connection = buildEmitterConnection()
      for (let index = 0; index < 6; index++) {
        sessionOf(await solicit(service, connection))
      }
      gate.reads = 'switched off'

      expect(await solicit(service, connection)).toEqual({ status: WebRTCSolicitOfferStatus.PRIVACY_MODE_ACTIVE })
      expect(engine.createOffer).toHaveBeenCalledTimes(6)
    })

    it('fails a solicit offer with the communication failure when the gate reads out of service, before capacity, with every slot full, calling no engine',
      async () => {
        const { engine, gate, service } = harness()
        const connection = buildEmitterConnection()
        for (let index = 0; index < 6; index++) {
          sessionOf(await solicit(service, connection))
        }
        gate.reads = 'out of service'

        await expect(solicit(service, connection)).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
        expect(engine.createOffer).toHaveBeenCalledTimes(6)
      })

    it('publishes one debug event of a solicit offer failed while the camera is out of service and no answer\'s, and neither for one the gate refuses '
      + 'switched off', async () => {
      const { gate, service } = harness()
      const connection = buildEmitterConnection()
      const events = captureDebugEvents('HAP-NodeJS:Camera:WebRTC')

      gate.reads = 'out of service'
      await expect(solicit(service, connection)).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)

      const failed = events.splice(0)

      gate.reads = 'switched off'
      await solicit(service, connection)

      expect(failed).toEqual([
        {
          kind: 'offer-out-of-service',
          sentence: 'Solicit Offer fails with the communication failure while the camera is out of service.',
        },
      ])
      expect(events.map(({ kind }) => kind)).toEqual(['write-answered'])
    })

    it('ends every live session when streaming enabled turns false and answers privacy mode active after', async () => {
      const { engine, service } = harness()
      const connection = buildEmitterConnection()
      const connected = await connect(service, connection)
      const offered = sessionOf(await solicit(service, connection))

      await service.getCharacteristic(Characteristic.StreamingEnabled).handleSetRequest(false, connection)
      await settle()

      expect(engine.endSession.mock.calls).toEqual([
        [connected, REPORTER],
        [offered, REPORTER],
      ])
      expect(activeSessions(service)).toBe(0)
      expect(await solicit(service, connection)).toEqual({ status: WebRTCSolicitOfferStatus.PRIVACY_MODE_ACTIVE })
      expect(engine.createOffer).toHaveBeenCalledTimes(2)
    })

    it('answers error when every slot is taken, without calling the delegate', async () => {
      const { engine, service } = harness()
      const connection = buildEmitterConnection()
      for (let index = 0; index < 6; index++) {
        sessionOf(await solicit(service, connection))
      }

      expect(await solicit(service, connection)).toEqual({ status: WebRTCSolicitOfferStatus.ERROR })
      expect(engine.createOffer).toHaveBeenCalledTimes(6)
    })

    it('starts a second solicit\'s offer only once the first has settled', async () => {
      const { engine, service } = harness()
      const connection = buildEmitterConnection()
      const slow = deferred<WebRTCOffer>()
      engine.createOffer.mockReturnValueOnce(slow.promise)

      const first = solicit(service, connection)
      const second = solicit(service, connection)
      await settle()

      expect(engine.createOffer).toHaveBeenCalledTimes(1)

      slow.resolve({ ...OFFER })
      sessionOf(await first)
      sessionOf(await second)

      expect(engine.createOffer).toHaveBeenCalledTimes(2)
    })

    it('holds two solicits racing a slow delegate to the capacity', async () => {
      const { engine, service } = harness()
      const connection = buildEmitterConnection()
      for (let index = 0; index < 5; index++) {
        sessionOf(await solicit(service, connection))
      }
      const slow = deferred<WebRTCOffer>()
      engine.createOffer.mockReturnValueOnce(slow.promise)

      const first = solicit(service, connection)
      const second = solicit(service, connection)
      await settle()
      slow.resolve({ ...OFFER })

      sessionOf(await first)
      expect(await second).toEqual({ status: WebRTCSolicitOfferStatus.ERROR })
      expect(engine.createOffer).toHaveBeenCalledTimes(6)
    })

    it('keeps a stray session identifier from the delegate out of the responses', async () => {
      const { engine, service } = harness()
      const connection = buildEmitterConnection()
      const strayOffer = { ...OFFER, sessionIdentifier: UNKNOWN_SESSION }
      const strayAnswer = { sdpAnswer: SDP_ANSWER, sessionIdentifier: UNKNOWN_SESSION, status: WebRTCStreamingStatus.BUSY }
      engine.createOffer.mockResolvedValueOnce(strayOffer)
      engine.reoffer.mockResolvedValueOnce(strayAnswer)

      const sessionIdentifier = sessionOf(await solicit(service, connection))
      expect(sessionIdentifier).toBe(engine.createOffer.mock.calls[0][0].sessionIdentifier)
      expect(await answer(service, connection, sessionIdentifier)).toEqual({ sessionIdentifier, status: WebRTCStreamingStatus.SUCCESS })

      expect(await reoffer(service, connection, sessionIdentifier)).toEqual({
        sessionIdentifier,
        status: WebRTCStreamingStatus.SUCCESS,
        sdpAnswer: SDP_ANSWER,
      })
    })

    // An unpaired connection is one a server in insecure mode lets through: alive, and never authenticated. The row reads no further than the first check.
    it('passes a solicit from an unpaired connection that is alive through its first check, the engine asked for an offer', async () => {
      const { engine, service } = harness()

      await solicit(service, buildEmitterConnection('IPv6', { paired: false }))

      expect(engine.createOffer).toHaveBeenCalledTimes(1)
    })
  })

  describe('session commands', () => {
    it('counts an accepted answer and notifies the count once', async () => {
      const { engine, service } = harness()
      const connection = buildEmitterConnection()
      const changes = countChanges(service)
      const sessionIdentifier = sessionOf(await solicit(service, connection))

      expect(changes).toEqual([])
      expect(await answer(service, connection, sessionIdentifier)).toEqual({ sessionIdentifier, status: WebRTCStreamingStatus.SUCCESS })
      expect(engine.acceptAnswer).toHaveBeenCalledExactlyOnceWith(sessionIdentifier, {
        sdpAnswer: SDP_ANSWER,
        additionalCandidates: [CANDIDATE],
      })
      expect(changes).toEqual([1])
      expect(activeSessions(service)).toBe(1)
    })

    it('answers an answer on an unknown session and on a connected one without calling the delegate', async () => {
      const { engine, service } = harness()
      const connection = buildEmitterConnection()

      expect(await answer(service, connection, UNKNOWN_SESSION)).toEqual({
        sessionIdentifier: UNKNOWN_SESSION,
        status: WebRTCStreamingStatus.UNKNOWN_SESSION_IDENTIFIER,
      })

      const sessionIdentifier = await connect(service, connection)

      expect(await answer(service, connection, sessionIdentifier)).toEqual({ sessionIdentifier, status: WebRTCStreamingStatus.BUSY })
      expect(engine.acceptAnswer).toHaveBeenCalledExactlyOnceWith(sessionIdentifier, {
        sdpAnswer: SDP_ANSWER,
        additionalCandidates: [CANDIDATE],
      })
      expect(activeSessions(service)).toBe(1)
    })

    it('answers reoffer and update session busy on an offered session, success on a connected one and unknown on an unknown one', async () => {
      const { engine, service } = harness()
      const connection = buildEmitterConnection()
      const offered = sessionOf(await solicit(service, connection))
      const connected = await connect(service, connection)
      const sframeConfiguration = {
        key: Buffer.alloc(16, 0x22),
        kid: 5n,
      }
      engine.reoffer.mockResolvedValueOnce({ sdpAnswer: SDP_ANSWER, sframeConfiguration })

      expect(await reoffer(service, connection, offered)).toEqual({ sessionIdentifier: offered, status: WebRTCStreamingStatus.BUSY })
      expect(await updateSession(service, connection, offered)).toEqual({ sessionIdentifier: offered, status: WebRTCStreamingStatus.BUSY })
      expect(engine.reoffer).not.toHaveBeenCalled()
      expect(engine.updateReceiveKeys).not.toHaveBeenCalled()

      expect(await reoffer(service, connection, connected)).toEqual({
        sessionIdentifier: connected,
        status: WebRTCStreamingStatus.SUCCESS,
        sdpAnswer: SDP_ANSWER,
        sframeConfiguration: {
          key: Buffer.alloc(16, 0x22),
          kid: 5n,
        },
      })
      expect(engine.reoffer).toHaveBeenCalledExactlyOnceWith(connected, {
        sdpOffer: SDP_REOFFER,
        options: { sframeEnabled: true },
      })
      expect(await updateSession(service, connection, connected)).toEqual({ sessionIdentifier: connected, status: WebRTCStreamingStatus.SUCCESS })
      expect(engine.updateReceiveKeys).toHaveBeenCalledExactlyOnceWith(connected, {
        receiveKeysToAdd: [
          {
            key: Buffer.alloc(16, 0x11),
            kid: 1n,
          },
        ],
        receiveKIDsToRemove: [
          { kid: 2n },
        ],
      }, REPORTER)

      expect(await reoffer(service, connection, UNKNOWN_SESSION)).toEqual({
        sessionIdentifier: UNKNOWN_SESSION,
        status: WebRTCStreamingStatus.UNKNOWN_SESSION_IDENTIFIER,
      })
      expect(await updateSession(service, connection, UNKNOWN_SESSION)).toEqual({
        sessionIdentifier: UNKNOWN_SESSION,
        status: WebRTCStreamingStatus.UNKNOWN_SESSION_IDENTIFIER,
      })
    })

    it('tells of no second view at a reoffer a connected session has answered', async () => {
      const started: CameraLiveView[] = []
      const { service } = harness({
        onLiveViewStarted: view => started.push(view),
      })
      const connection = buildEmitterConnection()
      const sessionIdentifier = await connect(service, connection)

      expect(started).toHaveLength(1)
      expect(await reoffer(service, connection, sessionIdentifier)).toMatchObject({ sessionIdentifier, status: WebRTCStreamingStatus.SUCCESS })
      expect(started).toHaveLength(1)
    })

    it('answers a reoffer without options on a connected session as a reoffer without sframe', async () => {
      const { engine, service } = harness()
      const connection = buildEmitterConnection()
      const sessionIdentifier = await connect(service, connection)
      // The Reoffer table's Session Identifier and SDP Offer items with no Options item, built by hand because the codec's encoder writes the Options its model
      // requires.
      const value = tlv.encode(0x01, uuid.write(sessionIdentifier), 0x02, SDP_REOFFER).toString('base64')

      expect(decodeWebRTCReofferResponse(await write(service, Characteristic.WebRTCReoffer, value, connection))).toEqual({
        sessionIdentifier,
        status: WebRTCStreamingStatus.SUCCESS,
        sdpAnswer: SDP_ANSWER,
      })
      expect(engine.reoffer).toHaveBeenCalledExactlyOnceWith(sessionIdentifier, {
        sdpOffer: SDP_REOFFER,
        options: { sframeEnabled: false },
      })
    })

    it('ends a connected session on end, notifying the count, and an offered one without counting it', async () => {
      const { engine, service } = harness()
      const connection = buildEmitterConnection()
      const connected = await connect(service, connection)
      const offered = sessionOf(await solicit(service, connection))
      const changes = countChanges(service)

      expect(await end(service, connection, connected)).toEqual({ sessionIdentifier: connected, status: WebRTCStreamingStatus.SUCCESS })
      expect(changes).toEqual([0])
      expect(await end(service, connection, offered)).toEqual({ sessionIdentifier: offered, status: WebRTCStreamingStatus.SUCCESS })
      expect(changes).toEqual([0])
      expect(engine.endSession.mock.calls).toEqual([
        [connected, REPORTER],
        [offered, REPORTER],
      ])
      expect(await end(service, connection, UNKNOWN_SESSION)).toEqual({
        sessionIdentifier: UNKNOWN_SESSION,
        status: WebRTCStreamingStatus.UNKNOWN_SESSION_IDENTIFIER,
      })
      expect(engine.endSession).toHaveBeenCalledTimes(2)
    })

    it('ends a session once, aborting its signal, through an end and a later close', async () => {
      const { engine, service } = harness()
      const connection = buildEmitterConnection()
      const other = buildEmitterConnection()
      const ended = await connect(service, connection)
      const closed = await connect(service, other)
      const [[endedRequest], [closedRequest]] = engine.createOffer.mock.calls

      await end(service, connection, ended)

      expect(endedRequest.signal.aborted).toBe(true)
      expect(closedRequest.signal.aborted).toBe(false)

      connection.emit('closed')
      await settle()

      expect(engine.endSession).toHaveBeenCalledExactlyOnceWith(ended, REPORTER)

      other.emit('closed')
      await settle()

      expect(closedRequest.signal.aborted).toBe(true)
      expect(engine.endSession.mock.calls).toEqual([
        [ended, REPORTER],
        [closed, REPORTER],
      ])
      expect(activeSessions(service)).toBe(0)
    })

    it('ends a closed connection\'s session with the engine, and reports a Number Of Active Sessions listener\'s throw at 0 as its warning', async () => {
      const { engine, service } = harness()
      const connection = buildEmitterConnection()
      const sessionIdentifier = await connect(service, connection)
      const count = service.getCharacteristic(Characteristic.WebRTCNumberOfActiveSessions)
      const warnings: string[] = []
      // The listener collects each rejection no handler takes during the row, any of which would end a Homebridge process.
      const unhandled: unknown[] = []
      const collect = (reason: unknown): void => {
        unhandled.push(reason)
      }

      count.on(CharacteristicEventTypes.CHANGE, ({ newValue }) => {
        if (newValue === 0) {
          throw new Error('The listener failed.')
        }
      })
      count.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, (_type, message) => warnings.push(message))
      process.on('unhandledRejection', collect)

      try {
        connection.emit('closed')
        await settle()
      } finally {
        process.off('unhandledRejection', collect)
      }

      expect(engine.endSession).toHaveBeenCalledExactlyOnceWith(sessionIdentifier, REPORTER)
      expect(warnings).toEqual(['Unhandled error thrown inside change listener for characteristic: The listener failed.'])
      expect(unhandled).toEqual([])
    })

    it('keeps every control point\'s value empty after its writes and answers a plain read empty, after a refused write too', async () => {
      const { service } = harness()
      const connection = buildEmitterConnection()
      const sessionIdentifier = await connect(service, connection)
      await reoffer(service, connection, sessionIdentifier)
      await updateSession(service, connection, sessionIdentifier)
      await end(service, connection, sessionIdentifier)

      for (const type of CONTROL_POINTS) {
        const characteristic = service.getCharacteristic(type)

        expect(characteristic.value).toBe('')
        await expect(characteristic.handleGetRequest()).resolves.toBe('')
        await expect(characteristic.handleSetRequest('AQ==', connection)).rejects.toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
        expect(characteristic.value).toBe('')
        await expect(characteristic.handleGetRequest()).resolves.toBe('')
      }
    })

    it('answers a control point\'s last response to its writer\'s plain read and an empty TLV to another connection\'s, until the writer closes', async () => {
      const { service } = harness()
      const writer = buildEmitterConnection()
      const other = buildEmitterConnection()
      const solicitOffer = service.getCharacteristic(Characteristic.WebRTCSolicitOffer)
      const request = encodeWebRTCSolicitOfferRequest({
        options: { sframeEnabled: false },
      })

      const firstResponse = await write(service, Characteristic.WebRTCSolicitOffer, request, writer)
      const lastResponse = await write(service, Characteristic.WebRTCSolicitOffer, request, writer)

      expect(lastResponse).not.toBe(firstResponse)
      await expect(solicitOffer.handleGetRequest(writer)).resolves.toBe(lastResponse)
      await expect(solicitOffer.handleGetRequest(other)).resolves.toBe('')

      writer.emit('closed')
      await settle()

      await expect(solicitOffer.handleGetRequest(writer)).resolves.toBe('')
    })

    it('refuses a write without a connection, a malformed write and an unknown command as an invalid value', async () => {
      const { engine, service } = harness()
      const connection = buildEmitterConnection()
      const sessionIdentifier = await connect(service, connection)
      const writes = [
        encodeWebRTCSolicitOfferRequest({
          options: { sframeEnabled: false },
        }),
        encodeWebRTCProvideAnswerRequest({ sessionIdentifier, sdpAnswer: SDP_ANSWER, additionalCandidates: [] }),
        encodeWebRTCStreamingControlRequest({ sessionIdentifier, command: WebRTCStreamingCommand.END }),
        encodeWebRTCReofferRequest({
          sessionIdentifier,
          sdpOffer: SDP_REOFFER,
          options: { sframeEnabled: false },
        }),
        encodeWebRTCUpdateSessionRequest({ sessionIdentifier, receiveKeysToAdd: [], receiveKIDsToRemove: [] }),
      ]

      for (const [index, type] of CONTROL_POINTS.entries()) {
        const characteristic = service.getCharacteristic(type)

        await expect(characteristic.handleSetRequest(writes[index])).rejects.toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
        await expect(characteristic.handleSetRequest('AQ==', connection)).rejects.toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
      }

      // Solicit Offer reads the empty value as a solicit without SFrame, which is why only the other control points refuse it.
      for (const type of CONTROL_POINTS.filter(controlPoint => controlPoint !== Characteristic.WebRTCSolicitOffer)) {
        await expect(service.getCharacteristic(type).handleSetRequest('', connection)).rejects.toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
      }

      const unknownCommand = encodeWebRTCStreamingControlRequest({ sessionIdentifier, command: 2 as WebRTCStreamingCommand })
      await expect(service.getCharacteristic(Characteristic.WebRTCStreamingControl).handleSetRequest(unknownCommand, connection))
        .rejects
        .toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)

      expect(engine.createOffer).toHaveBeenCalledTimes(1)
      expect(engine.reoffer).not.toHaveBeenCalled()
      expect(engine.updateReceiveKeys).not.toHaveBeenCalled()
      expect(engine.endSession).not.toHaveBeenCalled()
      expect(activeSessions(service)).toBe(1)
    })

    // Node's decoder reads the value as no bytes at all, which Solicit Offer would read as a solicit without SFrame. Only the canonical check refuses it.
    it('refuses a solicit offer that is not canonical base64 as an invalid value, asking the engine for no offer and holding no answer', async () => {
      const { engine, service } = harness()
      const connection = buildEmitterConnection()
      const solicitOffer = service.getCharacteristic(Characteristic.WebRTCSolicitOffer)

      await expect(solicitOffer.handleSetRequest('!!!!', connection)).rejects.toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
      expect(engine.createOffer).not.toHaveBeenCalled()
      await expect(solicitOffer.handleGetRequest(connection)).resolves.toBe('')
    })

    it('publishes an update of eight keys as one debug event whose sentence stays on one line, naming the key IDs and the key lengths', async () => {
      const events = captureDebugEvents('HAP-NodeJS:Camera:WebRTC')
      const { service } = harness()
      const connection = buildEmitterConnection()
      const sessionIdentifier = await connect(service, connection)
      const ids = ['1', '2', '3', '4', '5', '6', '7', '8']
      const keys = ids.map(kid => ({
        key: Buffer.alloc(16, 0x11),
        kid: BigInt(kid),
      }))

      expect(await updateSession(service, connection, sessionIdentifier, keys, [])).toEqual({ sessionIdentifier, status: WebRTCStreamingStatus.SUCCESS })
      expect(events.filter(({ kind }) => kind === 'keys-updated')).toStrictEqual([
        {
          added: ids,
          kind: 'keys-updated',
          lengths: [16, 16, 16, 16, 16, 16, 16, 16],
          removed: [],
          sentence: `Update Session for WebRTC session ${sessionIdentifier} adds key IDs [ '1', '2', '3', '4', '5', '6', '7', '8' ] `
            + '([ 16, 16, 16, 16, 16, 16, 16, 16 ] bytes) and removes key IDs [].',
          sessionIdentifier,
        },
      ])

      await end(service, connection, sessionIdentifier)
    })

    it('hands the engine the very receive keys it decoded and holds none of them, zeroing none at the session\'s end and leaving the engine\'s keys '
      + 'untouched', async () => {
      // The decoder is spied before the harness, because the class takes it when it wires its control points. The row reads the keys it decoded.
      const decode = vi.spyOn(webrtc, 'decodeWebRTCUpdateSessionRequest')
      const { engine, management, service } = harness()
      const connection = buildEmitterConnection()
      const offerKey = {
        key: Buffer.alloc(16, 0x0E),
        kid: 7n,
      }
      const answerKey = {
        key: Buffer.alloc(16, 0x0F),
        kid: 8n,
      }
      engine.createOffer.mockResolvedValueOnce({ ...OFFER, sframeConfiguration: offerKey })
      engine.reoffer.mockResolvedValueOnce({ sdpAnswer: SDP_ANSWER, sframeConfiguration: answerKey })
      const sessionIdentifier = await connect(service, connection)
      await reoffer(service, connection, sessionIdentifier)

      expect(await updateSession(service, connection, sessionIdentifier, [
        {
          key: Buffer.alloc(16, 0xAB),
          kid: 1n,
        },
        {
          key: Buffer.alloc(32, 0xCD),
          kid: 2n ** 53n + 1n,
        },
      ])).toEqual({ sessionIdentifier, status: WebRTCStreamingStatus.SUCCESS })

      const decoded = decode.mock.results.filter(result => result.type === 'return').flatMap(({ value }) => value.receiveKeysToAdd.map(({ key }) => key))
      const handed = engine.updateReceiveKeys.mock.calls[0][1].receiveKeysToAdd.map(({ key }) => key)

      expect(decoded).toEqual([
        Buffer.alloc(16, 0xAB),
        Buffer.alloc(32, 0xCD),
      ])
      expect(handed).toHaveLength(decoded.length)
      expect(handed.every((key, index) => key === decoded[index])).toBe(true)
      expect(managementReaches(management, sessionIdentifier, [connection])).toBe(true)
      expect(managementReaches(management, sessionIdentifier, decoded)).toBe(false)

      await end(service, connection, sessionIdentifier)

      expect(engine.endSession).toHaveBeenCalledExactlyOnceWith(sessionIdentifier, REPORTER)
      expect(decoded).toEqual([
        Buffer.alloc(16, 0xAB),
        Buffer.alloc(32, 0xCD),
      ])
      expect(offerKey.key).toEqual(Buffer.alloc(16, 0x0E))
      expect(answerKey.key).toEqual(Buffer.alloc(16, 0x0F))
    })

    it('zeroes the decoded receive keys of an update session answered busy or unknown at once, without calling the delegate', async () => {
      // No engine call carries these keys, which is why the row reads them from the decoder, spied before the harness because the class takes the decoder when it
      // wires its control points.
      const decode = vi.spyOn(webrtc, 'decodeWebRTCUpdateSessionRequest')
      const { engine, service } = harness()
      const connection = buildEmitterConnection()
      const offered = sessionOf(await solicit(service, connection))

      expect(await updateSession(service, connection, offered)).toEqual({ sessionIdentifier: offered, status: WebRTCStreamingStatus.BUSY })
      expect(await updateSession(service, connection, UNKNOWN_SESSION)).toEqual({
        sessionIdentifier: UNKNOWN_SESSION,
        status: WebRTCStreamingStatus.UNKNOWN_SESSION_IDENTIFIER,
      })

      const decoded = decode.mock.results.filter(result => result.type === 'return').flatMap(({ value }) => value.receiveKeysToAdd.map(({ key }) => key))

      expect(decoded).toEqual([
        Buffer.alloc(16),
        Buffer.alloc(16),
      ])
      expect(engine.endSession).not.toHaveBeenCalled()
      expect(engine.updateReceiveKeys).not.toHaveBeenCalled()
    })

    it('answers unknown session identifier to every command another connection writes naming a session, reaching no delegate method for it', async () => {
      // The decoder is spied before the harness, because the class takes it when it wires its control points. The row reads the keys it decoded.
      const decode = vi.spyOn(webrtc, 'decodeWebRTCUpdateSessionRequest')
      const { engine, service } = harness()
      const opener = buildEmitterConnection()
      const other = buildEmitterConnection()
      const sessionIdentifier = await connect(service, opener)
      const unknown = { sessionIdentifier, status: WebRTCStreamingStatus.UNKNOWN_SESSION_IDENTIFIER }

      expect(await answer(service, other, sessionIdentifier)).toEqual(unknown)
      expect(await end(service, other, sessionIdentifier)).toEqual(unknown)
      expect(await reoffer(service, other, sessionIdentifier)).toEqual(unknown)
      expect(await updateSession(service, other, sessionIdentifier)).toEqual(unknown)
      expect(engine.acceptAnswer).toHaveBeenCalledTimes(1)
      expect(engine.reoffer).not.toHaveBeenCalled()
      expect(engine.updateReceiveKeys).not.toHaveBeenCalled()
      expect(decode.mock.results.filter(result => result.type === 'return').flatMap(({ value }) => value.receiveKeysToAdd.map(({ key }) => key))).toEqual([
        Buffer.alloc(16),
      ])
      expect(engine.endSession).not.toHaveBeenCalled()
      expect(activeSessions(service)).toBe(1)

      expect(await end(service, opener, sessionIdentifier)).toEqual({ sessionIdentifier, status: WebRTCStreamingStatus.SUCCESS })
      expect(engine.endSession).toHaveBeenCalledExactlyOnceWith(sessionIdentifier, REPORTER)
    })

    // A plain view is one solicited on an unpaired connection, which a server in insecure mode lets through: alive, and never authenticated.
    it('takes a plain view\'s Provide Answer, Reoffer, Update Session and End on unpaired connections other than its opener, and ends it at no '
      + 'connection\'s close', async () => {
      const { engine, service } = harness()
      const opener = buildEmitterConnection('IPv6', { paired: false })
      const second = buildEmitterConnection('IPv6', { paired: false })
      const third = buildEmitterConnection('IPv6', { paired: false })
      const sessionIdentifier = sessionOf(await solicit(service, opener))
      const success = { sessionIdentifier, status: WebRTCStreamingStatus.SUCCESS }

      // The opener's one listener, its solicit answer's.
      expect(opener.listenerCount('closed')).toBe(1)
      expect(await answer(service, second, sessionIdentifier)).toEqual(success)
      expect(engine.acceptAnswer).toHaveBeenCalledOnce()
      expect(activeSessions(service)).toBe(1)
      expect(await reoffer(service, third, sessionIdentifier)).toEqual({ ...success, sdpAnswer: SDP_ANSWER })
      expect(await updateSession(service, third, sessionIdentifier)).toEqual(success)
      expect(engine.reoffer).toHaveBeenCalledOnce()
      expect(engine.updateReceiveKeys).toHaveBeenCalledOnce()

      opener.emit('closed')
      second.emit('closed')
      await settle()

      expect(engine.endSession).not.toHaveBeenCalled()
      expect(activeSessions(service)).toBe(1)
      expect(await end(service, third, sessionIdentifier)).toEqual(success)
      expect(engine.endSession).toHaveBeenCalledExactlyOnceWith(sessionIdentifier, REPORTER)
      expect(activeSessions(service)).toBe(0)
    })

    it('takes a plain view\'s every command on a paired connection, and answers a paired view\'s from an unpaired connection with unknown session '
      + 'identifier, reaching no engine method', async () => {
      // The decoder is spied before the harness, because the class takes it when it wires its control points. The row reads the keys it decoded.
      const decode = vi.spyOn(webrtc, 'decodeWebRTCUpdateSessionRequest')
      const { engine, service } = harness()
      const unpaired = buildEmitterConnection('IPv6', { paired: false })
      const paired = buildEmitterConnection()
      const plain = sessionOf(await solicit(service, unpaired))
      const success = { sessionIdentifier: plain, status: WebRTCStreamingStatus.SUCCESS }
      // How many times the engine was asked to accept an answer, answer a Reoffer, update the receive keys and end a session.
      const calls = (): number[] => [
        engine.acceptAnswer,
        engine.reoffer,
        engine.updateReceiveKeys,
        engine.endSession,
      ].map(call => call.mock.calls.length)

      expect(await answer(service, paired, plain)).toEqual(success)
      expect(activeSessions(service)).toBe(1)
      expect(await reoffer(service, paired, plain)).toEqual({ ...success, sdpAnswer: SDP_ANSWER })
      expect(await updateSession(service, paired, plain)).toEqual(success)
      expect(await end(service, paired, plain)).toEqual(success)
      expect(calls()).toEqual([1, 1, 1, 1])
      expect(activeSessions(service)).toBe(0)

      const opener = buildEmitterConnection()
      const sealed = await connect(service, opener)
      const unknown = { sessionIdentifier: sealed, status: WebRTCStreamingStatus.UNKNOWN_SESSION_IDENTIFIER }

      decode.mockClear()

      expect(await answer(service, unpaired, sealed)).toEqual(unknown)
      expect(await reoffer(service, unpaired, sealed)).toEqual(unknown)
      expect(await updateSession(service, unpaired, sealed)).toEqual(unknown)
      expect(await end(service, unpaired, sealed)).toEqual(unknown)
      expect(calls()).toEqual([2, 1, 1, 1])
      expect(decode.mock.results.filter(result => result.type === 'return').flatMap(({ value }) => value.receiveKeysToAdd.map(({ key }) => key))).toEqual([
        Buffer.alloc(16),
      ])

      opener.emit('closed')
      await settle()

      expect(engine.endSession).toHaveBeenLastCalledWith(sealed, REPORTER)
      expect(calls()).toEqual([2, 1, 1, 2])
    })

    it('keeps each answer a plain view\'s commands leave with the connection that wrote it at that view\'s end, until that connection closes or every '
      + 'session ends, and ends a plain view whose opener closed at the destroy', async () => {
      const { engine, management, service } = harness()
      const opener = buildEmitterConnection('IPv6', { paired: false })
      const second = buildEmitterConnection('IPv6', { paired: false })
      const read = async (type: WithUUID<{ new (): Characteristic }>, connection: HAPConnection): Promise<unknown> => {
        return service.getCharacteristic(type).handleGetRequest(connection)
      }
      const first = sessionOf(await solicit(service, opener))
      const other = sessionOf(await solicit(service, second))

      expect(await answer(service, opener, other)).toEqual({ sessionIdentifier: other, status: WebRTCStreamingStatus.SUCCESS })
      expect(await end(service, second, first)).toEqual({ sessionIdentifier: first, status: WebRTCStreamingStatus.SUCCESS })
      expect(engine.endSession).toHaveBeenCalledExactlyOnceWith(first, REPORTER)
      expect(sessionOf(decodeWebRTCSolicitOfferResponse(await read(Characteristic.WebRTCSolicitOffer, opener) as string))).toBe(first)
      expect(decodeWebRTCSessionStatusResponse(await read(Characteristic.WebRTCProvideAnswer, opener) as string)).toEqual({
        sessionIdentifier: other,
        status: WebRTCStreamingStatus.SUCCESS,
      })
      expect(decodeWebRTCSessionStatusResponse(await read(Characteristic.WebRTCStreamingControl, second) as string)).toEqual({
        sessionIdentifier: first,
        status: WebRTCStreamingStatus.SUCCESS,
      })

      second.emit('closed')
      await settle()

      await expect(read(Characteristic.WebRTCStreamingControl, second)).resolves.toBe('')
      expect(activeSessions(service)).toBe(1)

      await service.getCharacteristic(Characteristic.StreamingEnabled).handleSetRequest(false, opener)
      await settle()

      expect(engine.endSession).toHaveBeenLastCalledWith(other, REPORTER)
      expect(activeSessions(service)).toBe(0)

      for (const type of CONTROL_POINTS) {
        await expect(read(type, opener)).resolves.toBe('')
      }

      await service.getCharacteristic(Characteristic.StreamingEnabled).handleSetRequest(true, opener)

      const closing = buildEmitterConnection('IPv6', { paired: false })
      const third = sessionOf(await solicit(service, closing))

      closing.emit('closed')
      await settle()

      expect(engine.endSession).toHaveBeenCalledTimes(2)

      await management.destroy()

      expect(engine.endSession).toHaveBeenLastCalledWith(third, REPORTER)
      expect(engine.endSession).toHaveBeenCalledTimes(3)
    })

    it('takes the End a plain view\'s opener writes once that opener completes Pair Verify', async () => {
      const { engine, service } = harness()
      const opener = buildEmitterConnection('IPv6', { paired: false })
      const sessionIdentifier = await connect(service, opener)

      expect(activeSessions(service)).toBe(1)

      vi.spyOn(opener, 'isAuthenticated').mockReturnValue(true)
      opener.emit(HAPConnectionEvent.AUTHENTICATED, CONTROLLER_USERNAME)

      expect(await end(service, opener, sessionIdentifier)).toEqual({ sessionIdentifier, status: WebRTCStreamingStatus.SUCCESS })
      expect(engine.endSession).toHaveBeenCalledExactlyOnceWith(sessionIdentifier, REPORTER)
      expect(activeSessions(service)).toBe(0)
    })
  })

  describe('teardown', () => {
    it('ends every session of a closed connection and none of another', async () => {
      const { engine, service } = harness()
      const closing = buildEmitterConnection()
      const other = buildEmitterConnection()
      const connected = await connect(service, closing)
      const offered = sessionOf(await solicit(service, closing))
      const survivor = await connect(service, other)

      closing.emit('closed')
      await settle()

      expect(engine.endSession.mock.calls).toEqual([
        [connected, REPORTER],
        [offered, REPORTER],
      ])
      expect(activeSessions(service)).toBe(1)
      expect(closing.listenerCount('closed')).toBe(0)
      // The surviving session's listener, and the answers its Solicit Offer and Provide Answer hold.
      expect(other.listenerCount('closed')).toBe(3)
      expect(await reoffer(service, other, survivor)).toEqual({ sessionIdentifier: survivor, status: WebRTCStreamingStatus.SUCCESS, sdpAnswer: SDP_ANSWER })
    })

    it('ends a session whose connection closes during its offer and answers its solicit with error', async () => {
      const { engine, service } = harness()
      const connection = buildEmitterConnection()
      const slow = deferred<WebRTCOffer>()
      engine.createOffer.mockReturnValueOnce(slow.promise)

      const soliciting = solicit(service, connection)
      await settle()
      const [[request]] = engine.createOffer.mock.calls
      connection.emit('closed')
      await settle()

      expect(request.signal.aborted).toBe(true)
      expect(engine.endSession).toHaveBeenCalledExactlyOnceWith(request.sessionIdentifier, REPORTER)

      slow.resolve({ ...OFFER })

      expect(await soliciting).toEqual({ status: WebRTCSolicitOfferStatus.ERROR })
      expect(activeSessions(service)).toBe(0)
    })

    it('ends a paired view whose writer reads not alive as its offer settles, its close not emitted', async () => {
      const { engine, service } = harness()
      const connection = buildEmitterConnection()
      const slow = deferred<WebRTCOffer>()
      engine.createOffer.mockReturnValueOnce(slow.promise)

      const soliciting = solicit(service, connection)
      await settle()
      const [[request]] = engine.createOffer.mock.calls
      vi.spyOn(connection, 'isAlive').mockReturnValue(false)
      slow.resolve({ ...OFFER })

      expect(await soliciting).toEqual({ status: WebRTCSolicitOfferStatus.ERROR })
      expect(engine.endSession).toHaveBeenCalledExactlyOnceWith(request.sessionIdentifier, REPORTER)
    })

    it('ends a session whose connection closes during its answer and answers unknown session identifier with the count 0', async () => {
      const { engine, service } = harness()
      const connection = buildEmitterConnection()
      const sessionIdentifier = sessionOf(await solicit(service, connection))
      const slow = deferred<void>()
      engine.acceptAnswer.mockReturnValueOnce(slow.promise)

      const answering = answer(service, connection, sessionIdentifier)
      await settle()
      connection.emit('closed')
      await settle()
      slow.resolve()

      expect(await answering).toEqual({ sessionIdentifier, status: WebRTCStreamingStatus.UNKNOWN_SESSION_IDENTIFIER })
      expect(engine.endSession).toHaveBeenCalledExactlyOnceWith(sessionIdentifier, REPORTER)
      expect(activeSessions(service)).toBe(0)
    })

    it('ends a session once when its connection closes during a reoffer, and during an update session', async () => {
      const { engine, service } = harness()
      const reoffering = buildEmitterConnection()
      const updating = buildEmitterConnection()
      const reoffered = await connect(service, reoffering)
      const updated = await connect(service, updating)
      const slowReoffer = deferred<WebRTCReofferAnswer>()
      const slowUpdate = deferred<void>()
      engine.reoffer.mockReturnValueOnce(slowReoffer.promise)
      engine.updateReceiveKeys.mockReturnValueOnce(slowUpdate.promise)

      const reofferResponse = reoffer(service, reoffering, reoffered)
      await settle()
      reoffering.emit('closed')
      await settle()
      slowReoffer.resolve({ sdpAnswer: SDP_ANSWER })

      expect(await reofferResponse).toEqual({ sessionIdentifier: reoffered, status: WebRTCStreamingStatus.UNKNOWN_SESSION_IDENTIFIER })

      const updateResponse = updateSession(service, updating, updated)
      await settle()
      updating.emit('closed')
      await settle()
      slowUpdate.resolve()

      expect(await updateResponse).toEqual({ sessionIdentifier: updated, status: WebRTCStreamingStatus.UNKNOWN_SESSION_IDENTIFIER })
      expect(engine.updateReceiveKeys.mock.calls[0][1].receiveKeysToAdd[0].key).toEqual(Buffer.alloc(16, 0x11))
      expect(engine.endSession.mock.calls).toEqual([
        [reoffered, REPORTER],
        [updated, REPORTER],
      ])
      expect(activeSessions(service)).toBe(0)
    })

    it('answers error to a solicit whose connection closed while it waited, without calling the delegate or adding a listener', async () => {
      const { engine, service } = harness()
      const first = buildEmitterConnection()
      const closing = buildEmitterConnection()
      const slow = deferred<WebRTCOffer>()
      engine.createOffer.mockReturnValueOnce(slow.promise)

      const firstResponse = solicit(service, first)
      const closingResponse = solicit(service, closing)
      await settle()
      closing.emit('closed')
      slow.resolve({ ...OFFER })

      sessionOf(await firstResponse)
      expect(await closingResponse).toEqual({ status: WebRTCSolicitOfferStatus.ERROR })
      expect(engine.createOffer).toHaveBeenCalledTimes(1)
      expect(closing.listenerCount('closed')).toBe(0)
    })

    it('leaves no close listener on any connection after destroy', async () => {
      const { engine, management, service } = harness()
      const first = buildEmitterConnection()
      const second = buildEmitterConnection()
      const limit = first.getMaxListeners()
      await connect(service, first)
      sessionOf(await solicit(service, first))
      await connect(service, second)

      // The sessions' one listener, and the answers the Solicit Offer and Provide Answer hold.
      expect(first.listenerCount('closed')).toBe(3)
      expect(first.getMaxListeners()).toBe(limit + 3)

      await management.destroy()

      expect(first.listenerCount('closed')).toBe(0)
      expect(second.listenerCount('closed')).toBe(0)
      expect(first.getMaxListeners()).toBe(limit)
      expect(second.getMaxListeners()).toBe(limit)
      expect(engine.endSession).toHaveBeenCalledTimes(3)
      expect(activeSessions(service)).toBe(0)

      for (const connection of [first, second]) {
        for (const type of CONTROL_POINTS) {
          await expect(service.getCharacteristic(type).handleGetRequest(connection)).resolves.toBe('')
        }
      }
    })

    it('ends a session once when destroy runs during an await, and answers a later write without the delegate or a session', async () => {
      const { engine, management, service } = harness()
      const connection = buildEmitterConnection()
      const sessionIdentifier = sessionOf(await solicit(service, connection))
      const slow = deferred<void>()
      engine.acceptAnswer.mockReturnValueOnce(slow.promise)

      const answering = answer(service, connection, sessionIdentifier)
      const soliciting = solicit(service, connection)
      await settle()
      await management.destroy()
      slow.resolve()

      expect(await answering).toEqual({ sessionIdentifier, status: WebRTCStreamingStatus.UNKNOWN_SESSION_IDENTIFIER })
      expect(await soliciting).toEqual({ status: WebRTCSolicitOfferStatus.ERROR })
      expect(await end(service, connection, sessionIdentifier)).toEqual({
        sessionIdentifier,
        status: WebRTCStreamingStatus.UNKNOWN_SESSION_IDENTIFIER,
      })
      expect(engine.createOffer).toHaveBeenCalledTimes(1)
      expect(engine.endSession).toHaveBeenCalledExactlyOnceWith(sessionIdentifier, REPORTER)
      // The answers the Provide Answer, Solicit Offer and Streaming Control writes hold, each answered after destroy and none a session.
      expect(connection.listenerCount('closed')).toBe(3)
    })

    it('ends a session for the engine and every session for the owner', async () => {
      const { engine, management, service } = harness()
      const connection = buildEmitterConnection()
      const engineEnded = await connect(service, connection)
      const offered = sessionOf(await solicit(service, connection))
      const connected = await connect(service, connection)

      await management.endSession(engineEnded)
      await management.endSession(engineEnded)
      await management.endSession(UNKNOWN_SESSION)

      expect(engine.endSession).toHaveBeenCalledExactlyOnceWith(engineEnded, REPORTER)
      expect(activeSessions(service)).toBe(1)

      await management.endAllSessions()

      expect(engine.endSession.mock.calls).toEqual([
        [engineEnded, REPORTER],
        [offered, REPORTER],
        [connected, REPORTER],
      ])
      expect(activeSessions(service)).toBe(0)
      expect(connection.listenerCount('closed')).toBe(0)
    })

    it('leaves one held answer and no session listener on the connection, and none on the signals, of sessions opened and ended in a loop', async () => {
      const timeouts = vi.spyOn(AbortSignal, 'timeout')
      const { engine, service } = harness()
      const connection = buildEmitterConnection()
      const limit = connection.getMaxListeners()

      for (let round = 0; round < 20; round++) {
        const sessionIdentifier = round % 2 === 0
          ? await connect(service, connection)
          : sessionOf(await solicit(service, connection))
        await end(service, connection, sessionIdentifier)
      }

      // Each End's exit releases the round's other answers before the End's own is held, and the last End's answer is all that stays.
      expect(connection.listenerCount('closed')).toBe(1)
      expect(connection.getMaxListeners()).toBe(limit + 1)
      expect(engine.createOffer.mock.calls.flatMap(([request]) => getEventListeners(request.signal, 'abort'))).toEqual([])
      expect(timeouts.mock.results.length).toBeGreaterThan(0)
      expect(timeouts.mock.results.flatMap(({ value }) => getEventListeners(value as AbortSignal, 'abort'))).toEqual([])
    })

    it('releases a writer\'s held solicit offer answer at its session\'s end, at streaming enabled off and at a factory reset, which ends its session', async () => {
      const { engine, management, service } = harness()
      const connection = buildEmitterConnection()
      const solicitOffer = service.getCharacteristic(Characteristic.WebRTCSolicitOffer)
      const request = encodeWebRTCSolicitOfferRequest({
        options: { sframeEnabled: false },
      })

      const ended = await write(service, Characteristic.WebRTCSolicitOffer, request, connection)

      await expect(solicitOffer.handleGetRequest(connection)).resolves.toBe(ended)

      await end(service, connection, sessionOf(decodeWebRTCSolicitOfferResponse(ended)))

      await expect(solicitOffer.handleGetRequest(connection)).resolves.toBe('')

      const disabled = await write(service, Characteristic.WebRTCSolicitOffer, request, connection)

      await expect(solicitOffer.handleGetRequest(connection)).resolves.toBe(disabled)

      await service.getCharacteristic(Characteristic.StreamingEnabled).handleSetRequest(false, connection)
      await settle()

      await expect(solicitOffer.handleGetRequest(connection)).resolves.toBe('')

      management.handleFactoryReset()
      const reset = await write(service, Characteristic.WebRTCSolicitOffer, request, connection)

      await expect(solicitOffer.handleGetRequest(connection)).resolves.toBe(reset)

      management.handleFactoryReset()

      await expect(solicitOffer.handleGetRequest(connection)).resolves.toBe('')
      expect(engine.endSession).toHaveBeenCalledTimes(3)
      expect(engine.endSession).toHaveBeenNthCalledWith(3, sessionOf(decodeWebRTCSolicitOfferResponse(reset)), REPORTER)
    })

    it('ends every session and tells the engine of each when streaming enabled turns off under a state-change delegate that throws', async () => {
      const { engine, management, service } = harness()
      const connection = buildEmitterConnection()
      const connected = await connect(service, connection)
      const offered = sessionOf(await solicit(service, connection))
      management.setupStateChangeDelegate(() => {
        throw new Error('The state could not be saved.')
      })

      expect(() => service.getCharacteristic(Characteristic.StreamingEnabled).updateValue(false)).toThrow('The state could not be saved.')
      await settle()

      expect(engine.endSession.mock.calls).toEqual([
        [connected, REPORTER],
        [offered, REPORTER],
      ])
      expect(activeSessions(service)).toBe(0)
      expect(connection.listenerCount('closed')).toBe(0)
    })
  })

  describe('persistence', () => {
    it('serializes, restores and factory resets streaming enabled, calling the state change delegate on each change', async () => {
      const { management, service } = harness()
      const stateChange = vi.fn()
      const streamingEnabled = service.getCharacteristic(Characteristic.StreamingEnabled)
      management.setupStateChangeDelegate(stateChange)

      management.deserialize({ streamingEnabled: false })

      expect(streamingEnabled.value).toBe(false)
      expect(management.serialize()).toEqual({ streamingEnabled: false })
      expect(stateChange).toHaveBeenCalledTimes(1)

      management.handleFactoryReset()

      expect(management.serialize()).toEqual({ streamingEnabled: true })
      expect(stateChange).toHaveBeenCalledTimes(2)

      await streamingEnabled.handleSetRequest(false, buildEmitterConnection())

      expect(management.serialize()).toEqual({ streamingEnabled: false })
      expect(stateChange).toHaveBeenCalledTimes(3)

      management.setupStateChangeDelegate()
      management.handleFactoryReset()

      expect(stateChange).toHaveBeenCalledTimes(3)
    })
  })

  describe('delegate failures', () => {
    // The listener collects each rejection no handler takes during a row, any of which would end a Homebridge process.
    const unhandled: unknown[] = []
    const collect = (reason: unknown): void => {
      unhandled.push(reason)
    }

    beforeEach(() => {
      unhandled.length = 0
      process.on('unhandledRejection', collect)
    })

    afterEach(() => {
      process.off('unhandledRejection', collect)
    })

    it('logs a rejected offer once, answers error and ends the session', async () => {
      const { engine, service } = harness()
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      engine.createOffer.mockRejectedValueOnce(new Error('The engine failed.'))

      expect(await solicit(service, buildEmitterConnection())).toEqual({ status: WebRTCSolicitOfferStatus.ERROR })
      await settle()

      expect(error.mock.calls).toEqual([
        [
          expect.stringContaining('The WebRTC engine failed to create an offer: Error: The engine failed.'),
        ],
      ])
      expect(engine.endSession).toHaveBeenCalledExactlyOnceWith(engine.createOffer.mock.calls[0][0].sessionIdentifier, REPORTER)
      expect(unhandled).toEqual([])
    })

    it('logs an offer that throws once, answers error and ends the session', async () => {
      const { engine, service } = harness()
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      engine.createOffer.mockImplementationOnce(() => {
        throw new Error('The engine threw.')
      })

      expect(await solicit(service, buildEmitterConnection())).toEqual({ status: WebRTCSolicitOfferStatus.ERROR })
      await settle()

      expect(error.mock.calls).toEqual([
        [
          expect.stringContaining('The WebRTC engine failed to create an offer: Error: The engine threw.'),
        ],
      ])
      expect(engine.endSession).toHaveBeenCalledExactlyOnceWith(engine.createOffer.mock.calls[0][0].sessionIdentifier, REPORTER)
      expect(unhandled).toEqual([])
    })

    it('logs a rejected answer once, answers error and ends the session uncounted', async () => {
      const { engine, service } = harness()
      const connection = buildEmitterConnection()
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const sessionIdentifier = sessionOf(await solicit(service, connection))
      engine.acceptAnswer.mockRejectedValueOnce(new Error('The engine failed.'))

      expect(await answer(service, connection, sessionIdentifier)).toEqual({ sessionIdentifier, status: WebRTCStreamingStatus.ERROR })
      await settle()

      expect(error.mock.calls).toEqual([
        [
          expect.stringContaining('The WebRTC engine failed to accept an answer: Error: The engine failed.'),
        ],
      ])
      expect(engine.endSession).toHaveBeenCalledExactlyOnceWith(sessionIdentifier, REPORTER)
      expect(activeSessions(service)).toBe(0)
      expect(unhandled).toEqual([])
    })

    it('logs a rejected reoffer and a rejected key update once each, answers error and keeps the session', async () => {
      const { engine, service } = harness()
      const connection = buildEmitterConnection()
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const sessionIdentifier = await connect(service, connection)
      engine.reoffer.mockRejectedValueOnce(new Error('The engine failed to reoffer.'))
      engine.updateReceiveKeys.mockRejectedValueOnce(new Error('The engine failed to update.'))

      expect(await reoffer(service, connection, sessionIdentifier)).toEqual({ sessionIdentifier, status: WebRTCStreamingStatus.ERROR })
      expect(await updateSession(service, connection, sessionIdentifier)).toEqual({ sessionIdentifier, status: WebRTCStreamingStatus.ERROR })
      await settle()

      expect(error.mock.calls).toEqual([
        [
          expect.stringContaining('The WebRTC engine failed to answer a reoffer: Error: The engine failed to reoffer.'),
        ],
        [
          expect.stringContaining('The WebRTC engine failed to update the receive keys: Error: The engine failed to update.'),
        ],
      ])
      expect(engine.endSession).not.toHaveBeenCalled()
      expect(activeSessions(service)).toBe(1)
      expect(await reoffer(service, connection, sessionIdentifier)).toEqual({ sessionIdentifier, status: WebRTCStreamingStatus.SUCCESS, sdpAnswer: SDP_ANSWER })
      expect(unhandled).toEqual([])
    })

    // A promise that rejects as the signal aborts, as an engine's call does once the session it serves ends.
    async function rejectedAtEnd(signal: AbortSignal): Promise<never> {
      return await new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('The session ended.')), { once: true })
      })
    }

    // Each engine call on a live session, driven until it is pending, the engine rejecting it once the session's signal, which its offer request carries,
    // aborts. Each driver answers the command whose call is pending.
    const PENDING_CALLS: readonly [keyof WebRTCStreamEngine, (driven: Harness, connection: HAPConnection) => Promise<{ command: Promise<unknown> }>][] = [
      [
        'createOffer',
        async ({ engine, service }, connection) => {
          engine.createOffer.mockImplementationOnce(async ({ signal }) => await rejectedAtEnd(signal))

          return {
            command: solicit(service, connection),
          }
        },
      ],
      [
        'acceptAnswer',
        async ({ engine, service }, connection) => {
          const sessionIdentifier = sessionOf(await solicit(service, connection))
          const [[{ signal }]] = engine.createOffer.mock.calls

          engine.acceptAnswer.mockImplementationOnce(async () => await rejectedAtEnd(signal))

          return {
            command: answer(service, connection, sessionIdentifier),
          }
        },
      ],
      [
        'reoffer',
        async ({ engine, service }, connection) => {
          const sessionIdentifier = await connect(service, connection)
          const [[{ signal }]] = engine.createOffer.mock.calls

          engine.reoffer.mockImplementationOnce(async () => await rejectedAtEnd(signal))

          return {
            command: reoffer(service, connection, sessionIdentifier),
          }
        },
      ],
      [
        'updateReceiveKeys',
        async ({ engine, service }, connection) => {
          const sessionIdentifier = await connect(service, connection)
          const [[{ signal }]] = engine.createOffer.mock.calls

          engine.updateReceiveKeys.mockImplementationOnce(async () => await rejectedAtEnd(signal))

          return {
            command: updateSession(service, connection, sessionIdentifier),
          }
        },
      ],
    ]

    it.each(PENDING_CALLS)('logs no failure of %s for a call the library cut by ending its session at a destroy, the engine rejecting it as the session '
      + 'ends', async (call, pending) => {
      const driven = harness()
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { command } = await pending(driven, buildEmitterConnection())

      await settle()

      expect(driven.engine[call]).toHaveBeenCalledOnce()

      await driven.management.destroy()
      await command
      await settle()

      expect(error.mock.calls.filter(([line]) => String(line).startsWith('The WebRTC engine failed to'))).toEqual([])
      expect(driven.engine.endSession).toHaveBeenCalledOnce()
      expect(unhandled).toEqual([])
    })

    it('logs a rejected teardown once and still ends the session', async () => {
      const { engine, service } = harness()
      const connection = buildEmitterConnection()
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const sessionIdentifier = await connect(service, connection)
      engine.endSession.mockRejectedValueOnce(new Error('The engine failed to end.'))

      expect(await end(service, connection, sessionIdentifier)).toEqual({ sessionIdentifier, status: WebRTCStreamingStatus.SUCCESS })
      await settle()

      expect(error.mock.calls).toEqual([
        [
          expect.stringContaining('The WebRTC engine failed to end a session: Error: The engine failed to end.'),
        ],
      ])
      expect(activeSessions(service)).toBe(0)
      expect(unhandled).toEqual([])
    })

    it('warns once, ends the session and answers error for an offer the solicit offer response cannot carry', async () => {
      const { engine, service } = harness()
      const connection = buildEmitterConnection()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      engine.createOffer.mockResolvedValueOnce({
        ...OFFER,
        additionalCandidates: [
          { ...CANDIDATE, sdpMLineIndex: 65536 },
        ],
      })

      expect(await solicit(service, connection)).toEqual({ status: WebRTCSolicitOfferStatus.ERROR })
      await settle()

      const { sessionIdentifier } = engine.createOffer.mock.calls[0][0]

      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0][0]).toContain('createOffer')
      expect(warn.mock.calls[0][0]).toContain(sessionIdentifier)
      expect(engine.endSession).toHaveBeenCalledExactlyOnceWith(sessionIdentifier, REPORTER)
      expect(activeSessions(service)).toBe(0)
      expect((await solicit(service, connection)).status).toBe(WebRTCSolicitOfferStatus.SUCCESS)
      expect(unhandled).toEqual([])
    })

    it('warns once and answers error, keeping the session, for a reoffer answer the reoffer response cannot carry', async () => {
      const { engine, service } = harness()
      const connection = buildEmitterConnection()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const sessionIdentifier = await connect(service, connection)
      engine.reoffer.mockResolvedValueOnce({
        sdpAnswer: SDP_ANSWER,
        sframeConfiguration: {
          key: Buffer.alloc(16, 0x22),
          kid: 2n ** 64n,
        },
      })

      expect(await reoffer(service, connection, sessionIdentifier)).toEqual({ sessionIdentifier, status: WebRTCStreamingStatus.ERROR })
      await settle()

      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0][0]).toContain('reoffer')
      expect(warn.mock.calls[0][0]).toContain(sessionIdentifier)
      expect(engine.endSession).not.toHaveBeenCalled()
      expect(activeSessions(service)).toBe(1)
      expect(await end(service, connection, sessionIdentifier)).toEqual({ sessionIdentifier, status: WebRTCStreamingStatus.SUCCESS })
      expect(unhandled).toEqual([])
    })
  })

  describe('bounded waits', () => {
    beforeEach(() => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      })
      fakeTimeoutSignals()
    })

    it('cuts an offer that does not settle at the delegate call bound with one warning, ends its session once and releases the queue', async () => {
      const { engine, service } = harness()
      const connection = buildEmitterConnection()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const late = deferred<WebRTCOffer>()
      engine.createOffer.mockReturnValueOnce(late.promise)

      const cut = solicit(service, connection)
      const queued = solicit(service, connection)
      await vi.advanceTimersByTimeAsync(29999)
      const [[request]] = engine.createOffer.mock.calls

      expect(warn).not.toHaveBeenCalled()
      expect(engine.createOffer).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(1)

      expect(warn.mock.calls).toEqual([
        [`The WebRTC engine did not settle createOffer for WebRTC session ${request.sessionIdentifier} within 30 seconds, and the session ends without it.`],
      ])
      expect(request.signal.aborted).toBe(true)
      expect(engine.endSession).toHaveBeenCalledExactlyOnceWith(request.sessionIdentifier, REPORTER)
      expect(await cut).toEqual({ status: WebRTCSolicitOfferStatus.ERROR })

      const sessionIdentifier = sessionOf(await queued)
      late.resolve({ ...OFFER })
      await vi.advanceTimersByTimeAsync(0)

      expect(engine.createOffer).toHaveBeenCalledTimes(2)
      expect(engine.endSession).toHaveBeenCalledExactlyOnceWith(request.sessionIdentifier, REPORTER)
      expect(await answer(service, connection, sessionIdentifier)).toEqual({ sessionIdentifier, status: WebRTCStreamingStatus.SUCCESS })
      expect(await answer(service, connection, request.sessionIdentifier)).toEqual({
        sessionIdentifier: request.sessionIdentifier,
        status: WebRTCStreamingStatus.UNKNOWN_SESSION_IDENTIFIER,
      })
      expect(activeSessions(service)).toBe(1)
      expect(warn).toHaveBeenCalledTimes(1)
    })

    it('answers a solicit whose offer is cut at the delegate call bound only once its session\'s whole exit has resolved, its teardown included', async () => {
      const { engine, service } = harness()
      const connection = buildEmitterConnection()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const teardown = deferred<void>()
      engine.createOffer.mockReturnValueOnce(deferred<WebRTCOffer>().promise)
      engine.endSession.mockReturnValueOnce(teardown.promise)

      // The answer is recorded as it arrives rather than awaited. An answer that comes ahead of the exit fails an assertion instead of the row's timeout.
      const answers: WebRTCSolicitOfferResponse[] = []
      void solicit(service, connection).then((response) => {
        answers.push(response)
      })
      await vi.advanceTimersByTimeAsync(29999)
      await vi.advanceTimersByTimeAsync(1)

      expect(warn).toHaveBeenCalledTimes(1)
      expect(engine.endSession).toHaveBeenCalledOnce()
      expect(answers).toEqual([])

      teardown.resolve()
      await vi.advanceTimersByTimeAsync(0)

      expect(answers).toEqual([
        { status: WebRTCSolicitOfferStatus.ERROR },
      ])
    })

    it('cuts an end whose teardown does not settle at the delegate call bound with one warning and releases the queue', async () => {
      const { engine, service } = harness()
      const connection = buildEmitterConnection()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const sessionIdentifier = await connect(service, connection)
      engine.endSession.mockReturnValueOnce(deferred<void>().promise)

      // Each answer is recorded as it arrives rather than awaited: a wait the bound does not cut fails an assertion instead of the row's timeout.
      const answers: { end?: WebRTCSessionStatusResponse, solicit?: WebRTCSolicitOfferResponse } = {}
      void end(service, connection, sessionIdentifier).then((response) => {
        answers.end = response
      })
      void solicit(service, connection).then((response) => {
        answers.solicit = response
      })
      await vi.advanceTimersByTimeAsync(29999)

      expect(answers).toEqual({})
      expect(engine.createOffer).toHaveBeenCalledTimes(1)
      expect(warn).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1)

      expect(answers.end).toEqual({ sessionIdentifier, status: WebRTCStreamingStatus.SUCCESS })
      expect(engine.createOffer).toHaveBeenCalledTimes(2)
      expect(answers.solicit).toEqual({
        status: WebRTCSolicitOfferStatus.SUCCESS,
        sessionIdentifier: engine.createOffer.mock.calls[1][0].sessionIdentifier,
        sdpOffer: OFFER.sdpOffer,
        additionalCandidates: OFFER.additionalCandidates,
      })
      expect(warn.mock.calls).toEqual([
        [`The WebRTC engine did not settle endSession for WebRTC session ${sessionIdentifier} within 30 seconds, and the session ends without it.`],
      ])
    })

    it('ends an offered session whose answer has not arrived at the offer expiry with one warning, and never a connected one', async () => {
      const { engine, service } = harness()
      const connection = buildEmitterConnection()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const offered = sessionOf(await solicit(service, connection))
      const connected = await connect(service, connection)
      const [, [connectedRequest]] = engine.createOffer.mock.calls
      const changes = countChanges(service)

      await vi.advanceTimersByTimeAsync(59999)

      expect(warn).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1)

      expect(warn.mock.calls).toEqual([
        [`WebRTC session ${offered} had no answer to its offer accepted within 60 seconds. The session ends.`],
      ])
      expect(engine.endSession).toHaveBeenCalledExactlyOnceWith(offered, REPORTER)
      expect(changes).toEqual([])
      expect(activeSessions(service)).toBe(1)
      expect(connectedRequest.signal.aborted).toBe(false)

      await vi.advanceTimersByTimeAsync(10 * 60 * 1000)

      expect(warn).toHaveBeenCalledTimes(1)
      expect(engine.endSession).toHaveBeenCalledExactlyOnceWith(offered, REPORTER)
      expect(await reoffer(service, connection, connected)).toEqual({ sessionIdentifier: connected, status: WebRTCStreamingStatus.SUCCESS, sdpAnswer: SDP_ANSWER })
      expect(await answer(service, connection, offered)).toEqual({ sessionIdentifier: offered, status: WebRTCStreamingStatus.UNKNOWN_SESSION_IDENTIFIER })
    })

    it('ends a plain view whose asker closes during its offer as that offer settles, answering error and raising no problem, and keeps one whose opener '
      + 'closes after its response offered until its offer expires', async () => {
      const { problems, reporter } = problemsOf()
      const { engine, service } = harness({ reporter })
      const asker = buildEmitterConnection('IPv6', { paired: false })
      const other = buildEmitterConnection('IPv6', { paired: false })
      const solicitOffer = service.getCharacteristic(Characteristic.WebRTCSolicitOffer)
      const slow = deferred<WebRTCOffer>()

      engine.createOffer.mockReturnValueOnce(slow.promise)

      const soliciting = solicit(service, asker)

      await vi.advanceTimersByTimeAsync(0)

      const [[request]] = engine.createOffer.mock.calls

      asker.emit('closed')
      await vi.advanceTimersByTimeAsync(0)

      expect(engine.endSession).not.toHaveBeenCalled()
      expect(request.signal.aborted).toBe(false)

      slow.resolve({ ...OFFER })

      expect(await soliciting).toEqual({ status: WebRTCSolicitOfferStatus.ERROR })
      expect(engine.endSession).toHaveBeenCalledExactlyOnceWith(request.sessionIdentifier, reporter)
      expect(problems).toEqual([])
      expect(asker.listenerCount('closed')).toBe(0)
      await expect(solicitOffer.handleGetRequest(asker)).resolves.toBe('')
      expect(await answer(service, other, request.sessionIdentifier)).toEqual({
        sessionIdentifier: request.sessionIdentifier,
        status: WebRTCStreamingStatus.UNKNOWN_SESSION_IDENTIFIER,
      })

      const opener = buildEmitterConnection('IPv6', { paired: false })
      const offered = sessionOf(await solicit(service, opener))

      opener.emit('closed')
      await vi.advanceTimersByTimeAsync(59999)

      expect(opener.listenerCount('closed')).toBe(0)
      await expect(solicitOffer.handleGetRequest(opener)).resolves.toBe('')
      expect(engine.endSession).toHaveBeenCalledOnce()

      await vi.advanceTimersByTimeAsync(1)

      expect(engine.endSession).toHaveBeenLastCalledWith(offered, reporter)
      expect(problems).toEqual([
        expect.objectContaining({
          kind: 'view-failed',
          sentence: `WebRTC session ${offered} had no answer to its offer accepted within 60 seconds. The session ends.`,
          sessionIdentifier: offered,
        }),
      ])
    })

    it.each([
      {
        kind: 'view-failed',
        // An offered session whose answer never arrives, ended at the offer's expiry.
        raise: async ({ service }: Harness): Promise<string> => {
          const sessionIdentifier = sessionOf(await solicit(service, buildEmitterConnection()))

          await vi.advanceTimersByTimeAsync(60000)

          return sessionIdentifier
        },
        site: 'a session its offer\'s expiry ends',
      },
      {
        kind: 'library-failure',
        // An offer the engine never settles, cut at the delegate call bound.
        raise: async ({ engine, service }: Harness): Promise<string> => {
          engine.createOffer.mockReturnValueOnce(deferred<WebRTCOffer>().promise)

          const cut = solicit(service, buildEmitterConnection())

          await vi.advanceTimersByTimeAsync(30000)
          await cut

          return engine.createOffer.mock.calls[0][0].sessionIdentifier
        },
        site: 'an engine call cut at its bound',
      },
    ])('raises one problem of its kind at the level warning naming the sensor and the session for $site', async ({ kind, raise }) => {
      const { problems, reporter } = problemsOf()
      const sessionIdentifier = await raise(harness({ reporter }))

      // Each problem is read whole, its sentence's wording aside, and a field it gains or loses is read too.
      expect(problems).toEqual([
        {
          accessoryUUID: expect.any(String),
          kind,
          level: 'warning',
          sensorUUID: SENSOR_UUID.toLowerCase(),
          sentence: expect.any(String),
          sessionIdentifier,
        },
      ])
    })
  })

  describe('camera controller wiring', () => {
    const GLOBAL_KEY = 'cameraCapabilities:globalOperatingMode'
    const CAPABILITIES_KEY = 'cameraCapabilities:cameraCapabilities'
    // The HKSV3 recording management's keys, the last of the block's.
    const RECORDING_KEYS = [
      'cameraCapabilities:cameraBufferManagement',
      'cameraCapabilities:cameraKeyManagement',
      'cameraCapabilities:cameraClientCertificateManagement',
    ]
    const FIRST_SENSOR = videoSensor('A1B2C3D4-0000-4000-8000-000000000001')
    const FIRST_KEY = 'cameraCapabilities:webRTCStream:a1b2c3d4-0000-4000-8000-000000000001'
    const FIRST_MULTI_TIER_KEY = 'cameraCapabilities:multiTierStream:a1b2c3d4-0000-4000-8000-000000000001'
    const SECOND_SENSOR = videoSensor('B0000002-0000-4000-8000-000000000002', { intent: CameraSensorIntent.PACKAGE })
    const SECOND_KEY = 'cameraCapabilities:webRTCStream:b0000002-0000-4000-8000-000000000002'
    const SECOND_MULTI_TIER_KEY = 'cameraCapabilities:multiTierStream:b0000002-0000-4000-8000-000000000002'
    const REMOVED_SENSOR = {
      ...SECOND_SENSOR,
      uuid: 'C0000003-0000-4000-8000-000000000003',
    }
    const REMOVED_KEY = 'cameraCapabilities:webRTCStream:c0000003-0000-4000-8000-000000000003'

    // The cameras a row builds, removed after it. No session or policy listener outlives its row.
    const cameras: CameraController[] = []
    // The scripted calls every camera's own engine answers through, each of the engine's methods spied on its class, the spies restored after each row.
    let engine: ScriptedEngine

    beforeEach(() => {
      // The engine's class as the contract types it: each spy hands the scripted call every argument the management hands the engine.
      const contract: WebRTCStreamEngine = WebRTCEngine.prototype

      engine = scriptedEngine()
      vi.spyOn(contract, 'createOffer').mockImplementation(engine.createOffer)
      vi.spyOn(contract, 'acceptAnswer').mockImplementation(engine.acceptAnswer)
      vi.spyOn(contract, 'reoffer').mockImplementation(engine.reoffer)
      vi.spyOn(contract, 'updateReceiveKeys').mockImplementation(engine.updateReceiveKeys)
      vi.spyOn(contract, 'endSession').mockImplementation(engine.endSession)
    })

    afterEach(() => {
      for (const camera of cameras.splice(0)) {
        camera.handleControllerRemoved()
      }
    })

    // The options of a camera with the camera capabilities block over the given sensors and the webrtc member, which the camera's own engine serves,
    // recording from its camera buffer.
    function wiredOptions(
      sensors: readonly CameraVideoSensor[] = [FIRST_SENSOR, SECOND_SENSOR],
      streaming = idleStreaming(),
      webrtc: WebRTCStreamingOptions = {},
    ): CameraControllerOptions {
      return capabilitiesCameraOptions({
        videoSensors: [...sensors],
        streaming,
        webrtc,
      })
    }

    // A camera built from those options.
    function wiredCamera(...options: Parameters<typeof wiredOptions>): CameraController {
      const camera = new CameraController(wiredOptions(...options))

      cameras.push(camera)
      return camera
    }

    // The reporter of a camera's configuration, which each of its managements reports through and hands the engine, read before a removal makes the next.
    function reporterOf(camera: CameraController): CameraReporter {
      // @ts-expect-error: private access
      return camera.reporter
    }

    // A camera with the camera capabilities block over the first and second sensors and no webrtc member.
    function plainCamera(): CameraController {
      const camera = new CameraController(capabilitiesCameraOptions({
        videoSensors: [FIRST_SENSOR, SECOND_SENSOR],
        streaming: idleStreaming(),
      }))

      cameras.push(camera)
      return camera
    }

    // A wired camera's services, constructed and configured as a first run of the accessory configures them, and the camera handed a published context.
    function configured(camera: CameraController): CameraControllerServiceMap {
      const map = camera.constructServices()
      camera.configureServices()
      handPublishedContext(camera)

      return map
    }

    function webRTCServiceOf(map: CameraControllerServiceMap, key: string): CameraWebRTCStreamManagement {
      return map[key] as CameraWebRTCStreamManagement
    }

    function prefixedKeys(map: CameraControllerServiceMap): string[] {
      return Object.keys(map).filter(key => key.startsWith('cameraCapabilities:') && map[key] !== undefined)
    }

    // The block's services on an accessory in block order: the advertisement, the surface, each video sensor's multi-tier stream service, then each
    // sensor's WebRTC stream service, each in the camera's sensor order, by default the first sensor's first, a sensor's found by its lowercase UUID.
    function blockOf(accessory: Accessory, sensors: readonly CameraVideoSensor[] = [FIRST_SENSOR, SECOND_SENSOR]): Service[] {
      const sensorUUIDs = sensors.map(sensor => sensor.uuid.toLowerCase())

      return [
        accessory.getService(Service.CameraCapabilities)!,
        accessory.getService(Service.CameraGlobalOperatingMode)!,
        ...sensorUUIDs.map(sensorUUID => accessory.getServiceById(Service.CameraMultiTierRTPStreamManagement, sensorUUID)!),
        ...sensorUUIDs.map(sensorUUID => accessory.getServiceById(Service.CameraWebRTCStreamManagement, sensorUUID)!),
      ]
    }

    /* The numbers an accessory held that a camera with the block keeps when it adopts the accessory's services: every one but those of the legacy streams
     * and of the Speaker, which a camera with the block whose delegate takes no talkback builds none of, and those of the recording configuration's
     * characteristics, which it removes from a recording service a camera with the legacy recording options saved.
     */
    function keptBy(held: Record<string, number>): Record<string, number> {
      const configuration = [
        Characteristic.SupportedCameraRecordingConfiguration,
        Characteristic.SupportedVideoRecordingConfiguration,
        Characteristic.SupportedAudioRecordingConfiguration,
        Characteristic.SelectedCameraRecordingConfiguration,
      ].map(({ UUID }) => `${Service.CameraRecordingManagement.UUID}|${UUID}`)
      const removed = [Service.CameraRTPStreamManagement.UUID, Service.Speaker.UUID]

      return Object.fromEntries(Object.entries(held).filter(([id]) => !configuration.includes(id) && !removed.some(service => id.startsWith(service))))
    }

    // An accessory carrying the first camera, numbered, then restored carrying the second over the same cache: the numbers of the block the restore adds, in
    // block order, every number the first numbering held, and every number the restored accessory holds.
    function renumbered(first: CameraController, second: CameraController): { block: number[], held: Record<string, number>, numbers: Record<string, number> } {
      const cache = new IdentifierCache(NUMBERED_USERNAME)
      const saved = numberedAccessory(first, cache)
      const held = numbersOf(saved)
      const accessory = restoredAccessory(saved, second, cache)

      return {
        block: blockOf(accessory).map(service => service.iid!),
        held,
        numbers: numbersOf(accessory),
      }
    }

    // A video sensor's multi-tier and WebRTC stream services on an accessory, found by the sensor's lowercase UUID.
    function streamPairOf(accessory: Accessory, sensor: CameraVideoSensor): [Service, Service] {
      const sensorUUID = sensor.uuid.toLowerCase()

      return [
        accessory.getServiceById(Service.CameraMultiTierRTPStreamManagement, sensorUUID)!,
        accessory.getServiceById(Service.CameraWebRTCStreamManagement, sensorUUID)!,
      ]
    }

    // Each service's published links under its instance ID, undefined for a service that links none.
    function publishedLinks(accessory: Accessory): Record<number, number[] | undefined> {
      const links: Record<number, number[] | undefined> = {}

      for (const service of accessory.services) {
        links[service.iid!] = service.internalHAPRepresentation().linked
      }

      return links
    }

    // The links a numbered recording camera publishes: the recording service's to the data stream service and to each sensor, and, when the camera pairs
    // its stream services, each video sensor's multi-tier and WebRTC stream services' to each other. No other service links any.
    function expectedLinks(accessory: Accessory, paired: boolean): Record<number, number[] | undefined> {
      const links: Record<number, number[] | undefined> = {}

      for (const service of accessory.services) {
        links[service.iid!] = undefined
      }

      links[accessory.getService(Service.CameraRecordingManagement)!.iid!] = [
        accessory.getService(Service.DataStreamTransportManagement)!.iid!,
        accessory.getService(Service.MotionSensor)!.iid!,
        accessory.getService(Service.OccupancySensor)!.iid!,
      ]

      if (!paired) {
        return links
      }

      for (const sensor of [FIRST_SENSOR, SECOND_SENSOR]) {
        const [multiTier, webRTC] = streamPairOf(accessory, sensor)
        links[multiTier.iid!] = [webRTC.iid!]
        links[webRTC.iid!] = [multiTier.iid!]
      }

      return links
    }

    it('constructs one webrtc stream service per video sensor after the multi-tier keys, each with its own sensor\'s tiers, for a block without the '
      + 'webrtc member too, and none without the block', () => {
      // The second sensor's tiers are the fixture's at another bitrate, and each service is seen to advertise its own sensor's tiers.
      const second = {
        ...SECOND_SENSOR,
        tiers: SECOND_SENSOR.tiers.map(tier => ({ ...tier, bitrate: tier.bitrate - 100 })),
      }
      const map = wiredCamera([FIRST_SENSOR, second]).constructServices()

      expect(prefixedKeys(map)).toEqual([
        CAPABILITIES_KEY,
        GLOBAL_KEY,
        FIRST_MULTI_TIER_KEY,
        SECOND_MULTI_TIER_KEY,
        FIRST_KEY,
        SECOND_KEY,
        ...RECORDING_KEYS,
      ])

      for (const [key, sensor, tiers] of [
        [
          FIRST_KEY,
          FIRST_SENSOR,
          tierSetOf(FIRST_SENSOR),
        ],
        [
          SECOND_KEY,
          SECOND_SENSOR,
          tierSetOf(second),
        ],
      ] as const) {
        const service = webRTCServiceOf(map, key)
        const advertised = service.getCharacteristic(Characteristic.WebRTCSupportedVideoStreamTiers).value as string

        expect(service.UUID).toBe(Service.CameraWebRTCStreamManagement.UUID)
        expect(service.subtype).toBe(sensor.uuid.toLowerCase())
        expect(service.getCharacteristic(Characteristic.StreamingEnabled).value).toBe(true)
        expect(decodeSupportedVideoStreamTiers(advertised)).toEqual(tiers.videoStreamTiers)
      }

      const legacy = new CameraController(createCameraControllerOptions())
      cameras.push(legacy)

      expect(prefixedKeys(plainCamera().constructServices()).filter(key => key.startsWith('cameraCapabilities:webRTCStream:'))).toEqual([FIRST_KEY, SECOND_KEY])
      expect(prefixedKeys(legacy.constructServices())).toEqual([])
    })

    it('serves every sensor\'s webrtc sessions from the camera\'s one engine, each service held to the block\'s maxSessions', async () => {
      const camera = new CameraController(wiredOptions([FIRST_SENSOR, SECOND_SENSOR], idleStreaming(), { maxSessions: 7 }))
      cameras.push(camera)
      const map = configured(camera)
      const connection = buildEmitterConnection()

      for (const key of [FIRST_KEY, SECOND_KEY]) {
        const service = webRTCServiceOf(map, key)

        for (let opened = 0; opened < 7; opened++) {
          expect((await solicit(service, connection)).status).toBe(WebRTCSolicitOfferStatus.SUCCESS)
        }

        expect(await solicit(service, connection)).toEqual({ status: WebRTCSolicitOfferStatus.ERROR })
      }

      const engines = vi.mocked(WebRTCEngine.prototype.createOffer).mock.contexts

      expect(engines).toHaveLength(14)
      expect(engines[0]).toBeInstanceOf(WebRTCEngine)
      expect(new Set(engines).size).toBe(1)
    })

    it('refuses a webrtc member whose maxSessions is no integer from 1 to 255 at the constructor, in the management\'s sentence, and takes one below six '
      + 'with the specification\'s sentence as a debug line, which strict throws, each service held to it', async () => {
      const lines = captureDebug('HAP-NodeJS:Camera:Controller')
      const built = (maxSessions: number, strict?: boolean) => (): CameraController => new CameraController(capabilitiesCameraOptions({
        videoSensors: [FIRST_SENSOR],
        streaming: idleStreaming(),
        strict,
        webrtc: { maxSessions },
      }))
      const five = 'The WebRTC streaming holds at most 5 sessions per video sensor, but the specification requires at least six.'
      const one = 'The WebRTC streaming holds at most 1 session per video sensor, but the specification requires at least six.'

      for (const maxSessions of [0, 1.5, 256]) {
        for (const strict of [false, true]) {
          expect(built(maxSessions, strict)).toThrow(new TypeError('The WebRTC stream management takes a maxSessions that is an integer from 1 to 255, but '
            + `${maxSessions} is not one.`))
        }
      }

      expect(lines).toEqual([])
      expect(built(5, true)).toThrow(new TypeError(five))
      expect(lines).toEqual([])

      built(5)()

      expect(lines).toEqual([five])

      const camera = built(1)()
      cameras.push(camera)
      const service = webRTCServiceOf(configured(camera), FIRST_KEY)
      const connection = buildEmitterConnection()

      expect(lines).toEqual([five, one])
      expect((await solicit(service, connection)).status).toBe(WebRTCSolicitOfferStatus.SUCCESS)
      expect(await solicit(service, connection)).toEqual({ status: WebRTCSolicitOfferStatus.ERROR })

      built(6)()

      expect(lines).toEqual([five, one])
    })

    it('refuses a voice that is neither value at the engine\'s constructor and the controller\'s, in one sentence, and reads an absent one as automatic', () => {
      const endSession = async (): Promise<void> => undefined
      const speakerMuted = (): boolean => false
      const tierTable = (): undefined => undefined

      for (const voice of ['loud', 1, 'wideband']) {
        const sentence = `The WebRTC streaming takes a voice of 'automatic' or 'dependable', but ${voice} is neither.`
        const made = (): WebRTCEngine => new WebRTCEngine({
          endSession,
          speakerMuted,
          tierTable,
          voice: voice as WebRTCStreamingOptions['voice'],
        })
        const built = (): CameraController => new CameraController(wiredOptions([FIRST_SENSOR], idleStreaming(), {
          voice: voice as WebRTCStreamingOptions['voice'],
        }))

        expect(made).toThrow(TypeError)
        expect(made).toThrow(sentence)
        expect(built).toThrow(TypeError)
        expect(built).toThrow(sentence)
      }

      expect(new WebRTCEngine({ endSession, speakerMuted, tierTable }).voice).toBe('automatic')
    })

    it('hands the engine a controller builds the block\'s voice, automatic when the block names none', async () => {
      const connection = buildEmitterConnection()

      for (const [webrtc, voice] of [
        [
          { voice: 'dependable' },
          'dependable',
        ],
        [{}, 'automatic'],
      ] as const) {
        const map = configured(wiredCamera([FIRST_SENSOR], idleStreaming(), webrtc))

        vi.mocked(WebRTCEngine.prototype.createOffer).mockClear()
        await solicit(webRTCServiceOf(map, FIRST_KEY), connection)

        expect(vi.mocked(WebRTCEngine.prototype.createOffer).mock.contexts.map(context => (context as WebRTCEngine).voice)).toEqual([voice])
      }
    })

    it('exports the block\'s type and the persisted state\'s type from the package root, and neither the management, the delegate nor any wire type '
      + 'or constant set', () => {
      for (const name of [
        'WebRTCStreamManagement',
        'WebRTCSolicitOfferStatus',
        'WebRTCStreamingCommand',
        'WebRTCStreamingStatus',
        'WebRTCEngine',
      ]) {
        expect(name in hap).toBe(false)
      }

      // Each name below left the package's surface: naming it from the root is a type error, which the typecheck reads.
      type Removed = [
        // @ts-expect-error: not exported from the package root.
        hap.WebRTCStreamEngine,
        // @ts-expect-error: not exported from the package root.
        hap.WebRTCOfferRequest,
        // @ts-expect-error: not exported from the package root.
        hap.WebRTCOffer,
        // @ts-expect-error: not exported from the package root.
        hap.WebRTCAnswer,
        // @ts-expect-error: not exported from the package root.
        hap.WebRTCReoffer,
        // @ts-expect-error: not exported from the package root.
        hap.WebRTCReofferAnswer,
        // @ts-expect-error: not exported from the package root.
        hap.WebRTCReceiveKeysUpdate,
        // @ts-expect-error: not exported from the package root.
        hap.WebRTCStreamManagementOptions,
        // @ts-expect-error: not exported from the package root.
        hap.WebRTCStreamManagement,
        // @ts-expect-error: not exported from the package root.
        hap.SFrameKeyData,
        // @ts-expect-error: not exported from the package root.
        hap.SFrameKID,
        // @ts-expect-error: not exported from the package root.
        hap.WebRTCICECandidate,
        // @ts-expect-error: not exported from the package root.
        hap.WebRTCOfferOptions,
        // @ts-expect-error: not exported from the package root.
        hap.WebRTCProvideAnswerRequest,
        // @ts-expect-error: not exported from the package root.
        hap.WebRTCReofferRequest,
        // @ts-expect-error: not exported from the package root.
        hap.WebRTCReofferResponse,
        // @ts-expect-error: not exported from the package root.
        hap.WebRTCSessionStatusResponse,
        // @ts-expect-error: not exported from the package root.
        hap.WebRTCSolicitOfferRequest,
        // @ts-expect-error: not exported from the package root.
        hap.WebRTCSolicitOfferResponse,
        // @ts-expect-error: not exported from the package root.
        hap.WebRTCStreamingControlRequest,
        // @ts-expect-error: not exported from the package root.
        hap.WebRTCUpdateSessionRequest,
        // @ts-expect-error: not exported from the package root.
        hap.WebRTCSolicitOfferStatus,
        // @ts-expect-error: not exported from the package root.
        hap.WebRTCStreamingCommand,
        // @ts-expect-error: not exported from the package root.
        hap.WebRTCStreamingStatus,
      ]
      const removed: Removed | undefined = undefined
      const block: hap.WebRTCStreamingOptions = { maxSessions: 6 }

      expect(removed).toBeUndefined()
      expect(block).toEqual({ maxSessions: 6 })
    })

    it('exports the talkback payload type and the sensor entries\' types from the package root, and neither the wire\'s types nor its constant sets', () => {
      expect(hap.TALKBACK_PAYLOAD_TYPE).toBe(110)

      for (const name of [
        'CameraSensorType',
        'TieredAudioBitDepth',
        'TieredAudioCodecType',
        'TieredAudioSampleRate',
        'TieredVideoCodecType',
        'BufferActivity',
        'BufferEventCommandType',
        'BufferUploadCommandType',
        'BufferUploadStopAction',
        'CameraBufferEventType',
        'CMAFError',
        'RTPStreamingCommand',
        'RTPStreamingStatus',
        'SetupEndpointsStatus',
      ]) {
        expect(name in hap).toBe(false)
      }

      // Each name below left the package's surface: naming it from the root is a type error, which the typecheck reads.
      type Removed = [
        // @ts-expect-error: not exported from the package root.
        hap.BufferActivityCommandRequest,
        // @ts-expect-error: not exported from the package root.
        hap.BufferEventCommandRequest,
        // @ts-expect-error: not exported from the package root.
        hap.BufferEventCommandResponse,
        // @ts-expect-error: not exported from the package root.
        hap.BufferUploadCommandRequest,
        // @ts-expect-error: not exported from the package root.
        hap.BufferUploadCommandResponse,
        // @ts-expect-error: not exported from the package root.
        hap.CameraBufferEvent,
        // @ts-expect-error: not exported from the package root.
        hap.CameraRecordingPublishingPointPayload,
        // @ts-expect-error: not exported from the package root.
        hap.PublishingPointCertificate,
        // @ts-expect-error: not exported from the package root.
        hap.BufferActivity,
        // @ts-expect-error: not exported from the package root.
        hap.BufferEventCommandType,
        // @ts-expect-error: not exported from the package root.
        hap.BufferUploadCommandType,
        // @ts-expect-error: not exported from the package root.
        hap.BufferUploadStopAction,
        // @ts-expect-error: not exported from the package root.
        hap.CameraBufferEventType,
        // @ts-expect-error: not exported from the package root.
        hap.CMAFError,
        // @ts-expect-error: not exported from the package root.
        hap.CameraCapabilitiesPayload,
        // @ts-expect-error: not exported from the package root.
        hap.ContributingSensor,
        // @ts-expect-error: not exported from the package root.
        hap.ContributingSensorsPayload,
        // @ts-expect-error: not exported from the package root.
        hap.CameraClientCertificateRequest,
        // @ts-expect-error: not exported from the package root.
        hap.CameraClientCertificateStatusPayload,
        // @ts-expect-error: not exported from the package root.
        hap.CameraClientCSRRequest,
        // @ts-expect-error: not exported from the package root.
        hap.CameraClientCSRResponse,
        // @ts-expect-error: not exported from the package root.
        hap.CameraKeyIDPayload,
        // @ts-expect-error: not exported from the package root.
        hap.CameraKeyPayload,
        // @ts-expect-error: not exported from the package root.
        hap.RTPStreamingControlRequest,
        // @ts-expect-error: not exported from the package root.
        hap.RTPStreamingControlResponse,
        // @ts-expect-error: not exported from the package root.
        hap.RTPStreamingCommand,
        // @ts-expect-error: not exported from the package root.
        hap.RTPStreamingStatus,
        // @ts-expect-error: not exported from the package root.
        hap.SetupEndpointsAddress,
        // @ts-expect-error: not exported from the package root.
        hap.SetupEndpointsRequest,
        // @ts-expect-error: not exported from the package root.
        hap.SetupEndpointsResponse,
        // @ts-expect-error: not exported from the package root.
        hap.SRTPParameters,
        // @ts-expect-error: not exported from the package root.
        hap.SetupEndpointsStatus,
        // @ts-expect-error: not exported from the package root.
        hap.CameraZonesPayload,
        // @ts-expect-error: not exported from the package root.
        hap.SensorConfiguration,
        // @ts-expect-error: not exported from the package root.
        hap.CameraVideoStreamCapabilities,
        // @ts-expect-error: not exported from the package root.
        hap.AudioStreamTier,
        // @ts-expect-error: not exported from the package root.
        hap.VideoStreamTier,
        // @ts-expect-error: not exported from the package root.
        hap.SupportedAudioStreamTiersPayload,
        // @ts-expect-error: not exported from the package root.
        hap.SupportedVideoStreamTiersPayload,
        // @ts-expect-error: not exported from the package root.
        hap.SensorStreamTiers,
        // @ts-expect-error: not exported from the package root.
        hap.MotionZonesOptions,
        // @ts-expect-error: not exported from the package root.
        hap.MotionZonesDelegate,
        // @ts-expect-error: not exported from the package root.
        hap.CameraRecordingTier,
      ]
      const removed: Removed | undefined = undefined
      const use: hap.CameraTierUse = 'both'
      const options: hap.CameraVideoTierOptions = {
        bitrate: 768,
        frameRate: 30,
        height: 720,
        id: 2,
        quality: hap.CameraVideoQuality.MEDIUM,
        width: 1280,
      }
      const tier: hap.CameraVideoTier = { ...options, use }
      const audio: hap.CameraAudioTier = { bitrate: 24 }
      const dimensions: hap.SensorDimensions = { height: 720, width: 1280 }
      const sensor: hap.CameraVideoSensor = {
        audio,
        dimensions,
        intent: hap.CameraSensorIntent.MAIN,
        tiers: [tier],
        uuid: 'a1b2c3d4-0000-4000-8000-000000000001',
      }
      // The zones a sensor's motionZones function is handed keep their types on the root.
      const vertex: hap.CameraZoneVertex = [1280, 720]
      const polygon: hap.CameraZonePolygon = {
        identifier: 'a1b2c3d4-0000-4000-8000-000000000002',
        vertices: [
          [0, 0],
          vertex,
          [0, 720],
        ],
      }
      const zone: hap.CameraZoneData = {
        method: hap.CameraZoneApplicationMethod.NORMAL,
        polygons: [polygon],
      }
      // The handles a plugin registers what it makes on are types alone, and the root holds no value of their names.
      const scope: hap.ResourceScope | undefined = undefined
      const talker: hap.Talker | undefined = undefined

      expect(removed).toBeUndefined()
      expect(sensor.tiers).toEqual([tier])
      expect(zone.polygons).toEqual([polygon])
      expect([scope, talker]).toEqual([undefined, undefined])
      expect(['ResourceScope' in hap, 'Talker' in hap]).toEqual([false, false])
    })

    it('exports neither the sensor registry\'s persisted state, the recording management\'s capabilities, the change reason\'s enum nor the 64-bit TLV helpers '
      + 'from the package root, and keeps the persisted state types the documentation names, the change reason\'s union, the released TLV helpers and every '
      + 'name Homebridge reads', () => {
      for (const name of [
        'OperatingModeChangeReason',
        'readBigUInt64LE',
        'writeBigUInt64LE',
        'readVariableBigUIntLE',
        'writeVariableBigUIntLE',
      ]) {
        expect(name in hap).toBe(false)
      }

      for (const name of [
        'decode',
        'decodeList',
        'decodeWithLists',
        'encode',
        'readUInt16',
        'readUInt32',
        'readUInt64LE',
        'readVariableUIntLE',
        'writeFloat32LE',
        'writeUInt16',
        'writeUInt32',
        'writeVariableUIntLE',
      ]) {
        expect(name in hap).toBe(true)
      }

      // Each name below left the package's surface: naming it from the root is a type error, which the typecheck reads. A helper is named through its
      // typeof, since a function's name is no type and would be refused whether or not the root offered it.
      type Removed = [
        // @ts-expect-error: not exported from the package root.
        hap.SensorRegistryState,
        // @ts-expect-error: not exported from the package root.
        hap.RecordingManagementCapabilities,
        // @ts-expect-error: not exported from the package root.
        hap.OperatingModeChangeReason,
        // @ts-expect-error: not exported from the package root.
        typeof hap.readBigUInt64LE,
        // @ts-expect-error: not exported from the package root.
        typeof hap.writeBigUInt64LE,
        // @ts-expect-error: not exported from the package root.
        typeof hap.readVariableBigUIntLE,
        // @ts-expect-error: not exported from the package root.
        typeof hap.writeVariableBigUIntLE,
      ]
      // Homebridge hands plugins the whole module and names the enums read below as values, with their values, and the controllers, their options, the
      // delegates and the recording's stored state as types. The named forms of the options, the persisted state types the documented members name, the
      // change reason's union and the TLV module's type stay on the root beside them.
      type Kept = [
        hap.CameraController,
        hap.DoorbellController,
        hap.CameraControllerOptions,
        hap.CameraControllerLegacyOptions,
        hap.CameraControllerCapabilitiesOptions,
        hap.CameraCapabilitiesOptions,
        hap.CameraSensorOptions,
        hap.CameraRecordingDelegate,
        hap.CameraStreamingDelegate,
        hap.RecordingManagementState,
        hap.MotionZonesManagementState,
        hap.MultiTierStreamManagementState,
        hap.OperatingModeState,
        hap.WebRTCStreamManagementState,
        hap.CameraChangeReason,
        hap.TLVEncodable,
      ]
      const removed: Removed | undefined = undefined
      const kept: Kept | undefined = undefined

      expect([removed, kept]).toEqual([undefined, undefined])
      expect({ ...hap.ResourceRequestReason }).toEqual({
        0: 'PERIODIC',
        1: 'EVENT',
        EVENT: 1,
        PERIODIC: 0,
      })
      expect(['cameraProblemsChannel' in hap, 'onCameraProblem' in hap]).toEqual([true, true])
      expect({ ...hap.CameraControllerEvents }).toEqual({
        LIVE_VIEW_BITRATE_REQUEST: 'live-view-bitrate-request',
        LIVE_VIEW_ENDED: 'live-view-ended',
        LIVE_VIEW_LOSS: 'live-view-loss',
        LIVE_VIEW_STARTED: 'live-view-started',
        LIVE_VIEW_TIER_CHANGE: 'live-view-tier-change',
        MICROPHONE_PROPERTIES_CHANGED: 'microphone-change',
        OPERATING_MODE_CHANGED: 'operating-mode-change',
        RECORDING_ENDED: 'recording-ended',
        RECORDING_STARTED: 'recording-started',
        SNAPSHOT_REFUSED: 'snapshot-refused',
        SPEAKER_PROPERTIES_CHANGED: 'speaker-change',
        STREAMING_ENABLED_CHANGED: 'streaming-enabled-change',
      })
    })

    it('exports each constant set a plugin states from the package root as an object of its names and values alone', () => {
      expect({ ...hap.CameraSensorIntent }).toEqual({
        UNKNOWN: 0,
        MAIN: 1,
        PACKAGE: 2,
        GENERIC: 255,
      })
      expect({ ...hap.CameraVideoQuality }).toEqual({
        HIGHEST: 1,
        HIGH: 2,
        MEDIUM: 3,
        LOW: 4,
      })
      expect({ ...hap.CameraZoneApplicationMethod }).toEqual({ NORMAL: 1, INVERTED: 2 })
    })

    it('loads werift for a camera with the block at its configure, with or without the webrtc member, one load for the process, and never for a camera '
      + 'without the block', async () => {
      const preload = vi.spyOn(WebRTCEngine.prototype, 'preload')
      const legacy = new CameraController(createCameraControllerOptions())
      cameras.push(legacy)

      configured(legacy)

      expect(preload).not.toHaveBeenCalled()

      for (const camera of [
        plainCamera(),
        wiredCamera(),
      ]) {
        preload.mockClear()
        configured(camera)

        expect(preload).toHaveBeenCalled()
      }

      expect(loadWerift()).toBe(loadWerift())
      await expect(loadWerift()).resolves.toHaveProperty('RTCPeerConnection')
    })

    it('adopts a saved webrtc service with its streaming enabled, creates a missing one, and deletes a removed sensor\'s, keeping every key for a block '
      + 'without the webrtc member and Camera Capabilities\' alone without the block', () => {
      const saved = savedMapOf(wiredCamera([FIRST_SENSOR, REMOVED_SENSOR]))
      const adopted = saved[FIRST_KEY]!
      adopted.updateCharacteristic(Characteristic.StreamingEnabled, false)

      const restored = wiredCamera().initWithServices(saved)!

      expect(restored).toBe(saved)
      expect(restored[FIRST_KEY]).toBe(adopted)
      expect(adopted.getCharacteristic(Characteristic.StreamingEnabled).value).toBe(false)
      expect(restored[SECOND_KEY]!.UUID).toBe(Service.CameraWebRTCStreamManagement.UUID)
      expect(restored[REMOVED_KEY]).toBeUndefined()
      expect(prefixedKeys(restored)).toEqual([
        CAPABILITIES_KEY,
        GLOBAL_KEY,
        FIRST_MULTI_TIER_KEY,
        SECOND_MULTI_TIER_KEY,
        FIRST_KEY,
        SECOND_KEY,
        ...RECORDING_KEYS,
      ])

      const kept = savedMapOf(wiredCamera())
      const keys = prefixedKeys(kept)

      expect(plainCamera().initWithServices(kept)).toBeUndefined()
      expect(prefixedKeys(kept)).toEqual(keys)

      const legacy = new CameraController(createCameraControllerOptions())
      cameras.push(legacy)

      expect(prefixedKeys(legacy.initWithServices(savedMapOf(wiredCamera()))!)).toEqual([CAPABILITIES_KEY])
    })

    it('numbers a first publish\'s block in block order below every other service but the accessory information', () => {
      const accessory = numberedAccessory(wiredCamera())
      const block = blockOf(accessory)
      const numbers = block.map(service => service.iid!)
      const others = accessory.services
        .filter(service => !block.includes(service) && service.UUID !== Service.AccessoryInformation.UUID)
        .map(service => service.iid!)

      expect(numbers).toEqual(numbers.toSorted((left, right) => left - right))
      expect(others).not.toEqual([])
      expect(Math.max(...numbers)).toBeLessThan(Math.min(...others))
    })

    it('numbers the block in block order and keys each sensor\'s services in the plugin\'s order for a camera given its package sensor first', () => {
      const numbers = blockOf(numberedAccessory(wiredCamera([SECOND_SENSOR, FIRST_SENSOR])), [SECOND_SENSOR, FIRST_SENSOR]).map(service => service.iid!)

      expect(numbers).toEqual(numbers.toSorted((left, right) => left - right))
      expect(prefixedKeys(savedMapOf(wiredCamera([SECOND_SENSOR, FIRST_SENSOR])))).toEqual([
        CAPABILITIES_KEY,
        GLOBAL_KEY,
        SECOND_MULTI_TIER_KEY,
        FIRST_MULTI_TIER_KEY,
        SECOND_KEY,
        FIRST_KEY,
        ...RECORDING_KEYS,
      ])
    })

    it('numbers the block a restore adds in block order above every number the accessory held, each of which it keeps but its legacy streams\', its '
      + 'Speaker\'s and its recording configuration\'s', () => {
      const plain = new CameraController(createCameraControllerOptions())
      cameras.push(plain)
      const { block, held, numbers } = renumbered(plain, wiredCamera())

      expect(block).toEqual(block.toSorted((left, right) => left - right))
      expect(Math.min(...block)).toBeGreaterThan(Math.max(...Object.values(held)))
      expect(numbers).toMatchObject(keptBy(held))
    })

    it('numbers the block a doorbell\'s restore adds in block order above every number the accessory held, each of which it keeps but its legacy '
      + 'streams\', its Speaker\'s and its recording configuration\'s', () => {
      const plain = new DoorbellController(createCameraControllerOptions())
      const wired = new DoorbellController(wiredOptions())
      cameras.push(plain, wired)
      const { block, held, numbers } = renumbered(plain, wired)

      expect(block).toEqual(block.toSorted((left, right) => left - right))
      expect(Math.min(...block)).toBeGreaterThan(Math.max(...Object.values(held)))
      expect(numbers).toMatchObject(keptBy(held))
    })

    it('gains each sensor\'s webrtc service above every number the accessory held at a restore of a camera saved with the block and no webrtc service',
      () => {
        // The camera as a run that built no WebRTC stream service saved it: its accessory numbered without those services, which means the cache holds no number
        // for them, and its saved map holds no key for them.
        const cache = new IdentifierCache(NUMBERED_USERNAME)
        const saved = new Accessory('Camera', NUMBERED_ACCESSORY_UUID)
        saved.configureController(plainCamera())

        for (const service of saved.services.filter(candidate => candidate.UUID === Service.CameraWebRTCStreamManagement.UUID)) {
          saved.removeService(service)
        }

        saved._assignIDs(cache)

        const held = numbersOf(saved)
        const accessory = restoredAccessory(saved, plainCamera(), cache)
        const gained = [FIRST_SENSOR, SECOND_SENSOR].map(sensor => accessory.getServiceById(Service.CameraWebRTCStreamManagement, sensor.uuid.toLowerCase()))

        expect(gained.map(service => service?.subtype)).toEqual([FIRST_SENSOR, SECOND_SENSOR].map(sensor => sensor.uuid.toLowerCase()))
        expect(Math.min(...gained.map(service => service!.iid!))).toBeGreaterThan(Math.max(...Object.values(held)))
        expect(numbersOf(accessory)).toMatchObject(held)
        expect(publishedLinks(accessory)).toEqual(expectedLinks(accessory, true))
      })

    it('leaves a saved map whose block keys stand last as it was saved at a restore that changes nothing', () => {
      const built = savedMapOf(wiredCamera())
      const block = prefixedKeys(built)
      const saved: CameraControllerServiceMap = Object.fromEntries([
        ...Object.entries(built).filter(([key]) => !block.includes(key)),
        ...Object.entries(built).filter(([key]) => block.includes(key)),
      ])
      const order = Object.keys(saved)

      expect(block).not.toEqual([])
      expect(wiredCamera().initWithServices(saved)).toBeUndefined()
      expect(Object.keys(saved)).toEqual(order)
    })

    it('leads a constructed map with the block and keeps the keys of the plugin\'s own motion sensor and of the Speaker a delegate without talkback has '
      + 'none of, the keys whose value is undefined', () => {
      const camera = new CameraController({
        ...wiredOptions(),
        sensors: {
          motion: new Service.MotionSensor('', ''),
          occupancy: true,
        },
      })
      cameras.push(camera)
      const map = camera.constructServices()

      expect(Object.keys(map)).toEqual([
        CAPABILITIES_KEY,
        GLOBAL_KEY,
        FIRST_MULTI_TIER_KEY,
        SECOND_MULTI_TIER_KEY,
        FIRST_KEY,
        SECOND_KEY,
        ...RECORDING_KEYS,
        'microphone',
        'speaker',
        'motionService',
        'occupancyService',
        'cameraEventRecordingManagement',
        'cameraOperatingMode',
        'dataStreamTransportManagement',
      ])
      expect(Object.keys(map).filter(key => map[key] === undefined)).toEqual(['speaker', 'motionService'])
    })

    it('links each video sensor\'s multi-tier and webrtc stream services to each other beside the recording service\'s links, and nothing else', () => {
      const accessory = numberedAccessory(wiredCamera())

      expect(publishedLinks(accessory)).toEqual(expectedLinks(accessory, true))
    })

    it('links each sensor\'s stream services to each other once at a restore, of a camera saved with its pair unlinked as well', () => {
      const linked = numberedAccessory(wiredCamera())
      const unlinked = numberedAccessory(wiredCamera())

      for (const sensor of [FIRST_SENSOR, SECOND_SENSOR]) {
        const [multiTier, webRTC] = streamPairOf(unlinked, sensor)
        multiTier.removeLinkedService(webRTC)
        webRTC.removeLinkedService(multiTier)
      }

      expect(publishedLinks(unlinked)).toEqual(expectedLinks(unlinked, false))

      for (const saved of [linked, unlinked]) {
        const accessory = restoredAccessory(saved, wiredCamera())

        expect(publishedLinks(accessory)).toEqual(expectedLinks(accessory, true))
      }
    })

    it('links each sensor\'s stream services for a block without the webrtc member and none without the block, and a restore without the block that '
      + 'sweeps every webrtc service leaves no link to it', () => {
      // A camera without the block, made for each numbering.
      const legacy = (): CameraController => {
        const camera = new CameraController(createCameraControllerOptions())

        cameras.push(camera)
        return camera
      }
      const plain = numberedAccessory(plainCamera())
      const unpaired = numberedAccessory(legacy())
      const swept = restoredAccessory(numberedAccessory(wiredCamera()), legacy())

      expect(publishedLinks(plain)).toEqual(expectedLinks(plain, true))
      expect(swept.getService(Service.CameraWebRTCStreamManagement)).toBeUndefined()

      for (const accessory of [unpaired, swept]) {
        const iids = accessory.services.map(service => service.iid)

        expect(publishedLinks(accessory)).toEqual(expectedLinks(accessory, false))
        expect(accessory.services.flatMap(service => service.internalHAPRepresentation().linked ?? []).filter(iid => !iids.includes(iid))).toEqual([])
        expect(accessory.services.flatMap(service => service.linkedServices).filter(linked => !accessory.services.includes(linked))).toEqual([])
      }
    })

    it('serializes and restores each sensor\'s webrtc slice, carries a removed sensor\'s and a record without the member, and drops it at a reset', () => {
      const FIRST_SLICE = FIRST_SENSOR.uuid.toLowerCase()
      const SECOND_SLICE = SECOND_SENSOR.uuid.toLowerCase()

      expect(wiredCamera().serialize()!.webRTCStreamManagements).toBeUndefined()

      const camera = wiredCamera()
      configured(camera)

      expect(camera.serialize()!.webRTCStreamManagements).toEqual({
        [FIRST_SLICE]: { streamingEnabled: true },
        [SECOND_SLICE]: { streamingEnabled: true },
      })

      const restored = wiredCamera([FIRST_SENSOR])
      const map = configured(restored)
      restored.deserialize({
        streamManagements: [],
        webRTCStreamManagements: {
          [FIRST_SLICE]: { streamingEnabled: false },
          [SECOND_SLICE]: { streamingEnabled: false },
        },
      })

      expect(webRTCServiceOf(map, FIRST_KEY).getCharacteristic(Characteristic.StreamingEnabled).value).toBe(false)
      expect(restored.serialize()!.webRTCStreamManagements).toEqual({
        [FIRST_SLICE]: { streamingEnabled: false },
        [SECOND_SLICE]: { streamingEnabled: false },
      })

      restored.handleFactoryReset()

      expect(restored.serialize()!.webRTCStreamManagements).toEqual({
        [FIRST_SLICE]: { streamingEnabled: true },
      })

      const plain = new CameraController(createCameraControllerOptions())
      cameras.push(plain)
      const record = {
        [SECOND_SLICE]: { streamingEnabled: false },
      }
      plain.deserialize({
        streamManagements: [],
        webRTCStreamManagements: record,
      })

      expect(plain.serialize()!.webRTCStreamManagements).toEqual(record)

      plain.handleFactoryReset()

      expect(plain.serialize()!.webRTCStreamManagements).toBeUndefined()

      // A record or a slice that is no plain object, and a slice whose value is no boolean, restore nothing and throw nothing.
      for (const webRTCStreamManagements of [
        [],
        { [FIRST_SLICE]: null },
        {
          [FIRST_SLICE]: { streamingEnabled: 'false' },
        },
      ]) {
        expect(() => restored.deserialize({
          streamManagements: [],
          webRTCStreamManagements: webRTCStreamManagements as unknown as Record<string, { streamingEnabled: boolean }>,
        })).not.toThrow()
      }

      expect(webRTCServiceOf(map, FIRST_KEY).getCharacteristic(Characteristic.StreamingEnabled).value).toBe(true)
      expect(restored.serialize()!.webRTCStreamManagements).toEqual({
        [FIRST_SLICE]: { streamingEnabled: true },
      })
    })

    it('ends every webrtc session and releases every answer at camera off, and one service\'s alone at its own streaming enabled, apart from multi-tier', async () => {
      const camera = wiredCamera()
      const map = configured(camera)
      const reporter = reporterOf(camera)
      const first = webRTCServiceOf(map, FIRST_KEY)
      const second = webRTCServiceOf(map, SECOND_KEY)
      const global = map[GLOBAL_KEY]!
      const connection = buildEmitterConnection()
      const other = buildEmitterConnection()
      const streamingControl = first.getCharacteristic(Characteristic.WebRTCStreamingControl)
      const firstSessions = [
        await connect(first, connection),
        sessionOf(await solicit(first, connection)),
      ]
      const secondSessions = [await connect(second, connection)]

      // The other connection ends its own session. It holds that End's answer with no session left.
      const ended = sessionOf(await solicit(first, other))
      firstSessions.push(ended)
      await end(first, other, ended)

      await expect(streamingControl.handleGetRequest(other)).resolves.not.toBe('')

      global.addCharacteristic(Characteristic.ManuallyDisabled)
      engine.endSession.mockClear()
      global.updateCharacteristic(Characteristic.ManuallyDisabled, 1)
      await settle()

      expect(engine.endSession).toHaveBeenCalledTimes(3)
      for (const sessionIdentifier of [firstSessions[0], firstSessions[1], secondSessions[0]]) {
        expect(engine.endSession).toHaveBeenCalledWith(sessionIdentifier, reporter)
      }
      expect(activeSessions(first)).toBe(0)
      expect(activeSessions(second)).toBe(0)
      await expect(streamingControl.handleGetRequest(other)).resolves.toBe('')
      expect(await solicit(first, connection)).toEqual({ status: WebRTCSolicitOfferStatus.PRIVACY_MODE_ACTIVE })

      global.updateCharacteristic(Characteristic.ManuallyDisabled, 0)
      const reopened = await connect(first, connection)
      firstSessions.push(reopened)
      engine.endSession.mockClear()
      global.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)
      await settle()

      expect(engine.endSession).toHaveBeenCalledExactlyOnceWith(reopened, reporter)
      expect(activeSessions(first)).toBe(0)
      expect(await solicit(second, connection)).toEqual({ status: WebRTCSolicitOfferStatus.PRIVACY_MODE_ACTIVE })

      global.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.ON)
      const firstSession = await connect(first, connection)
      const secondSession = await connect(second, connection)
      firstSessions.push(firstSession)
      secondSessions.push(secondSession)
      engine.endSession.mockClear()
      first.updateCharacteristic(Characteristic.StreamingEnabled, false)
      await settle()

      expect(engine.endSession).toHaveBeenCalledExactlyOnceWith(firstSession, reporter)
      expect(await reoffer(second, connection, secondSession)).toEqual({
        sessionIdentifier: secondSession,
        status: WebRTCStreamingStatus.SUCCESS,
        sdpAnswer: SDP_ANSWER,
      })

      // Each service's Streaming Enabled gates its own family alone: the WebRTC service's off leaves the multi-tier Status Active true, and the multi-tier
      // service's off leaves the WebRTC session live.
      expect(map[FIRST_MULTI_TIER_KEY]!.getCharacteristic(Characteristic.StatusActive).value).toBe(true)

      first.updateCharacteristic(Characteristic.StreamingEnabled, true)
      const live = await connect(first, connection)
      firstSessions.push(live)
      map[FIRST_MULTI_TIER_KEY]!.updateCharacteristic(Characteristic.StreamingEnabled, false)
      await settle()

      expect(await reoffer(first, connection, live)).toEqual({ sessionIdentifier: live, status: WebRTCStreamingStatus.SUCCESS, sdpAnswer: SDP_ANSWER })

      // Each service's offer requests name its own sensor, in lowercase.
      const sessions = firstSessions.concat(secondSessions)

      for (const [{ sensorUUID, sessionIdentifier }] of engine.createOffer.mock.calls) {
        expect(sessions).toContain(sessionIdentifier)
        expect(sensorUUID).toBe(firstSessions.includes(sessionIdentifier)
          ? FIRST_SENSOR.uuid.toLowerCase()
          : SECOND_SENSOR.uuid.toLowerCase())
      }
    })

    it('fails a solicit offer of a camera whose source is away with the communication failure, and answers one switched off, or whose service\'s '
      + 'streaming enabled is off, with privacy mode active, its source away or not', async () => {
      const camera = wiredCamera()
      const map = configured(camera)
      const first = webRTCServiceOf(map, FIRST_KEY)
      const global = map[GLOBAL_KEY]!
      const connection = buildEmitterConnection()
      const answers: WebRTCSolicitOfferStatus[] = []
      const answered = async (): Promise<void> => {
        answers.push((await solicit(first, connection)).status)
      }

      camera.updateSourceState('away')
      await expect(solicit(first, connection)).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      global.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)
      await answered()
      camera.updateSourceState('available')
      await answered()
      global.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.ON)
      first.updateCharacteristic(Characteristic.StreamingEnabled, false)
      await answered()
      camera.updateSourceState('away')
      await answered()
      first.updateCharacteristic(Characteristic.StreamingEnabled, true)
      camera.updateSourceState('available')
      await answered()

      expect(answers).toEqual([
        WebRTCSolicitOfferStatus.PRIVACY_MODE_ACTIVE,
        WebRTCSolicitOfferStatus.PRIVACY_MODE_ACTIVE,
        WebRTCSolicitOfferStatus.PRIVACY_MODE_ACTIVE,
        WebRTCSolicitOfferStatus.PRIVACY_MODE_ACTIVE,
        WebRTCSolicitOfferStatus.SUCCESS,
      ])
      expect(engine.createOffer).toHaveBeenCalledOnce()
    })

    it('ends every webrtc session and releases every answer before the state-change delegate hears camera off', async () => {
      const camera = wiredCamera()
      const map = configured(camera)
      const first = webRTCServiceOf(map, FIRST_KEY)
      const second = webRTCServiceOf(map, SECOND_KEY)
      const global = map[GLOBAL_KEY]!
      const connection = buildEmitterConnection()
      const other = buildEmitterConnection()
      const sessions = [await connect(first, connection), await connect(second, connection)]
      await end(first, other, sessionOf(await solicit(first, other)))
      global.addCharacteristic(Characteristic.ManuallyDisabled)
      engine.endSession.mockClear()

      // A held answer is read when the read starts. The promise each call takes records the answer at that call.
      const calls: { ended: string[], held: Promise<unknown> }[] = []
      camera.setupStateChangeDelegate(() => {
        calls.push({
          ended: engine.endSession.mock.calls.map(([sessionIdentifier]) => sessionIdentifier),
          held: first.getCharacteristic(Characteristic.WebRTCStreamingControl).handleGetRequest(other),
        })
      })

      global.updateCharacteristic(Characteristic.ManuallyDisabled, 1)

      expect(calls.length).toBeGreaterThan(0)
      expect([...calls[0].ended].sort()).toEqual([...sessions].sort())
      await expect(calls[0].held).resolves.toBe('')
    })

    it('ends a session on the first sensor\'s webrtc service at the camera\'s factory reset and restores the second\'s streaming enabled', async () => {
      const camera = wiredCamera()
      const map = configured(camera)
      const first = webRTCServiceOf(map, FIRST_KEY)
      const second = webRTCServiceOf(map, SECOND_KEY)
      const connection = buildEmitterConnection()
      const sessionIdentifier = await connect(first, connection)
      await second.getCharacteristic(Characteristic.StreamingEnabled).handleSetRequest(false, connection)

      // @ts-expect-error: private access
      expect(camera.operatingMode.statusActive(SECOND_KEY)).toBe(false)

      camera.handleFactoryReset()
      await settle()

      expect(engine.endSession).toHaveBeenCalledExactlyOnceWith(sessionIdentifier, reporterOf(camera))
      expect(second.getCharacteristic(Characteristic.StreamingEnabled).value).toBe(true)
      expect((await solicit(second, connection)).status).toBe(WebRTCSolicitOfferStatus.SUCCESS)
    })

    it('ends a plain view whose opener closed after its response as its camera is handed a context reading not published, and another at the camera\'s '
      + 'factory reset, the reset an unpairing runs', async () => {
      const camera = wiredCamera()
      const map = configured(camera)
      const first = webRTCServiceOf(map, FIRST_KEY)
      const opener = buildEmitterConnection('IPv6', { paired: false })
      const unpublished = sessionOf(await solicit(first, opener))

      opener.emit('closed')
      await settle()

      expect(engine.endSession).not.toHaveBeenCalled()

      camera.handleAccessoryContext({
        accessoryInformation: new Service.AccessoryInformation() as AccessoryInformation,
        accessoryUUID: NUMBERED_ACCESSORY_UUID,
        published: false,
        username: undefined,
      })
      await settle()

      expect(engine.endSession).toHaveBeenCalledExactlyOnceWith(unpublished, reporterOf(camera))

      handPublishedContext(camera)

      const next = buildEmitterConnection('IPv6', { paired: false })
      const reset = sessionOf(await solicit(first, next))

      next.emit('closed')
      await settle()

      expect(engine.endSession).toHaveBeenCalledOnce()

      camera.handleFactoryReset()
      await settle()

      expect(engine.endSession).toHaveBeenLastCalledWith(reset, reporterOf(camera))
      expect(engine.endSession).toHaveBeenCalledTimes(2)
    })

    it('emits a streaming enabled change naming its sensor and views from away for a write, a restore and a reset, each before the state-change delegate '
      + 'saves it', async () => {
      const camera = wiredCamera()
      const map = configured(camera)
      const changes: StreamingEnabledChange[] = []
      const order: string[] = []
      camera.on(CameraControllerEvents.STREAMING_ENABLED_CHANGED, (change) => {
        if (change.where === 'away') {
          changes.push(change)
          order.push('event')
        }
      })
      camera.setupStateChangeDelegate(() => order.push('saved'))

      await map[SECOND_KEY]!.getCharacteristic(Characteristic.StreamingEnabled).handleSetRequest(false, buildEmitterConnection())
      camera.deserialize({
        streamManagements: [],
        webRTCStreamManagements: {
          [FIRST_SENSOR.uuid.toLowerCase()]: { streamingEnabled: false },
        },
      })
      camera.handleFactoryReset()

      expect(changes).toEqual([
        {
          reason: 'write',
          sensorUUID: SECOND_SENSOR.uuid.toLowerCase(),
          value: false,
          where: 'away',
        },
        {
          reason: 'restore',
          sensorUUID: FIRST_SENSOR.uuid.toLowerCase(),
          value: false,
          where: 'away',
        },
        {
          reason: 'reset',
          sensorUUID: FIRST_SENSOR.uuid.toLowerCase(),
          value: true,
          where: 'away',
        },
        {
          reason: 'reset',
          sensorUUID: SECOND_SENSOR.uuid.toLowerCase(),
          value: true,
          where: 'away',
        },
      ])

      // The delegate saves the camera right after each event, for the same change.
      const events = order.flatMap((entry, index) => entry === 'event'
        ? [index]
        : [])

      expect(events).toHaveLength(4)
      for (const index of events) {
        expect(order[index + 1]).toBe('saved')
      }
    })

    it('ends a webrtc session at a force-stop of its identifier and ignores an identifier no session holds', async () => {
      const camera = wiredCamera()
      const first = webRTCServiceOf(configured(camera), FIRST_KEY)
      const connection = buildEmitterConnection()
      const sessionIdentifier = await connect(first, connection)

      expect(() => camera.forceStopStreamingSession(UNKNOWN_SESSION)).not.toThrow()
      await settle()

      expect(engine.endSession).not.toHaveBeenCalled()

      camera.forceStopStreamingSession(sessionIdentifier)
      await settle()

      expect(engine.endSession).toHaveBeenCalledExactlyOnceWith(sessionIdentifier, reporterOf(camera))
      expect(await end(first, connection, sessionIdentifier)).toEqual({ sessionIdentifier, status: WebRTCStreamingStatus.UNKNOWN_SESSION_IDENTIFIER })
    })

    it('ends every webrtc session, destroys each management and leaves no camera listener at a reset and a removal, the second run throwing nothing', async () => {
      const camera = wiredCamera()
      const map = configured(camera)
      const first = webRTCServiceOf(map, FIRST_KEY)
      const second = webRTCServiceOf(map, SECOND_KEY)
      const connection = buildEmitterConnection()
      const sessions = [
        await connect(first, connection),
        sessionOf(await solicit(second, connection)),
      ]
      const reporter = reporterOf(camera)

      camera.handleFactoryReset()
      camera.handleControllerRemoved()

      expect(() => {
        camera.handleFactoryReset()
        camera.handleControllerRemoved()
      }).not.toThrow()
      await settle()

      expect(engine.endSession).toHaveBeenCalledTimes(2)
      for (const sessionIdentifier of sessions) {
        expect(engine.endSession).toHaveBeenCalledWith(sessionIdentifier, reporter)
      }
      expect(await solicit(first, connection)).toEqual({ status: WebRTCSolicitOfferStatus.ERROR })
      expect(engine.createOffer).toHaveBeenCalledTimes(2)

      // Each characteristic keeps only its service's own change listener.
      for (const service of [first, second]) {
        for (const characteristic of service.characteristics) {
          expect(characteristic.listenerCount(CharacteristicEventTypes.CHANGE)).toBe(1)
        }
      }
      expect(camera.serialize()!.webRTCStreamManagements).toBeUndefined()
    })

    it('holds a tier table for each video sensor while configured and none once removed: its engine reaches none', () => {
      const camera = wiredCamera()

      // Every tier table a camera reaches through its own plain values: its fields and the maps, arrays and plain objects they hold.
      const tierTablesOf = (): TierTable[] => {
        const tables = new Set<TierTable>()
        const seen = new Set<unknown>()
        const pending: unknown[] = [camera]
        const owned = [
          Array.prototype,
          CameraController.prototype,
          Map.prototype,
          Object.prototype,
        ]

        while (pending.length > 0) {
          const value = pending.pop()

          if (value instanceof TierTable) {
            tables.add(value)
          } else if ((typeof value === 'object') && (value !== null) && !seen.has(value) && owned.includes(Object.getPrototypeOf(value) as object)) {
            seen.add(value)
            pending.push(...(value instanceof Map
              ? value.values()
              : Object.values(value)))
          }
        }

        return [...tables]
      }

      configured(camera)

      expect(tierTablesOf().map(({ sensorUUID }) => sensorUUID).toSorted()).toEqual([FIRST_SENSOR, SECOND_SENSOR].map(sensor => sensor.uuid.toLowerCase()))

      camera.handleControllerRemoved()

      expect(tierTablesOf()).toEqual([])
    })

    it('hands the state-change delegate to every webrtc management, which is how each one\'s streaming enabled saves the camera', async () => {
      const camera = wiredCamera()
      const map = configured(camera)
      const saves = vi.fn()
      camera.setupStateChangeDelegate(saves)

      await map[FIRST_KEY]!.getCharacteristic(Characteristic.StreamingEnabled).handleSetRequest(false, buildEmitterConnection())
      await map[SECOND_KEY]!.getCharacteristic(Characteristic.StreamingEnabled).handleSetRequest(false, buildEmitterConnection())

      expect(saves).toHaveBeenCalledTimes(2)

      camera.setupStateChangeDelegate(undefined)
      map[SECOND_KEY]!.updateCharacteristic(Characteristic.StreamingEnabled, true)

      expect(saves).toHaveBeenCalledTimes(2)
    })

    it('tells of a view from away once as its answer is accepted and once as its count falls, naming no tier, though its media never connects', async () => {
      const camera = wiredCamera()
      const first = webRTCServiceOf(configured(camera), FIRST_KEY)
      const connection = buildEmitterConnection()
      const events: (readonly [string, CameraLiveView, unknown])[] = []
      // Each event is kept with Number of Active Sessions as it stands when the event is told.
      const kept = (kind: string): ((view: CameraLiveView) => void) => (view) => {
        const count = activeSessions(first)

        events.push([kind, view, count])
      }
      camera.on(CameraControllerEvents.LIVE_VIEW_STARTED, kept('started'))
      camera.on(CameraControllerEvents.LIVE_VIEW_ENDED, kept('ended'))

      // A session whose offer is never answered is no view.
      const offered = sessionOf(await solicit(first, connection))

      expect(await end(first, connection, offered)).toEqual({ sessionIdentifier: offered, status: WebRTCStreamingStatus.SUCCESS })
      expect(events).toEqual([])

      // Every engine call is scripted, and no media of the session ever connects.
      const sessionIdentifier = await connect(first, connection)
      const view: CameraLiveView = {
        sensorUUID: FIRST_SENSOR.uuid.toLowerCase(),
        sessionIdentifier,
        where: 'away',
      }

      expect(events).toStrictEqual([
        ['started', view, 1],
      ])
      expect(await end(first, connection, sessionIdentifier)).toEqual({ sessionIdentifier, status: WebRTCStreamingStatus.SUCCESS })
      expect(events).toStrictEqual([
        ['started', view, 1],
        ['ended', view, 0],
      ])
    })

    it('tells a removed camera\'s listeners of the end of each view from away in the removal\'s own turn, before the controller drops them', async () => {
      const camera = wiredCamera()
      const first = webRTCServiceOf(configured(camera), FIRST_KEY)
      const connection = buildEmitterConnection()
      const sessionIdentifier = await connect(first, connection)
      const ended = vi.fn<(view: CameraLiveView) => void>()
      const reporter = reporterOf(camera)
      camera.on(CameraControllerEvents.LIVE_VIEW_ENDED, ended)

      camera.handleControllerRemoved()

      expect(ended.mock.calls).toStrictEqual([
        [
          {
            sensorUUID: FIRST_SENSOR.uuid.toLowerCase(),
            sessionIdentifier,
            where: 'away',
          },
        ],
      ])
      expect(camera.listenerCount(CameraControllerEvents.LIVE_VIEW_ENDED)).toBe(0)

      await settle()

      expect(ended).toHaveBeenCalledOnce()
      expect(engine.endSession).toHaveBeenCalledExactlyOnceWith(sessionIdentifier, reporter)
    })

    it('tells the running camera\'s listeners of the end of a view from away inside a replacement on its published accessory, before the call returns',
      async () => {
        const camera = wiredCamera()
        const accessory = new Accessory('Camera', uuid.generate('webrtc stream management replaced camera'))
        const log: unknown[] = []

        accessory.configureController(camera)
        onTestFinished(async () => {
          await accessory.destroy()
        })
        await accessory.publish({
          advertiser: MDNSAdvertiser.BONJOUR,
          category: Categories.CAMERA,
          pincode: '031-45-154',
          username: NUMBERED_USERNAME,
        })

        const first = accessory.getServiceById(Service.CameraWebRTCStreamManagement, FIRST_SENSOR.uuid.toLowerCase()) as CameraWebRTCStreamManagement
        const sessionIdentifier = await connect(first, buildEmitterConnection())
        const reporter = reporterOf(camera)

        camera.on(CameraControllerEvents.LIVE_VIEW_ENDED, view => void log.push(view))
        log.push('call')
        accessory.replaceController(camera, wiredCamera())
        log.push('returned')

        expect(log).toStrictEqual([
          'call',
          {
            sensorUUID: FIRST_SENSOR.uuid.toLowerCase(),
            sessionIdentifier,
            where: 'away',
          },
          'returned',
        ])

        await settle()

        expect(engine.endSession).toHaveBeenCalledExactlyOnceWith(sessionIdentifier, reporter)
      })
  })
})
