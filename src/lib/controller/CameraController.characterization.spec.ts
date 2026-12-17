import type { DataStreamConnection } from '../datastream/index.js'
import type { HAPConnection } from '../util/eventedhttp.js'
import type { CameraControllerLegacyOptions, CameraControllerOptions, CameraControllerServiceMap, CameraControllerState, PrepareStreamCallback } from './index.js'

import { Buffer } from 'node:buffer'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  buildMockConnection,
  buildSetupEndpointsTlv,
  capabilitiesCameraOptions,
  createCameraControllerOptions,
  FIRST_VIDEO_SENSOR,
  idleStreaming,
  MOCK_IMAGE,
  MockDelegate,
  mockRecordingOptions,
  mockStreamingOptions,
  savedMapOf,
} from '../../test-utils/cameraFixtures.js'
import { settle } from '../../test-utils/settle.js'
import { Accessory } from '../Accessory.js'
import { decodeSetupEndpointsResponse, SetupEndpointsStatus } from '../camera/capabilities/setupEndpoints.js'
import { GlobalOperatingMode } from '../camera/GlobalOperatingMode.js'
import { CMAFRecordingManagement } from '../camera/recording/CMAFRecordingManagement.js'
import { Characteristic, CharacteristicEventTypes } from '../Characteristic.js'
import { HDSProtocolSpecificErrorReason, HDSStatus, Protocols, Topics } from '../datastream/index.js'
import { HAPStatus } from '../HAPServer.js'
import { ControllerStorage } from '../model/ControllerStorage.js'
import { Service } from '../Service.js'
import { HapStatusError } from '../util/hapStatusError.js'
import * as uuid from '../util/uuid.js'
import { CameraController, DoorbellController } from './index.js'

import '../definitions/index.js'

const SETUP_ENDPOINTS_ERROR = 'AgEC'
const SELECTED_CONFIGURATION = 'AR0BBKAPAAACCAEAAAAAAAAAAwsBAQACBgEEoA8AAAIkAQEAAhIBAQECAQIDBNAHAAAEBKAPAAADCwECsAQCAkAGAwEYAxQBAQACDwEBAQIBAAMBAwQEQAAAAA=='

// END_SESSION is a SelectedRTPStreamConfiguration write that ends the session SESSION_ID names.
const SESSION_ID = '22222222-2222-2222-2222-222222222222'
const END_SESSION = 'ARUBECIiIiIiIiIiIiIiIiIiIiICAQA='

function legacyOptions(overrides: Partial<CameraControllerLegacyOptions> = {}): CameraControllerLegacyOptions {
  return {
    ...createCameraControllerOptions(),
    ...overrides,
  }
}

function configured(options: CameraControllerOptions = legacyOptions()): CameraController {
  const controller = new CameraController(options)
  controller.constructServices()
  controller.configureServices()
  return controller
}

function fakeConnection(): DataStreamConnection & { sendResponse: ReturnType<typeof vi.fn> } {
  return {
    remoteAddress: 'test',
    sendResponse: vi.fn(),
  } as unknown as DataStreamConnection & { sendResponse: ReturnType<typeof vi.fn> }
}

const OPEN_MESSAGE = {
  streamId: 1,
  type: 'ipcamera.recording',
  target: 'controller',
  reason: 'test',
}

function openRecording(controller: CameraController): ReturnType<typeof vi.fn> {
  const connection = fakeConnection()
  // @ts-expect-error: private access
  controller.recordingManagement!.handleDataSendOpen(connection, 7, OPEN_MESSAGE)
  return connection.sendResponse
}

function refusal(status: HDSProtocolSpecificErrorReason): unknown[] {
  return [
    Protocols.DATA_SEND,
    Topics.OPEN,
    7,
    HDSStatus.PROTOCOL_SPECIFIC_ERROR,
    { status },
  ]
}

// What a restart restores for recording active: the state serialize writes, read back into a camera that restores it.
function restartedRecordingActive(controller: CameraController): unknown {
  const restarted = configured()
  restarted.deserialize(controller.serialize()!)
  return restarted.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value
}

// A camera whose cached recording service reads Active on, adopted by the reconcile with no stored record restored over it.
function adoptedActiveCamera(delegate: MockDelegate): CameraController {
  const saved = savedMapOf(new CameraController(legacyOptions()))
  saved.cameraEventRecordingManagement!.getCharacteristic(Characteristic.Active).value = Characteristic.Active.ACTIVE
  const camera = new CameraController(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
  camera.initWithServices(saved)
  camera.configureServices()
  return camera
}

// The layout an older library saves once it has restored the operating-mode slice: the legacy fields, recording active dropped because it holds it undefined.
function legacyLayoutWithoutRecordingActive(camera: CameraController): CameraControllerState {
  return {
    streamManagements: [],
    recordingManagement: {
      configurationHash: camera.serialize()!.recordingManagement!.configurationHash,
      selectedConfiguration: SELECTED_CONFIGURATION,
      recordingAudioActive: false,
      eventSnapshotsActive: true,
      homeKitCameraActive: true,
      periodicSnapshotsActive: true,
    },
  }
}

// Opens a recording the camera lets through, then acknowledges its end as the hub does. The stream closes and frees the camera for the next open.
async function recordAndAcknowledge(controller: CameraController): Promise<void> {
  const connection = {
    remoteAddress: 'test',
    on: vi.fn(),
    removeListener: vi.fn(),
    addProtocolHandler: vi.fn().mockReturnValue(true),
    removeProtocolHandler: vi.fn(),
    sendResponse: vi.fn(),
    sendEvent: vi.fn(() => true),
  }
  // @ts-expect-error: private access
  controller.recordingManagement!.handleDataSendOpen(connection, 7, OPEN_MESSAGE)
  await settle()
  connection.addProtocolHandler.mock.calls[0][1].eventHandler[Topics.ACK]({ streamId: OPEN_MESSAGE.streamId, endOfStream: true })
}

// The delegate answers each stream preparation at once with its ports, SSRCs, keys and salts. A Setup Endpoints write on a camera's stream holds an answer.
function answerPreparations(): void {
  vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(((_request: unknown, callback: PrepareStreamCallback) => {
    callback(undefined, {
      video: {
        port: 51010,
        ssrc: 0x0A0B0C0D,
        srtp_key: Buffer.alloc(16, 0xA1),
        srtp_salt: Buffer.alloc(14, 0xB1),
      },
      audio: {
        port: 51012,
        ssrc: 0x0E0F1011,
        srtp_key: Buffer.alloc(16, 0xC1),
        srtp_salt: Buffer.alloc(14, 0xD1),
      },
    })
  }) as () => void)
}

// A delegate handler that is async and rejects, as a plugin's async implementation of a handler the contract types as returning nothing does. It stays a plain
// function, because a Vitest mock observes the promise its implementation returns, which means it takes the rejection a plugin would leave unhandled.
function rejectsWith(message: string): () => Promise<never> {
  return async () => {
    throw new Error(message)
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('camera controller characterization', () => {
  describe('restore path', () => {
    it('adopts every saved key and reports no change', () => {
      const saved = savedMapOf(new CameraController(legacyOptions()))
      const copy = { ...saved }
      const camera = new CameraController(legacyOptions())

      expect(camera.initWithServices(saved)).toBeUndefined()

      camera.configureServices()
      camera.setMicrophoneMuted(true)
      camera.setSpeakerMuted(true)

      expect(saved).toEqual(copy)
      expect(camera.streamManagements[0].getService()).toBe(copy.streamManagement0)
      expect(camera.streamManagements[1].getService()).toBe(copy.streamManagement1)
      expect(camera.recordingManagement!.recordingManagementService).toBe(copy.cameraEventRecordingManagement)
      expect(camera.motionService).toBe(copy.motionService)
      expect(camera.occupancyService).toBe(copy.occupancyService)
      expect(copy.microphone!.getCharacteristic(Characteristic.Mute).value).toBe(true)
      expect(copy.speaker!.getCharacteristic(Characteristic.Mute).value).toBe(true)
    })

    it('creates and inserts a stream service the saved map lacks', () => {
      const saved = savedMapOf(new CameraController(legacyOptions({ cameraStreamCount: 1 })))

      expect(new CameraController(legacyOptions({ cameraStreamCount: 2 })).initWithServices(saved)).toBe(saved)
      expect(saved.streamManagement1!.subtype).toBe('1')
    })

    it('deletes a saved stream service past the stream count', () => {
      const saved = savedMapOf(new CameraController(legacyOptions({ cameraStreamCount: 3 })))

      expect(new CameraController(legacyOptions({ cameraStreamCount: 2 })).initWithServices(saved)).toBe(saved)
      expect(saved).not.toHaveProperty('streamManagement2')
    })

    it('deletes every saved stream at or past the stream count whatever gap the saved indexes leave, with a count of one and with none', () => {
      // A legacy camera's saved map holding the streams 0 and 2, the stream 1 between them missing.
      const gapped = (): CameraControllerServiceMap => {
        const saved = savedMapOf(new CameraController(legacyOptions({ cameraStreamCount: 3 })))
        delete saved.streamManagement1

        return saved
      }
      const streamKeys = (map: CameraControllerServiceMap): string[] => Object.keys(map).filter(key => key.startsWith('streamManagement'))
      const one = gapped()
      const first = one.streamManagement0

      expect(new CameraController(legacyOptions({ cameraStreamCount: 1 })).initWithServices(one)).toBe(one)
      expect(streamKeys(one)).toEqual(['streamManagement0'])
      expect(one.streamManagement0).toBe(first)

      // A camera with the camera capabilities block runs no legacy stream.
      const none = gapped()
      const block = new CameraController(capabilitiesCameraOptions({
        videoSensors: [FIRST_VIDEO_SENSOR],
        streaming: idleStreaming(),
      }))

      expect(block.initWithServices(none)).toBe(none)
      expect(streamKeys(none)).toEqual([])

      block.handleControllerRemoved()
    })

    it('creates the microphone and speaker when audio arrives and deletes them when it goes', () => {
      const silent = {
        ...mockStreamingOptions,
        audio: undefined,
      }
      const saved = savedMapOf(new CameraController(legacyOptions({ streamingOptions: silent })))

      expect(new CameraController(legacyOptions()).initWithServices(saved)).toBe(saved)
      expect(saved.microphone!.getCharacteristic(Characteristic.Volume).value).toBe(100)
      expect(saved.speaker).toBeInstanceOf(Service.Speaker)

      expect(new CameraController(legacyOptions({ streamingOptions: silent })).initWithServices(saved)).toBe(saved)
      expect(saved).not.toHaveProperty('microphone')
      expect(saved).not.toHaveProperty('speaker')
    })

    it('inserts each service a saved map lacks in the order of the reconcile', () => {
      const saved: CameraControllerServiceMap = {}

      expect(new CameraController(legacyOptions()).initWithServices(saved)).toBe(saved)
      expect(Object.keys(saved)).toEqual([
        'streamManagement0',
        'streamManagement1',
        'microphone',
        'speaker',
        'cameraEventRecordingManagement',
        'cameraOperatingMode',
        'dataStreamTransportManagement',
        'motionService',
        'occupancyService',
      ])
    })

    it('deletes the microphone and speaker when it restores in legacy mode', () => {
      const saved = savedMapOf(new CameraController(legacyOptions()))

      expect(new CameraController(legacyOptions(), true).initWithServices(saved)).toBe(saved)
      expect(saved).not.toHaveProperty('microphone')
      expect(saved).not.toHaveProperty('speaker')
    })

    it('rebuilds every recording service when one is missing', () => {
      const saved = savedMapOf(new CameraController(legacyOptions()))
      const recordingService = saved.cameraEventRecordingManagement
      delete saved.dataStreamTransportManagement

      expect(new CameraController(legacyOptions()).initWithServices(saved)).toBe(saved)
      expect(saved.cameraEventRecordingManagement).not.toBe(recordingService)
      expect(saved.dataStreamTransportManagement).toBeDefined()
    })

    it('deletes the recording services when recording goes', () => {
      const saved = savedMapOf(new CameraController(legacyOptions()))

      expect(new CameraController(legacyOptions({ recording: undefined })).initWithServices(saved)).toBe(saved)
      expect(saved).not.toHaveProperty('cameraEventRecordingManagement')
      expect(saved).not.toHaveProperty('cameraOperatingMode')
      expect(saved).not.toHaveProperty('dataStreamTransportManagement')
    })

    it('deletes every recording service of a camera with the block restored with recording false, those under the block\'s keys by the sweep, and '
      + 'builds each again for a restore that records', () => {
      const keys = [
        'cameraEventRecordingManagement',
        'cameraOperatingMode',
        'dataStreamTransportManagement',
        ...CMAFRecordingManagement.SERVICE_KEY_ORDER,
      ]
      const block = (recording?: false): CameraController => new CameraController(capabilitiesCameraOptions({
        recording,
        streaming: idleStreaming(),
        videoSensors: [FIRST_VIDEO_SENSOR],
      }))
      const recorder = block()
      const saved = savedMapOf(recorder)
      const kept = Object.keys(saved).filter(key => !keys.includes(key))
      const off = block(false)
      const again = block()

      expect(keys.filter(key => saved[key] !== undefined)).toEqual(keys)
      expect(off.initWithServices(saved)).toBe(saved)
      expect(Object.keys(saved).filter(key => keys.includes(key))).toEqual([])
      expect(Object.keys(saved)).toEqual(kept)
      expect(again.initWithServices(saved)).toBe(saved)
      expect(keys.filter(key => saved[key] !== undefined)).toEqual(keys)

      for (const camera of [recorder, off, again]) {
        camera.handleControllerRemoved()
      }
    })

    it('creates a boolean sensor the saved map lacks and inserts it under its key, which the restored accessory then holds', () => {
      const saved = savedMapOf(new CameraController(legacyOptions({ sensors: undefined })))
      const camera = new CameraController(legacyOptions())

      expect(camera.initWithServices(saved)).toBe(saved)
      expect(saved.motionService).toBe(camera.motionService)
      expect(saved.occupancyService).toBe(camera.occupancyService)
      expect(camera.motionService!.getCharacteristic(Characteristic.StatusActive).value).toBe(true)
      expect(camera.recordingManagement!.recordingManagementService.linkedServices).toContain(camera.motionService)
      expect(camera.recordingManagement!.recordingManagementService.linkedServices).toContain(camera.occupancyService)

      // A cached accessory whose camera ran with no sensors gains the sensors its camera creates at the restore.
      const first = new Accessory('Camera', uuid.generate('camera-characterization-created-sensor'))
      first.configureController(new CameraController(legacyOptions({ sensors: undefined })))
      const restored = Accessory.deserialize(Accessory.serialize(first))
      const sensing = new CameraController(legacyOptions())
      restored.configureController(sensing)

      expect(restored.services).toContain(sensing.motionService)
      expect(restored.services).toContain(sensing.occupancyService)
    })

    it('unlinks and deletes a saved sensor an external service replaces', () => {
      const saved = savedMapOf(new CameraController(legacyOptions()))
      const savedMotion = saved.motionService
      const external = new Service.MotionSensor('External', 'external')
      const camera = new CameraController(legacyOptions({
        sensors: { motion: external, occupancy: true },
      }))

      expect(camera.initWithServices(saved)).toBe(saved)
      expect(saved).not.toHaveProperty('motionService')
      expect(camera.motionService).toBe(external)
      expect(camera.recordingManagement!.recordingManagementService.linkedServices).toContain(external)
      expect(camera.recordingManagement!.recordingManagementService.linkedServices).not.toContain(savedMotion)
    })

    it('deletes a saved sensor its option leaves out', () => {
      const saved = savedMapOf(new CameraController(legacyOptions()))
      const savedMotion = saved.motionService
      const savedOccupancy = saved.occupancyService
      const camera = new CameraController(legacyOptions({
        sensors: { motion: true },
      }))

      expect(camera.initWithServices(saved)).toBe(saved)
      expect(saved).not.toHaveProperty('occupancyService')
      expect(saved.motionService).toBe(savedMotion)
      expect(camera.motionService).toBe(savedMotion)
      expect(camera.recordingManagement!.recordingManagementService.linkedServices).not.toContain(savedOccupancy)
    })

    it('deletes a doorbell key on a camera and keeps a key it does not know', () => {
      const saved = savedMapOf(new CameraController(legacyOptions()))
      const other = new Service.Switch('Other', 'other')
      saved.doorbell = new Service.Doorbell('Doorbell', '')
      saved.someOtherKey = other

      expect(new CameraController(legacyOptions()).initWithServices(saved)).toBe(saved)
      expect(saved).not.toHaveProperty('doorbell')
      expect(saved.someOtherKey).toBe(other)
    })
  })

  describe('doorbell restore', () => {
    it('adopts a saved doorbell and marks it primary', () => {
      const saved = savedMapOf(new DoorbellController(legacyOptions()))
      const savedDoorbell = saved.doorbell
      const doorbell = new DoorbellController(legacyOptions())

      expect(doorbell.initWithServices(saved)).toBeUndefined()
      expect(saved.doorbell).toBe(savedDoorbell)
      expect(savedDoorbell!.isPrimaryService).toBe(true)
      // @ts-expect-error: private access
      expect(doorbell.recordingManagement!.eventTriggerOptions).toBe(3)
    })

    it('creates and inserts a doorbell a camera map lacks', () => {
      const saved = savedMapOf(new CameraController(legacyOptions()))

      expect(new DoorbellController(legacyOptions()).initWithServices(saved)).toBe(saved)
      expect(saved.doorbell).toBeInstanceOf(Service.Doorbell)
    })

    it('deletes a saved doorbell an external service replaces', () => {
      const saved = savedMapOf(new DoorbellController(legacyOptions()))
      const external = new Service.Doorbell('External', 'external')
      const doorbell = new DoorbellController({
        ...legacyOptions(),
        externalDoorbellService: external,
      })

      expect(doorbell.initWithServices(saved)).toBe(saved)
      expect(saved).not.toHaveProperty('doorbell')
      expect(external.isPrimaryService).toBe(true)
    })
  })

  describe('operating-mode gates', () => {
    it('refuses a stream\'s reads and writes while its active flag is off', async () => {
      const camera = configured()
      const stream = camera.streamManagements[0]
      const connection = buildMockConnection()
      answerPreparations()
      stream.selectedConfiguration = 'selected'
      await stream.service.getCharacteristic(Characteristic.SetupEndpoints).handleSetRequest(buildSetupEndpointsTlv(), connection)
      stream.service.updateCharacteristic(Characteristic.Active, false)

      await expect(stream.service.getCharacteristic(Characteristic.SelectedRTPStreamConfiguration).handleGetRequest())
        .rejects
        .toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
      await expect(stream.service.getCharacteristic(Characteristic.SetupEndpoints).handleGetRequest(connection))
        .rejects
        .toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
      await expect(stream.service.getCharacteristic(Characteristic.SetupEndpoints).handleGetRequest())
        .rejects
        .toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
      await expect(stream.service.getCharacteristic(Characteristic.SelectedRTPStreamConfiguration).handleSetRequest('AAAA'))
        .rejects
        .toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
      await expect(stream.service.getCharacteristic(Characteristic.SetupEndpoints).handleSetRequest('AAAA', {} as HAPConnection))
        .rejects
        .toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
    })

    it('refuses every stream\'s reads and writes while the camera is off, and answers its reads once the camera is back on', async () => {
      const camera = configured()
      const operatingMode = camera.recordingManagement!.operatingModeService

      for (const stream of camera.streamManagements) {
        const selected = stream.service.getCharacteristic(Characteristic.SelectedRTPStreamConfiguration)
        const setupEndpoints = stream.service.getCharacteristic(Characteristic.SetupEndpoints)
        stream.selectedConfiguration = 'selected'
        operatingMode.updateCharacteristic(Characteristic.HomeKitCameraActive, false)

        await expect(selected.handleGetRequest()).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
        await expect(setupEndpoints.handleGetRequest()).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
        await expect(setupEndpoints.handleSetRequest('AAAA', {} as HAPConnection)).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)

        operatingMode.updateCharacteristic(Characteristic.HomeKitCameraActive, true)

        await expect(selected.handleGetRequest()).resolves.toBe('selected')
        await expect(setupEndpoints.handleGetRequest()).resolves.toBe(SETUP_ENDPOINTS_ERROR)
      }
    })

    it('releases a stream\'s held answer when the camera turns off: its writer is refused then and reads an error once the camera is back on', async () => {
      const camera = configured()
      const setupEndpoints = camera.streamManagements[0].service.getCharacteristic(Characteristic.SetupEndpoints)
      const operatingMode = camera.recordingManagement!.operatingModeService
      const connection = buildMockConnection()
      answerPreparations()
      await setupEndpoints.handleSetRequest(buildSetupEndpointsTlv(), connection)

      expect(decodeSetupEndpointsResponse(await setupEndpoints.handleGetRequest(connection) as string).status).toBe(SetupEndpointsStatus.SUCCESS)

      operatingMode.updateCharacteristic(Characteristic.HomeKitCameraActive, false)

      await expect(setupEndpoints.handleGetRequest(connection)).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)

      operatingMode.updateCharacteristic(Characteristic.HomeKitCameraActive, true)

      await expect(setupEndpoints.handleGetRequest(connection)).resolves.toBe(SETUP_ENDPOINTS_ERROR)
    })

    it('serves a stream and parses its write on a camera without recording', async () => {
      const camera = configured(legacyOptions({ recording: undefined }))
      const stream = camera.streamManagements[0]
      stream.selectedConfiguration = 'selected'

      await expect(stream.service.getCharacteristic(Characteristic.SelectedRTPStreamConfiguration).handleGetRequest()).resolves.toBe('selected')
      await expect(stream.service.getCharacteristic(Characteristic.SetupEndpoints).handleSetRequest('AAAA', {} as HAPConnection))
        .rejects
        .toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
    })

    it('serves a snapshot while one stream of two is on', async () => {
      const camera = configured()
      camera.streamManagements[0].service.updateCharacteristic(Characteristic.Active, false)

      await expect(camera.handleSnapshotRequest(100, 100, 'test')).resolves.toBeDefined()
    })

    it('refuses a recording open in the order of its checks', async () => {
      const camera = configured()
      const recording = camera.recordingManagement!
      const connection = fakeConnection()

      // @ts-expect-error: private access
      recording.handleDataSendOpen(connection, 7, { ...OPEN_MESSAGE, target: 'accessory' })
      expect(connection.sendResponse).toHaveBeenLastCalledWith(...refusal(HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE))

      expect(openRecording(camera)).toHaveBeenLastCalledWith(...refusal(HDSProtocolSpecificErrorReason.NOT_ALLOWED))

      recording.recordingManagementService.getCharacteristic(Characteristic.Active).setValue(true)
      await settle()
      recording.operatingModeService.updateCharacteristic(Characteristic.HomeKitCameraActive, false)
      expect(openRecording(camera)).toHaveBeenLastCalledWith(...refusal(HDSProtocolSpecificErrorReason.NOT_ALLOWED))

      recording.operatingModeService.updateCharacteristic(Characteristic.HomeKitCameraActive, true)
      const busy = {
        connection: { remoteAddress: 'other' },
        streamId: 2,
      }
      // @ts-expect-error: private access
      recording.recordingStreams.set(undefined, busy)
      expect(openRecording(camera)).toHaveBeenLastCalledWith(...refusal(HDSProtocolSpecificErrorReason.BUSY))

      // @ts-expect-error: private access
      recording.recordingStreams.delete(undefined)
      expect(openRecording(camera)).toHaveBeenLastCalledWith(...refusal(HDSProtocolSpecificErrorReason.INVALID_CONFIGURATION))
    })
  })

  describe('legacy snapshots', () => {
    const SLOW = '[test] The image snapshot handler for the given accessory is slow to respond! See https://homebridge.io/w/JtMGR for more info.'
    const SILENT = '[test] The image snapshot handler for the given accessory didn\'t respond at all! See https://homebridge.io/w/JtMGR for more info.'

    afterEach(() => {
      vi.useRealTimers()
    })

    // A legacy camera whose streaming delegate answers each snapshot request as the row's handler does.
    function answering(handler: MockDelegate['handleSnapshotRequest']): CameraController {
      const delegate = new MockDelegate()

      vi.spyOn(delegate, 'handleSnapshotRequest').mockImplementation(handler)

      return configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
    }

    it('warns of a handler that never answers at 8 seconds and not before, and fails its snapshot as timed out at 25 seconds and not before, warning '
      + 'again', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      })

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const snapshot = answering(() => undefined).handleSnapshotRequest(100, 100, 'test')
      const outcomes: unknown[] = []

      snapshot.then(undefined, (status: unknown) => {
        outcomes.push(status)
      })

      await vi.advanceTimersByTimeAsync(7999)

      expect(warn).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1)

      expect(warn.mock.calls).toEqual([
        [SLOW],
      ])

      await vi.advanceTimersByTimeAsync(16999)

      expect(outcomes).toEqual([])

      await vi.advanceTimersByTimeAsync(1)

      expect(outcomes).toEqual([HAPStatus.OPERATION_TIMED_OUT])
      expect(warn.mock.calls).toEqual([
        [SLOW],
        [SILENT],
      ])
    })

    it('fails a snapshot whose handler answers an empty picture with a communication failure, warning once', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const camera = answering((_request, callback) => callback(undefined, Buffer.alloc(0)))

      await expect(camera.handleSnapshotRequest(100, 100, 'test')).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)

      expect(warn.mock.calls).toEqual([
        ['[test] Snapshot request handler provided empty image buffer!'],
      ])
    })

    it('answers a snapshot whose handler calls back a status with that status, and one whose handler calls back an error with a communication failure',
      async () => {
        await expect(answering((_request, callback) => callback(HAPStatus.RESOURCE_BUSY)).handleSnapshotRequest(100, 100, 'test'))
          .rejects
          .toBe(HAPStatus.RESOURCE_BUSY)
        await expect(answering((_request, callback) => callback(new Error('The camera has no picture.'))).handleSnapshotRequest(100, 100, 'test'))
          .rejects
          .toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      })

    it('fails a snapshot at once whose async handler rejects before it answers, with the status its HapStatusError names or a communication failure and '
      + 'the warning of a handler that throws, clearing its bound\'s timers', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      })

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const busy = answering(async () => {
        throw new HapStatusError(HAPStatus.RESOURCE_BUSY)
      })
      const failing = answering(rejectsWith('The camera has no picture.'))
      const timers = vi.getTimerCount()
      const outcomes: unknown[] = []

      for (const camera of [busy, failing]) {
        camera.handleSnapshotRequest(100, 100, 'test').then(undefined, (status: unknown) => {
          outcomes.push(status)
        })
      }

      await settle()

      expect(outcomes).toEqual([HAPStatus.RESOURCE_BUSY, HAPStatus.SERVICE_COMMUNICATION_FAILURE])
      expect(vi.getTimerCount()).toBe(timers)
      expect(warn.mock.calls).toEqual([
        [
          expect.stringMatching(/^\[test\] Unhandled error thrown inside snapshot request handler: HapStatusError: HAP Status Error: -70403\n/),
        ],
        [
          expect.stringMatching(/^\[test\] Unhandled error thrown inside snapshot request handler: Error: The camera has no picture\./),
        ],
      ])
      expect(error).not.toHaveBeenCalled()
    })
  })

  describe('operating-mode side effects', () => {
    it('reports recording active to the delegate once per change', async () => {
      const delegate = new MockDelegate()
      const active = vi.spyOn(delegate, 'updateRecordingActive')
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      const characteristic = camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active)

      characteristic.setValue(true)
      await settle()
      characteristic.setValue(true)
      await settle()

      expect(active.mock.calls).toEqual([
        [true],
      ])
    })

    it('mirrors the camera state onto the sensors and closes a recording at a write that moves it, and at none that leaves it as it stands', () => {
      const camera = configured()
      const recording = camera.recordingManagement!
      const close = vi.fn()
      const stream = { close }
      // @ts-expect-error: private access
      recording.recordingStreams.set(undefined, stream)
      const statusActive = vi.fn()
      camera.motionService!.getCharacteristic(Characteristic.StatusActive).on(CharacteristicEventTypes.CHANGE, statusActive)

      recording.operatingModeService.updateCharacteristic(Characteristic.HomeKitCameraActive, false)
      recording.operatingModeService.updateCharacteristic(Characteristic.HomeKitCameraActive, false)

      expect(camera.motionService!.getCharacteristic(Characteristic.StatusActive).value).toBe(false)
      expect(camera.occupancyService!.getCharacteristic(Characteristic.StatusActive).value).toBe(false)
      expect(close.mock.calls).toEqual([
        [HDSProtocolSpecificErrorReason.NOT_ALLOWED],
      ])
      expect(statusActive).toHaveBeenCalledOnce()
    })

    it('mirrors the camera state onto the sensors of a camera with the block that records nothing, at a change, a restore and a factory reset', () => {
      const camera = new CameraController(capabilitiesCameraOptions({
        recording: false,
        streaming: idleStreaming(),
        videoSensors: [FIRST_VIDEO_SENSOR],
      }))
      const global = camera.constructServices()[GlobalOperatingMode.SERVICE_KEY]!
      const states = (): unknown[] => [camera.motionService, camera.occupancyService].map(sensor => sensor!.getCharacteristic(Characteristic.StatusActive).value)
      const read: unknown[][] = []

      camera.configureServices()

      const stored = camera.serialize()!
      const restore = (homeKitCameraActive: boolean): void => camera.deserialize({
        ...stored,
        operatingMode: { ...stored.operatingMode!, homeKitCameraActive },
      })

      global.updateCharacteristic(Characteristic.HomeKitCameraActive, false)
      read.push(states())
      global.updateCharacteristic(Characteristic.HomeKitCameraActive, true)
      read.push(states())

      // A restore and a factory reset each write the state they leave, whether or not they move HomeKit Camera Active, which a sensor written out of step
      // by hand shows.
      camera.motionService!.updateCharacteristic(Characteristic.StatusActive, false)
      restore(true)
      read.push(states())
      restore(false)
      read.push(states())
      camera.handleFactoryReset()
      read.push(states())
      camera.motionService!.updateCharacteristic(Characteristic.StatusActive, false)
      camera.handleFactoryReset()
      read.push(states())

      expect(camera.recordingManagement).toBeUndefined()
      expect(read).toEqual([
        [false, false],
        [true, true],
        [true, true],
        [false, false],
        [true, true],
        [true, true],
      ])

      camera.handleControllerRemoved()
    })

    it('reports a state change for each write of an operating-mode characteristic', () => {
      const camera = configured()
      const recording = camera.recordingManagement!
      const stateChange = vi.fn()
      camera.setupStateChangeDelegate(stateChange)

      recording.recordingManagementService.updateCharacteristic(Characteristic.Active, true)
      recording.recordingManagementService.updateCharacteristic(Characteristic.RecordingAudioActive, true)
      recording.operatingModeService.updateCharacteristic(Characteristic.EventSnapshotsActive, false)
      recording.operatingModeService.updateCharacteristic(Characteristic.PeriodicSnapshotsActive, false)
      recording.operatingModeService.updateCharacteristic(Characteristic.HomeKitCameraActive, false)
      camera.streamManagements[0].service.updateCharacteristic(Characteristic.Active, false)

      expect(stateChange).toHaveBeenCalledTimes(6)
    })

    it('adds an active flag a saved stream service lacks', () => {
      const saved = savedMapOf(new CameraController(legacyOptions()))
      const stream = saved.streamManagement0!
      stream.removeCharacteristic(stream.getCharacteristic(Characteristic.Active))

      new CameraController(legacyOptions()).initWithServices(saved)

      expect(stream.getCharacteristic(Characteristic.Active).value).toBe(Characteristic.Active.ACTIVE)
    })
  })

  describe('persistence', () => {
    it('serializes every stream and the operating mode beside the recording state', () => {
      const state = configured().serialize()!

      expect(state.streamManagements).toEqual([
        { id: 0, active: true },
        { id: 1, active: true },
      ])
      expect(state.recordingManagement).toEqual({
        configurationHash: {
          algorithm: 'sha256',
          hash: expect.any(String),
        },
        selectedConfiguration: undefined,
      })
      expect(state.operatingMode).toEqual({
        recordingActive: false,
        recordingAudioActive: false,
        eventSnapshotsActive: true,
        homeKitCameraActive: true,
        periodicSnapshotsActive: true,
      })
    })

    it('writes no operating mode for a camera without recording', () => {
      expect(configured(legacyOptions({ recording: undefined })).serialize()!.operatingMode).toBeUndefined()
    })

    it('restores the operating-mode slice over the legacy fields', () => {
      const camera = configured()
      const operatingModeService = camera.recordingManagement!.operatingModeService
      const state = camera.serialize()!
      state.recordingManagement = {
        ...state.recordingManagement!,
        homeKitCameraActive: true,
        eventSnapshotsActive: true,
      }
      state.operatingMode = {
        ...state.operatingMode!,
        homeKitCameraActive: false,
        eventSnapshotsActive: false,
      }

      camera.deserialize(state)

      expect(operatingModeService.getCharacteristic(Characteristic.HomeKitCameraActive).value).toBe(Characteristic.HomeKitCameraActive.OFF)
      expect(operatingModeService.getCharacteristic(Characteristic.EventSnapshotsActive).value).toBe(0)
    })

    it('tells the delegate the configuration before recording active when it restores the legacy layout', () => {
      const delegate = new MockDelegate()
      const configuration = vi.spyOn(delegate, 'updateRecordingConfiguration')
      const active = vi.spyOn(delegate, 'updateRecordingActive')
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))

      camera.deserialize({
        streamManagements: [],
        recordingManagement: {
          configurationHash: camera.serialize()!.recordingManagement!.configurationHash,
          selectedConfiguration: SELECTED_CONFIGURATION,
          recordingActive: true,
          recordingAudioActive: false,
          eventSnapshotsActive: true,
          homeKitCameraActive: true,
          periodicSnapshotsActive: true,
        },
      })

      expect(configuration).toHaveBeenCalledTimes(1)
      expect(configuration).toHaveBeenCalledWith(expect.objectContaining({ prebufferLength: 4000 }))
      expect(active.mock.calls).toEqual([
        [true],
      ])
      expect(configuration.mock.invocationCallOrder[0]).toBeLessThan(active.mock.invocationCallOrder[0])
    })

    it('tells the delegate the configuration before recording active when it restores the operating-mode slice', () => {
      const delegate = new MockDelegate()
      const configuration = vi.spyOn(delegate, 'updateRecordingConfiguration')
      const active = vi.spyOn(delegate, 'updateRecordingActive')
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))

      camera.deserialize({
        streamManagements: [],
        recordingManagement: {
          configurationHash: camera.serialize()!.recordingManagement!.configurationHash,
          selectedConfiguration: SELECTED_CONFIGURATION,
        },
        operatingMode: {
          recordingActive: true,
          recordingAudioActive: false,
          eventSnapshotsActive: true,
          homeKitCameraActive: true,
          periodicSnapshotsActive: true,
        },
      })

      expect(configuration).toHaveBeenCalledTimes(1)
      expect(configuration).toHaveBeenCalledWith(expect.objectContaining({ prebufferLength: 4000 }))
      expect(active.mock.calls).toEqual([
        [true],
      ])
      expect(configuration.mock.invocationCallOrder[0]).toBeLessThan(active.mock.invocationCallOrder[0])
    })

    it('turns recording off over an adopted active camera and tells the delegate the configuration alone when it restores the legacy layout', () => {
      const delegate = new MockDelegate()
      const configuration = vi.spyOn(delegate, 'updateRecordingConfiguration')
      const active = vi.spyOn(delegate, 'updateRecordingActive')
      const camera = adoptedActiveCamera(delegate)
      const state = legacyLayoutWithoutRecordingActive(camera)
      state.recordingManagement = {
        ...state.recordingManagement!,
        recordingActive: false,
      }

      camera.deserialize(state)

      expect(configuration).toHaveBeenCalledTimes(1)
      expect(active).not.toHaveBeenCalled()
      expect(camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value).toBe(Characteristic.Active.INACTIVE)
    })

    it('turns recording off over an adopted active camera and tells the delegate the configuration alone when it restores the operating-mode slice', () => {
      const delegate = new MockDelegate()
      const configuration = vi.spyOn(delegate, 'updateRecordingConfiguration')
      const active = vi.spyOn(delegate, 'updateRecordingActive')
      const camera = adoptedActiveCamera(delegate)
      const state = camera.serialize()!
      state.recordingManagement = {
        ...state.recordingManagement!,
        selectedConfiguration: SELECTED_CONFIGURATION,
      }
      state.operatingMode = {
        ...state.operatingMode!,
        recordingActive: false,
      }

      camera.deserialize(state)

      expect(configuration).toHaveBeenCalledTimes(1)
      expect(active).not.toHaveBeenCalled()
      expect(camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value).toBe(Characteristic.Active.INACTIVE)
    })

    it('tells the delegate recording off after the configuration when it restores the legacy layout over a plugin update turning recording on', () => {
      const delegate = new MockDelegate()
      const configuration = vi.spyOn(delegate, 'updateRecordingConfiguration')
      const active = vi.spyOn(delegate, 'updateRecordingActive')
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      camera.recordingManagement!.recordingManagementService.updateCharacteristic(Characteristic.Active, true)
      const state = legacyLayoutWithoutRecordingActive(camera)
      state.recordingManagement = {
        ...state.recordingManagement!,
        recordingActive: false,
      }

      camera.deserialize(state)

      expect(configuration).toHaveBeenCalledTimes(1)
      expect(active.mock.calls).toEqual([
        [true],
        [false],
      ])
      expect(configuration.mock.invocationCallOrder[0]).toBeLessThan(active.mock.invocationCallOrder[1])
      expect(camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value).toBe(Characteristic.Active.INACTIVE)
    })

    it('tells the delegate recording off after the configuration when it restores the operating-mode slice over a plugin update turning recording on', () => {
      const delegate = new MockDelegate()
      const configuration = vi.spyOn(delegate, 'updateRecordingConfiguration')
      const active = vi.spyOn(delegate, 'updateRecordingActive')
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      camera.recordingManagement!.recordingManagementService.updateCharacteristic(Characteristic.Active, true)
      const state = camera.serialize()!
      state.recordingManagement = {
        ...state.recordingManagement!,
        selectedConfiguration: SELECTED_CONFIGURATION,
      }
      state.operatingMode = {
        ...state.operatingMode!,
        recordingActive: false,
      }

      camera.deserialize(state)

      expect(configuration).toHaveBeenCalledTimes(1)
      expect(active.mock.calls).toEqual([
        [true],
        [false],
      ])
      expect(configuration.mock.invocationCallOrder[0]).toBeLessThan(active.mock.invocationCallOrder[1])
      expect(camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value).toBe(Characteristic.Active.INACTIVE)
    })

    it('tells the delegate recording active once when it restores the operating-mode slice over a plugin update turning recording on', () => {
      const delegate = new MockDelegate()
      const configuration = vi.spyOn(delegate, 'updateRecordingConfiguration')
      const active = vi.spyOn(delegate, 'updateRecordingActive')
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      camera.recordingManagement!.recordingManagementService.updateCharacteristic(Characteristic.Active, true)
      const state = camera.serialize()!
      state.recordingManagement = {
        ...state.recordingManagement!,
        selectedConfiguration: SELECTED_CONFIGURATION,
      }

      camera.deserialize(state)

      expect(configuration).toHaveBeenCalledTimes(1)
      expect(active.mock.calls).toEqual([
        [true],
      ])
      expect(camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value).toBe(Characteristic.Active.ACTIVE)
    })

    it('tells the delegate recording active past a configuration replay that throws, and logs the throw, when it restores the operating-mode slice', () => {
      const delegate = new MockDelegate()
      vi.spyOn(delegate, 'updateRecordingConfiguration').mockImplementation(() => {
        throw new Error('The delegate failed to configure.')
      })
      const active = vi.spyOn(delegate, 'updateRecordingActive')
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      const state = camera.serialize()!
      state.recordingManagement = {
        ...state.recordingManagement!,
        selectedConfiguration: SELECTED_CONFIGURATION,
      }
      state.operatingMode = {
        ...state.operatingMode!,
        recordingActive: true,
      }

      camera.deserialize(state)

      expect(active.mock.calls).toEqual([
        [true],
      ])
      expect(error.mock.calls).toEqual([
        [
          expect.stringContaining('Failed to properly initialize CameraRecordingDelegate from persistent storage: Error: The delegate failed to configure.'),
        ],
      ])
    })

    it('logs a delegate that throws at the report and keeps the restore when it restores the operating-mode slice', () => {
      const delegate = new MockDelegate()
      const active = vi.spyOn(delegate, 'updateRecordingActive').mockImplementation(() => {
        throw new Error('The delegate failed to update recording active.')
      })
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      const state = camera.serialize()!
      state.recordingManagement = {
        ...state.recordingManagement!,
        selectedConfiguration: SELECTED_CONFIGURATION,
      }
      state.operatingMode = {
        ...state.operatingMode!,
        recordingActive: true,
      }

      camera.deserialize(state)

      expect(active).toHaveBeenCalledTimes(1)
      expect(error.mock.calls).toEqual([
        [
          expect.stringContaining('CameraRecordingDelegate failed to update state after a restore: Error: The delegate failed to update recording active.'),
        ],
      ])
      expect(camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value).toBe(Characteristic.Active.ACTIVE)
    })

    it('tells the delegate the configuration alone for a legacy layout without recording active, and recording active at the first recording', async () => {
      const delegate = new MockDelegate()
      const configuration = vi.spyOn(delegate, 'updateRecordingConfiguration')
      const active = vi.spyOn(delegate, 'updateRecordingActive')
      const request = vi.spyOn(delegate, 'handleRecordingStreamRequest')
      const camera = adoptedActiveCamera(delegate)

      camera.deserialize(legacyLayoutWithoutRecordingActive(camera))

      expect(configuration).toHaveBeenCalledTimes(1)
      expect(active).not.toHaveBeenCalled()
      expect(camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value).toBe(Characteristic.Active.ACTIVE)

      await recordAndAcknowledge(camera)

      expect(active.mock.calls).toEqual([
        [true],
      ])
      expect(configuration.mock.invocationCallOrder[0]).toBeLessThan(active.mock.invocationCallOrder[0])
      expect(active.mock.invocationCallOrder[0]).toBeLessThan(request.mock.invocationCallOrder[0])
    })

    it('reports no recording state for a legacy layout without recording active over a camera with recording off', () => {
      const delegate = new MockDelegate()
      const configuration = vi.spyOn(delegate, 'updateRecordingConfiguration')
      const active = vi.spyOn(delegate, 'updateRecordingActive')
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))

      camera.deserialize(legacyLayoutWithoutRecordingActive(camera))

      expect(configuration).toHaveBeenCalledTimes(1)
      expect(active).not.toHaveBeenCalled()
      expect(camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value).toBe(Characteristic.Active.INACTIVE)
    })

    it('restores every other operating-mode field and mirrors the camera state onto the sensors from a legacy layout without recording active', () => {
      const camera = configured()
      const recording = camera.recordingManagement!
      const state = legacyLayoutWithoutRecordingActive(camera)
      state.recordingManagement = {
        ...state.recordingManagement!,
        recordingAudioActive: true,
        eventSnapshotsActive: false,
        homeKitCameraActive: false,
        periodicSnapshotsActive: false,
      }

      camera.deserialize(state)

      expect(recording.recordingManagementService.getCharacteristic(Characteristic.RecordingAudioActive).value).toBe(Characteristic.RecordingAudioActive.ENABLE)
      expect(recording.operatingModeService.getCharacteristic(Characteristic.EventSnapshotsActive).value).toBe(Characteristic.EventSnapshotsActive.DISABLE)
      expect(recording.operatingModeService.getCharacteristic(Characteristic.PeriodicSnapshotsActive).value).toBe(Characteristic.PeriodicSnapshotsActive.DISABLE)
      expect(recording.operatingModeService.getCharacteristic(Characteristic.HomeKitCameraActive).value).toBe(Characteristic.HomeKitCameraActive.OFF)
      expect(camera.motionService!.getCharacteristic(Characteristic.StatusActive).value).toBe(false)
      expect(camera.occupancyService!.getCharacteristic(Characteristic.StatusActive).value).toBe(false)
    })

    it('restores the camera off beside every other field at its default and mirrors it onto the sensors from a legacy layout without recording active', () => {
      const camera = configured()
      const recording = camera.recordingManagement!
      const state = legacyLayoutWithoutRecordingActive(camera)
      state.recordingManagement = {
        ...state.recordingManagement!,
        homeKitCameraActive: false,
      }

      camera.deserialize(state)

      expect(recording.recordingManagementService.getCharacteristic(Characteristic.RecordingAudioActive).value).toBe(Characteristic.RecordingAudioActive.DISABLE)
      expect(recording.operatingModeService.getCharacteristic(Characteristic.EventSnapshotsActive).value).toBe(Characteristic.EventSnapshotsActive.ENABLE)
      expect(recording.operatingModeService.getCharacteristic(Characteristic.PeriodicSnapshotsActive).value).toBe(Characteristic.PeriodicSnapshotsActive.ENABLE)
      expect(recording.operatingModeService.getCharacteristic(Characteristic.HomeKitCameraActive).value).toBe(Characteristic.HomeKitCameraActive.OFF)
      expect(camera.motionService!.getCharacteristic(Characteristic.StatusActive).value).toBe(false)
      expect(camera.occupancyService!.getCharacteristic(Characteristic.StatusActive).value).toBe(false)
    })

    it('fires a change for every value a restore writes, unchanged values included', () => {
      const camera = configured()
      const homeKitCameraActive = vi.fn()
      const statusActive = vi.fn()
      camera.recordingManagement!.operatingModeService.getCharacteristic(Characteristic.HomeKitCameraActive).on(CharacteristicEventTypes.CHANGE, homeKitCameraActive)
      camera.motionService!.getCharacteristic(Characteristic.StatusActive).on(CharacteristicEventTypes.CHANGE, statusActive)

      camera.deserialize(camera.serialize()!)

      expect(homeKitCameraActive).toHaveBeenCalledTimes(1)
      expect(statusActive).toHaveBeenCalledTimes(1)
    })

    it('forces every stream on when saved recording state meets a camera without recording', () => {
      const recordingCamera = configured()
      for (const stream of recordingCamera.streamManagements) {
        stream.service.updateCharacteristic(Characteristic.Active, false)
      }
      const camera = configured(legacyOptions({ recording: undefined }))
      const stateChange = vi.fn()
      camera.setupStateChangeDelegate(stateChange)

      camera.deserialize(recordingCamera.serialize()!)

      for (const stream of camera.streamManagements) {
        expect(stream.service.getCharacteristic(Characteristic.Active).value).toBe(Characteristic.Active.ACTIVE)
      }
      expect(stateChange).toHaveBeenCalled()
    })

    it('drops the saves a camera restore requests and saves its layout at the next change', () => {
      const accessory = new Accessory('Camera', uuid.generate('camera-characterization-restore-guard'))
      const storage = new ControllerStorage(accessory)
      const controller = configured()
      storage.trackController(controller)
      const record = {
        streamManagements: [
          { id: 0, active: false },
          { id: 1, active: true },
        ],
        recordingManagement: {
          configurationHash: { algorithm: 'sha256', hash: 'stale' },
          recordingActive: false,
          recordingAudioActive: true,
          eventSnapshotsActive: false,
          homeKitCameraActive: false,
          periodicSnapshotsActive: true,
        },
      }

      // @ts-expect-error: private access
      storage.init([
        {
          type: 'camera',
          controllerData: { data: record },
        },
      ])

      // @ts-expect-error: private access
      expect(storage.controllerData.camera.data).toEqual(record)

      controller.recordingManagement!.operatingModeService.updateCharacteristic(Characteristic.EventSnapshotsActive, true)

      // @ts-expect-error: private access
      expect(storage.controllerData.camera.data).toEqual(controller.serialize())
      // @ts-expect-error: private access
      expect(storage.controllerData.camera.data.operatingMode).toEqual({
        recordingActive: false,
        recordingAudioActive: true,
        eventSnapshotsActive: true,
        homeKitCameraActive: false,
        periodicSnapshotsActive: true,
      })
      // @ts-expect-error: private access
      expect(storage.controllerData.camera.data.recordingManagement).toEqual({
        configurationHash: {
          algorithm: 'sha256',
          hash: expect.any(String),
        },
      })
    })
  })

  describe('reset and unpair', () => {
    it('turns recording off for a restart and the recording gate after a factory reset', async () => {
      const delegate = new MockDelegate()
      const active = vi.spyOn(delegate, 'updateRecordingActive')
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      const characteristic = camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active)

      characteristic.setValue(true)
      await settle()
      camera.handleFactoryReset()

      expect(characteristic.value).toBe(Characteristic.Active.INACTIVE)
      expect(restartedRecordingActive(camera)).toBe(Characteristic.Active.INACTIVE)
      expect(openRecording(camera)).toHaveBeenLastCalledWith(...refusal(HDSProtocolSpecificErrorReason.NOT_ALLOWED))

      characteristic.setValue(true)
      await settle()

      expect(active.mock.calls).toEqual([
        [true],
        [false],
        [true],
      ])
    })

    it('fires a change for every value a factory reset writes, unchanged values included', () => {
      const camera = configured()
      const homeKitCameraActive = vi.fn()
      const motionStatus = vi.fn()
      const occupancyStatus = vi.fn()
      camera.recordingManagement!.operatingModeService.getCharacteristic(Characteristic.HomeKitCameraActive).on(CharacteristicEventTypes.CHANGE, homeKitCameraActive)
      camera.motionService!.getCharacteristic(Characteristic.StatusActive).on(CharacteristicEventTypes.CHANGE, motionStatus)
      camera.occupancyService!.getCharacteristic(Characteristic.StatusActive).on(CharacteristicEventTypes.CHANGE, occupancyStatus)

      camera.handleFactoryReset()

      expect(homeKitCameraActive).toHaveBeenCalledTimes(1)
      expect(motionStatus).toHaveBeenCalledTimes(1)
      expect(occupancyStatus).toHaveBeenCalledTimes(1)
    })

    it('turns recording on for a restart, the recording gate and the delegate after a plugin update', () => {
      const delegate = new MockDelegate()
      const active = vi.spyOn(delegate, 'updateRecordingActive')
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))

      camera.recordingManagement!.recordingManagementService.updateCharacteristic(Characteristic.Active, true)

      expect(restartedRecordingActive(camera)).toBe(Characteristic.Active.ACTIVE)
      expect(openRecording(camera)).toHaveBeenLastCalledWith(...refusal(HDSProtocolSpecificErrorReason.INVALID_CONFIGURATION))
      expect(active.mock.calls).toEqual([
        [true],
      ])
    })

    it('reads recording on for a restart and the recording gate when it adopts an active recording service', () => {
      const delegate = new MockDelegate()
      const active = vi.spyOn(delegate, 'updateRecordingActive')
      const camera = adoptedActiveCamera(delegate)

      expect(restartedRecordingActive(camera)).toBe(Characteristic.Active.ACTIVE)
      expect(openRecording(camera)).toHaveBeenLastCalledWith(...refusal(HDSProtocolSpecificErrorReason.INVALID_CONFIGURATION))
      expect(active).not.toHaveBeenCalled()
    })

    it('tells the delegate recording active once at the first recording when it adopts an active recording service', async () => {
      const delegate = new MockDelegate()
      const configuration = vi.spyOn(delegate, 'updateRecordingConfiguration')
      const active = vi.spyOn(delegate, 'updateRecordingActive')
      const request = vi.spyOn(delegate, 'handleRecordingStreamRequest')
      const camera = adoptedActiveCamera(delegate)
      camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.SelectedCameraRecordingConfiguration).setValue(SELECTED_CONFIGURATION)
      await settle()

      await recordAndAcknowledge(camera)
      await recordAndAcknowledge(camera)

      expect(active.mock.calls).toEqual([
        [true],
      ])
      expect(request).toHaveBeenCalledTimes(2)
      expect(configuration.mock.invocationCallOrder[0]).toBeLessThan(active.mock.invocationCallOrder[0])
      expect(active.mock.invocationCallOrder[0]).toBeLessThan(request.mock.invocationCallOrder[0])
    })

    it('tells a throwing delegate recording active once, logs its throw and lets each recording through', async () => {
      const delegate = new MockDelegate()
      const active = vi.spyOn(delegate, 'updateRecordingActive').mockImplementation(() => {
        throw new Error('The delegate failed to update recording active.')
      })
      const request = vi.spyOn(delegate, 'handleRecordingStreamRequest')
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const camera = adoptedActiveCamera(delegate)
      camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.SelectedCameraRecordingConfiguration).setValue(SELECTED_CONFIGURATION)
      await settle()

      await recordAndAcknowledge(camera)
      await recordAndAcknowledge(camera)

      expect(active).toHaveBeenCalledTimes(1)
      expect(request).toHaveBeenCalledTimes(2)
      expect(error.mock.calls).toEqual([
        [
          expect.stringContaining('CameraRecordingDelegate failed to update state before a recording request: Error: The delegate failed to update recording active.'),
        ],
      ])
    })

    it('resets the operating mode and purges the record when the last pairing goes', () => {
      const accessory = new Accessory('Camera', uuid.generate('camera-characterization-unpair'))
      const camera = new CameraController(legacyOptions())
      accessory.configureController(camera)
      const operatingMode = camera.recordingManagement!.operatingModeService

      operatingMode.updateCharacteristic(Characteristic.HomeKitCameraActive, false)
      operatingMode.updateCharacteristic(Characteristic.EventSnapshotsActive, false)
      // @ts-expect-error: private access
      accessory.handleAccessoryUnpairedForControllers()

      expect(operatingMode.getCharacteristic(Characteristic.HomeKitCameraActive).value).toBe(Characteristic.HomeKitCameraActive.ON)
      expect(operatingMode.getCharacteristic(Characteristic.EventSnapshotsActive).value).toBe(1)
      expect(camera.motionService!.getCharacteristic(Characteristic.StatusActive).value).toBe(true)
      // @ts-expect-error: private access
      expect(accessory.controllerStorage.controllerData.camera).toBeUndefined()
    })

    it('leaves no listener of a stream the camera removed, a read of its selected configuration reaching the characteristic alone', async () => {
      const accessory = new Accessory('Camera', uuid.generate('camera-characterization-removed-stream'))
      const camera = new CameraController(legacyOptions())
      accessory.configureController(camera)
      const stream = camera.streamManagements[0]
      const selected = stream.service.getCharacteristic(Characteristic.SelectedRTPStreamConfiguration)

      accessory.removeController(camera)
      stream.selectedConfiguration = 'selected'

      await expect(selected.handleGetRequest()).resolves.toBe(selected.value)
      expect(selected.value).not.toBe('selected')
      expect([CharacteristicEventTypes.GET, CharacteristicEventTypes.SET].map(event => selected.listenerCount(event))).toEqual([0, 0])
    })

    it('keeps the record purged while a removed camera resets', () => {
      const accessory = new Accessory('Camera', uuid.generate('camera-characterization-removed-record'))
      const camera = new CameraController(legacyOptions())
      accessory.configureController(camera)

      camera.recordingManagement!.operatingModeService.updateCharacteristic(Characteristic.EventSnapshotsActive, false)
      // @ts-expect-error: private access
      expect(accessory.controllerStorage.controllerData.camera).toBeDefined()

      accessory.removeController(camera)

      // @ts-expect-error: private access
      expect(accessory.controllerStorage.controllerData.camera).toBeUndefined()
    })

    it('resets and saves a camera whose stored state fails to restore', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const accessory = new Accessory('Camera', uuid.generate('camera-characterization-unreadable'))
      const storage = new ControllerStorage(accessory)
      const controller = configured()
      controller.recordingManagement!.operatingModeService.updateCharacteristic(Characteristic.HomeKitCameraActive, false)
      storage.trackController(controller)

      // @ts-expect-error: private access
      storage.init([
        {
          type: 'camera',
          controllerData: {
            data: { recordingManagement: {} },
          },
        },
      ])

      expect(warn).toHaveBeenCalledTimes(1)
      expect(controller.recordingManagement!.operatingModeService.getCharacteristic(Characteristic.HomeKitCameraActive).value)
        .toBe(Characteristic.HomeKitCameraActive.ON)
      // @ts-expect-error: private access
      expect(storage.controllerData.camera.data).toEqual(controller.serialize())
    })

    it('comes back with recording when the same instance is configured again', () => {
      const camera = new CameraController(legacyOptions())
      const first = new Accessory('First', uuid.generate('camera-characterization-first'))
      first.configureController(camera)
      first.removeController(camera)
      const second = new Accessory('Second', uuid.generate('camera-characterization-second'))

      second.configureController(camera)

      expect(camera.recordingManagement).toBeDefined()
      expect(camera.streamManagements).toHaveLength(2)
      expect(camera.serialize()!.operatingMode).toBeDefined()
    })

    it('builds a new motion sensor when the same instance is configured again, holding none between its removal and the second configure', () => {
      const camera = new CameraController(legacyOptions())
      const first = new Accessory('First', uuid.generate('camera-characterization-first'))
      first.configureController(camera)
      const sensor = camera.motionService

      first.removeController(camera)

      expect(camera.motionService).toBeUndefined()

      const second = new Accessory('Second', uuid.generate('camera-characterization-second'))
      second.configureController(camera)

      expect(sensor).toBeDefined()
      expect(camera.motionService).toBeDefined()
      expect(camera.motionService).not.toBe(sensor)
    })

    it('fires a change on Mute at each call of the plugin\'s setter and no mute event, and leaves Mute muted at a factory reset that unmutes the field, on a '
      + 'camera without the block', () => {
      const camera = new CameraController(legacyOptions())
      const map = camera.constructServices()
      const heard: string[] = []

      camera.configureServices()

      const mute = map.microphone!.getCharacteristic(Characteristic.Mute)

      mute.on(CharacteristicEventTypes.CHANGE, ({ newValue }: { newValue: unknown }) => heard.push(`change ${String(newValue)}`))
      camera.on('microphone-change', muted => heard.push(`microphone-change ${muted}`))

      camera.setMicrophoneMuted(true)
      camera.setMicrophoneMuted(true)
      camera.handleFactoryReset()

      expect(heard).toEqual([
        'change true',
        'change true',
      ])
      expect(mute.value).toBe(true)
      // @ts-expect-error: private access
      expect(camera.microphoneMuted).toBe(false)
    })
  })

  describe('delegate failures', () => {
    // The listener collects each rejection no handler takes during a row, any of which would end a Homebridge process, and Vitest reports none of them while it stands.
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

    it('logs a delegate that rejects at a write of Active and keeps the write', async () => {
      const delegate = new MockDelegate()
      delegate.updateRecordingActive = rejectsWith('The delegate failed to update recording active.')
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      const characteristic = camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active)

      characteristic.setValue(true)
      await settle()

      expect(unhandled).toEqual([])
      expect(error.mock.calls).toEqual([
        [
          expect.stringContaining('CameraRecordingDelegate failed to update state at a write of Active: Error: The delegate failed to update recording active.'),
        ],
      ])
      expect(characteristic.value).toBe(Characteristic.Active.ACTIVE)
    })

    it('logs a delegate that rejects without a reason at a write of Active and keeps the write', async () => {
      const delegate = new MockDelegate()
      // eslint-disable-next-line prefer-promise-reject-errors -- a plugin rejecting with no reason
      delegate.updateRecordingActive = () => Promise.reject()
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      const characteristic = camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active)

      characteristic.setValue(true)
      await settle()

      expect(unhandled).toEqual([])
      expect(error.mock.calls).toEqual([
        ['CameraRecordingDelegate failed to update state at a write of Active: undefined'],
      ])
      expect(characteristic.value).toBe(Characteristic.Active.ACTIVE)
    })

    it('answers a write of Active whose delegate throws with a communication failure and stores a retry that reaches the delegate', async () => {
      const delegate = new MockDelegate()
      const active = vi.spyOn(delegate, 'updateRecordingActive').mockImplementationOnce(() => {
        throw new Error('The delegate failed to update recording active.')
      })
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      const characteristic = camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active)

      await expect(characteristic.handleSetRequest(Characteristic.Active.ACTIVE)).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(characteristic.value).toBe(Characteristic.Active.INACTIVE)

      await expect(characteristic.handleSetRequest(Characteristic.Active.ACTIVE)).resolves.toBeUndefined()
      await settle()

      expect(unhandled).toEqual([])
      expect(error.mock.calls).toEqual([])
      expect(active.mock.calls).toEqual([
        [true],
        [true],
      ])
      expect(characteristic.value).toBe(Characteristic.Active.ACTIVE)
    })

    it('answers a write turning Active off whose delegate throws with a communication failure and stores a retry that reaches the delegate', async () => {
      const delegate = new MockDelegate()
      const active = vi.spyOn(delegate, 'updateRecordingActive')
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      const characteristic = camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active)
      await characteristic.handleSetRequest(Characteristic.Active.ACTIVE)
      active.mockImplementationOnce(() => {
        throw new Error('The delegate failed to update recording active.')
      })

      await expect(characteristic.handleSetRequest(Characteristic.Active.INACTIVE)).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(characteristic.value).toBe(Characteristic.Active.ACTIVE)

      await expect(characteristic.handleSetRequest(Characteristic.Active.INACTIVE)).resolves.toBeUndefined()
      await settle()

      expect(unhandled).toEqual([])
      expect(error.mock.calls).toEqual([])
      expect(active.mock.calls).toEqual([
        [true],
        [false],
        [false],
      ])
      expect(characteristic.value).toBe(Characteristic.Active.INACTIVE)
    })

    it('tells a delegate that writes Active from inside its call at a write of Active once', async () => {
      const delegate = new MockDelegate()
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      const service = camera.recordingManagement!.recordingManagementService
      const active = vi.spyOn(delegate, 'updateRecordingActive').mockImplementation(() => {
        service.updateCharacteristic(Characteristic.Active, true)
      })

      await expect(service.getCharacteristic(Characteristic.Active).handleSetRequest(Characteristic.Active.ACTIVE)).resolves.toBeUndefined()
      await settle()

      expect(unhandled).toEqual([])
      expect(active.mock.calls).toEqual([
        [true],
      ])
    })

    it('logs a delegate that rejects at a plugin update of Active and keeps the update', async () => {
      const delegate = new MockDelegate()
      delegate.updateRecordingActive = rejectsWith('The delegate failed to update recording active.')
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      const characteristic = camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active)

      camera.recordingManagement!.recordingManagementService.updateCharacteristic(Characteristic.Active, true)
      await settle()

      expect(unhandled).toEqual([])
      expect(error.mock.calls).toEqual([
        [
          expect.stringContaining('CameraRecordingDelegate failed to update state after an update of Active: Error: The delegate failed to update recording active.'),
        ],
      ])
      expect(characteristic.value).toBe(Characteristic.Active.ACTIVE)
    })

    it('logs a delegate that rejects before the first recording request and lets the recording through', async () => {
      const delegate = new MockDelegate()
      delegate.updateRecordingActive = rejectsWith('The delegate failed to update recording active.')
      const request = vi.spyOn(delegate, 'handleRecordingStreamRequest')
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const camera = adoptedActiveCamera(delegate)
      camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.SelectedCameraRecordingConfiguration).setValue(SELECTED_CONFIGURATION)
      await settle()

      await recordAndAcknowledge(camera)
      await settle()

      expect(unhandled).toEqual([])
      expect(error.mock.calls).toEqual([
        [
          expect.stringContaining('CameraRecordingDelegate failed to update state before a recording request: Error: The delegate failed to update recording active.'),
        ],
      ])
      expect(request).toHaveBeenCalledTimes(1)
    })

    it('logs a delegate that rejects at the report of a restore and keeps the restore', async () => {
      const delegate = new MockDelegate()
      delegate.updateRecordingActive = rejectsWith('The delegate failed to update recording active.')
      const configuration = vi.spyOn(delegate, 'updateRecordingConfiguration')
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      const state = camera.serialize()!
      state.recordingManagement = {
        ...state.recordingManagement!,
        selectedConfiguration: SELECTED_CONFIGURATION,
      }
      state.operatingMode = {
        ...state.operatingMode!,
        recordingActive: true,
      }

      camera.deserialize(state)
      await settle()

      expect(unhandled).toEqual([])
      expect(error.mock.calls).toEqual([
        [
          expect.stringContaining('CameraRecordingDelegate failed to update state after a restore: Error: The delegate failed to update recording active.'),
        ],
      ])
      expect(configuration).toHaveBeenCalledTimes(1)
      expect(camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value).toBe(Characteristic.Active.ACTIVE)
    })

    it('logs a delegate that rejects at a write of the selected configuration and saves the configuration', async () => {
      const delegate = new MockDelegate()
      delegate.updateRecordingConfiguration = rejectsWith('The delegate failed to configure.')
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      const stateChange = vi.fn()
      camera.setupStateChangeDelegate(stateChange)

      camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.SelectedCameraRecordingConfiguration).setValue(SELECTED_CONFIGURATION)
      await settle()

      expect(unhandled).toEqual([])
      expect(error.mock.calls).toEqual([
        [
          expect.stringContaining(
            'CameraRecordingDelegate failed to update state at a write of the selected recording configuration: Error: The delegate failed to configure.',
          ),
        ],
      ])
      expect(stateChange).toHaveBeenCalledTimes(1)
      expect(camera.serialize()!.recordingManagement!.selectedConfiguration).toBe(SELECTED_CONFIGURATION)
    })

    it('answers a write of the selected configuration whose delegate throws with a communication failure and saves a retry that reaches the delegate', async () => {
      const delegate = new MockDelegate()
      const configure = vi.spyOn(delegate, 'updateRecordingConfiguration').mockImplementationOnce(() => {
        throw new Error('The delegate failed to configure.')
      })
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      const characteristic = camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.SelectedCameraRecordingConfiguration)
      const stateChange = vi.fn()
      camera.setupStateChangeDelegate(stateChange)

      await expect(characteristic.handleSetRequest(SELECTED_CONFIGURATION)).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(stateChange).not.toHaveBeenCalled()
      expect(camera.serialize()!.recordingManagement!.selectedConfiguration).toBeUndefined()

      await expect(characteristic.handleSetRequest(SELECTED_CONFIGURATION)).resolves.toBeUndefined()
      await settle()

      expect(unhandled).toEqual([])
      expect(error.mock.calls).toEqual([])
      expect(configure).toHaveBeenCalledTimes(2)
      expect(stateChange).toHaveBeenCalledTimes(1)
      expect(camera.serialize()!.recordingManagement!.selectedConfiguration).toBe(SELECTED_CONFIGURATION)
    })

    it('tells a delegate that writes the selected configuration from inside its call at a write of it once', async () => {
      const delegate = new MockDelegate()
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      const service = camera.recordingManagement!.recordingManagementService
      const configure = vi.spyOn(delegate, 'updateRecordingConfiguration').mockImplementation(() => {
        service.setCharacteristic(Characteristic.SelectedCameraRecordingConfiguration, SELECTED_CONFIGURATION)
      })

      await expect(service.getCharacteristic(Characteristic.SelectedCameraRecordingConfiguration).handleSetRequest(SELECTED_CONFIGURATION)).resolves.toBeUndefined()
      await settle()

      expect(unhandled).toEqual([])
      expect(configure).toHaveBeenCalledTimes(1)
    })

    it('logs a delegate that rejects at the configuration replay of a restore and reports recording active', async () => {
      const delegate = new MockDelegate()
      delegate.updateRecordingConfiguration = rejectsWith('The delegate failed to configure.')
      const active = vi.spyOn(delegate, 'updateRecordingActive')
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))
      const state = camera.serialize()!
      state.recordingManagement = {
        ...state.recordingManagement!,
        selectedConfiguration: SELECTED_CONFIGURATION,
      }
      state.operatingMode = {
        ...state.operatingMode!,
        recordingActive: true,
      }

      camera.deserialize(state)
      await settle()

      expect(unhandled).toEqual([])
      expect(error.mock.calls).toEqual([
        [
          expect.stringContaining('Failed to properly initialize CameraRecordingDelegate from persistent storage: Error: The delegate failed to configure.'),
        ],
      ])
      expect(active.mock.calls).toEqual([
        [true],
      ])
      expect(camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value).toBe(Characteristic.Active.ACTIVE)
    })

    it('logs a delegate that rejects at the recording report of a factory reset and completes the reset', async () => {
      const delegate = new MockDelegate()
      delegate.updateRecordingActive = rejectsWith('The delegate failed to update recording active.')
      const configuration = vi.spyOn(delegate, 'updateRecordingConfiguration')
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))

      camera.handleFactoryReset()
      await settle()

      expect(unhandled).toEqual([])
      expect(error.mock.calls).toEqual([
        [
          expect.stringContaining('CameraRecordingDelegate failed to update state after handleFactoryReset: Error: The delegate failed to update recording active.'),
        ],
      ])
      expect(configuration.mock.calls).toEqual([
        [undefined],
      ])
      expect(camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value).toBe(Characteristic.Active.INACTIVE)
    })

    it('logs a delegate that rejects at the configuration report of a factory reset and completes the reset', async () => {
      const delegate = new MockDelegate()
      delegate.updateRecordingConfiguration = rejectsWith('The delegate failed to configure.')
      const active = vi.spyOn(delegate, 'updateRecordingActive')
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))

      camera.handleFactoryReset()
      await settle()

      expect(unhandled).toEqual([])
      expect(error.mock.calls).toEqual([
        [
          expect.stringContaining('CameraRecordingDelegate failed to update state after handleFactoryReset: Error: The delegate failed to configure.'),
        ],
      ])
      expect(active.mock.calls).toEqual([
        [false],
      ])
      expect(camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value).toBe(Characteristic.Active.INACTIVE)
    })

    it('logs a delegate that throws a symbol at the recording report of a factory reset and completes the reset', () => {
      const delegate = new MockDelegate()
      vi.spyOn(delegate, 'updateRecordingActive').mockImplementation(() => {
        throw Symbol('The delegate failed to update recording active.')
      })
      const configuration = vi.spyOn(delegate, 'updateRecordingConfiguration')
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))

      camera.handleFactoryReset()

      expect(error.mock.calls).toEqual([
        ['CameraRecordingDelegate failed to update state after handleFactoryReset: Symbol(The delegate failed to update recording active.)'],
      ])
      expect(configuration.mock.calls).toEqual([
        [undefined],
      ])
      expect(camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).value).toBe(Characteristic.Active.INACTIVE)
    })

    it('logs a recording request that throws without an error and frees the camera for the next', async () => {
      const delegate = new MockDelegate()
      delegate.handleRecordingStreamRequest = () => {
        // eslint-disable-next-line no-throw-literal -- a plugin throwing something that is not an Error
        throw undefined
      }
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const camera = adoptedActiveCamera(delegate)
      camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.SelectedCameraRecordingConfiguration).setValue(SELECTED_CONFIGURATION)
      await settle()
      const connection = {
        remoteAddress: 'test',
        on: vi.fn(),
        removeListener: vi.fn(),
        addProtocolHandler: vi.fn().mockReturnValue(true),
        removeProtocolHandler: vi.fn(),
        sendResponse: vi.fn(),
        sendEvent: vi.fn(() => true),
        isConsideredClosed: () => false,
      }

      // @ts-expect-error: private access
      camera.recordingManagement!.handleDataSendOpen(connection, 7, OPEN_MESSAGE)
      await settle()

      expect(unhandled).toEqual([])
      expect(error.mock.calls).toEqual([
        ['[HDS test] Encountered unexpected error for recording stream 1: undefined'],
      ])
      // @ts-expect-error: private access
      expect(camera.recordingManagement!.recordingStreams.size).toBe(0)
    })

    it('logs a delegate that rejects when the hub acknowledges a recording and frees the camera for the next', async () => {
      const delegate = Object.assign(new MockDelegate(), {
        acknowledgeStream: rejectsWith('The delegate failed to acknowledge the recording.'),
      })
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const camera = adoptedActiveCamera(delegate)
      camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.SelectedCameraRecordingConfiguration).setValue(SELECTED_CONFIGURATION)
      await settle()

      await recordAndAcknowledge(camera)
      await settle()

      expect(unhandled).toEqual([])
      expect(error.mock.calls).toEqual([
        [
          expect.stringContaining('[HDS test] CameraRecordingDelegate failed to handle closing the stream 1: Error: The delegate failed to acknowledge the recording.'),
        ],
      ])
      // @ts-expect-error: private access
      expect(camera.recordingManagement!.recordingStreams.size).toBe(0)
    })

    it('logs a delegate that rejects after it answers a snapshot request and keeps the answer', async () => {
      const delegate = new MockDelegate()
      delegate.handleSnapshotRequest = async (_request, callback) => {
        callback(undefined, MOCK_IMAGE)
        throw new Error('The delegate failed to publish the snapshot.')
      }
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))

      await expect(camera.handleSnapshotRequest(100, 100, 'test')).resolves.toBe(MOCK_IMAGE)
      await settle()

      expect(unhandled).toEqual([])
      expect(error.mock.calls).toEqual([
        [
          expect.stringContaining('[test] Unhandled error thrown inside snapshot request handler: Error: The delegate failed to publish the snapshot.'),
        ],
      ])
    })

    it('answers a snapshot request whose delegate throws with a communication failure', async () => {
      const delegate = new MockDelegate()
      vi.spyOn(delegate, 'handleSnapshotRequest').mockImplementation(() => {
        throw new Error('The delegate failed to take a snapshot.')
      })
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const camera = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))

      await expect(camera.handleSnapshotRequest(100, 100, 'test')).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      await settle()

      expect(unhandled).toEqual([])
      expect(warn.mock.calls).toEqual([
        [
          expect.stringContaining('[test] Unhandled error thrown inside snapshot request handler: Error: The delegate failed to take a snapshot.'),
        ],
      ])
      expect(error.mock.calls).toEqual([])
    })

    it('answers and logs a delegate that rejects at a stream preparation', async () => {
      const delegate = new MockDelegate()
      delegate.prepareStream = rejectsWith('The delegate failed to prepare the stream.')
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const stream = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate)).streamManagements[0]
      const callback = vi.fn()

      // @ts-expect-error: private access
      stream.handleSetupEndpoints(buildSetupEndpointsTlv(), callback, buildMockConnection())
      await settle()

      expect(unhandled).toEqual([])
      expect(error.mock.calls).toEqual([
        [
          expect.stringContaining('CameraStreamingDelegate failed to prepare a stream: Error: The delegate failed to prepare the stream.'),
        ],
      ])
      expect(callback).toHaveBeenCalledTimes(1)
      expect(callback.mock.calls[0][0]).toEqual(new Error('The delegate failed to prepare the stream.'))
      // The stream is free again, its status 0 being StreamingStatus.AVAILABLE.
      expect(stream.streamStatus).toBe(0)
    })

    it('answers and logs a delegate that rejects at a stream request that ends a session', async () => {
      const delegate = new MockDelegate()
      delegate.handleStreamRequest = rejectsWith('The delegate failed to stop the stream.')
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const stream = configured(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate)).streamManagements[0]
      stream.sessionIdentifier = SESSION_ID

      await expect(stream.service.getCharacteristic(Characteristic.SelectedRTPStreamConfiguration).handleSetRequest(END_SESSION))
        .rejects
        .toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      await settle()

      expect(unhandled).toEqual([])
      expect(error.mock.calls).toEqual([
        [
          expect.stringContaining('CameraStreamingDelegate failed to handle a stop stream request: Error: The delegate failed to stop the stream.'),
        ],
      ])
      expect(stream.sessionIdentifier).toBeUndefined()
    })

    it('answers a write whose stream request throws with a communication failure', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const stream = configured().streamManagements[0]
      stream.sessionIdentifier = SESSION_ID

      await expect(stream.service.getCharacteristic(Characteristic.SelectedRTPStreamConfiguration).handleSetRequest(END_SESSION))
        .rejects
        .toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      await settle()

      expect(unhandled).toEqual([])
      expect(error.mock.calls).toEqual([
        [
          expect.stringContaining('CameraStreamingDelegate failed to handle a stop stream request: Error: Unsupported!'),
        ],
      ])
      expect(stream.sessionIdentifier).toBeUndefined()
    })

    it('logs a delegate that throws at the stream request a closed connection sends', () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const stream = configured().streamManagements[0]

      // @ts-expect-error: private access
      expect(() => stream.activeConnectionClosedListener()).not.toThrow()

      expect(error.mock.calls).toEqual([
        [
          expect.stringContaining('CameraStreamingDelegate failed to handle a stop stream request: Error: Unsupported!'),
        ],
      ])
    })
  })
})
