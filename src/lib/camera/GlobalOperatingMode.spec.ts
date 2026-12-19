import type { Mock } from 'vitest'

import type { CharacteristicsWriteRequest } from '../../types.js'
import type { CameraControllerLegacyOptions, CameraControllerOptions, CameraControllerServiceMap } from '../controller/index.js'
import type { CameraGlobalOperatingMode } from '../definitions/index.js'
import type { HAPConnection } from '../util/eventedhttp.js'
import type { OperatingModeState } from './OperatingModePolicy.js'

import { Buffer } from 'node:buffer'

import { describe, expect, it, vi } from 'vitest'

import {
  capabilitiesCameraOptions,
  createCameraControllerOptions,
  idleStreaming,
  NUMBERED_USERNAME,
  numberedAccessory,
  savedMapOf,
  videoSensor,
} from '../../test-utils/cameraFixtures.js'
import { Accessory } from '../Accessory.js'
import { Access, Characteristic } from '../Characteristic.js'
import { CameraController, CameraControllerEvents, DoorbellController } from '../controller/index.js'
import { HAPStatus } from '../HAPServer.js'
import { AccessoryInfo, PermissionTypes } from '../model/AccessoryInfo.js'
import { IdentifierCache } from '../model/IdentifierCache.js'
import { Service } from '../Service.js'
import * as uuid from '../util/uuid.js'

import '../definitions/index.js'

const GLOBAL_OPERATING_MODE = 'cameraCapabilities:globalOperatingMode'
const HUB = {} as HAPConnection

// The username of the admin pairing a write through the accessory goes on.
const ADMIN = 'AA:BB:CC:DD:EE:02'

const SENSOR = videoSensor('a1b2c3d4-0000-4000-8000-000000000001')

const PERSISTED_SLICE: OperatingModeState = {
  recordingActive: false,
  recordingAudioActive: false,
  eventSnapshotsActive: true,
  homeKitCameraActive: true,
  periodicSnapshotsActive: true,
}

const GLOBAL_SLICE: OperatingModeState = {
  ...PERSISTED_SLICE,
  globalStreamingEnabled: false,
  operatingModeIndicator: true,
  manuallyDisabled: false,
  nightVision: false,
  thirdPartyCameraActive: false,
}

function legacyOptions(overrides: Partial<CameraControllerLegacyOptions> = {}): CameraControllerLegacyOptions {
  return {
    ...createCameraControllerOptions(),
    ...overrides,
  }
}

function withCapabilities(): CameraControllerOptions {
  return capabilitiesCameraOptions({
    videoSensors: [SENSOR],
    streaming: idleStreaming(),
  })
}

function configured(options: CameraControllerOptions): { camera: CameraController, map: CameraControllerServiceMap } {
  const camera = new CameraController(options)
  const map = camera.constructServices()
  camera.configureServices()
  return { camera, map }
}

function globalOf(map: CameraControllerServiceMap): CameraGlobalOperatingMode {
  return map[GLOBAL_OPERATING_MODE] as CameraGlobalOperatingMode
}

function capabilityKeys(map: CameraControllerServiceMap): string[] {
  return Object.keys(map).filter(key => key.startsWith('cameraCapabilities:'))
}

describe('global operating mode', () => {
  it('builds the service with the policy\'s values', () => {
    const { map } = configured(withCapabilities())
    const global = globalOf(map)

    expect(global.getCharacteristic(Characteristic.HomeKitCameraActive).value).toBe(Characteristic.HomeKitCameraActive.ON)
    expect(global.getCharacteristic(Characteristic.StreamingEnabled).value).toBe(true)
    expect(global.getCharacteristic(Characteristic.CameraOperatingModeIndicator).value).toBe(Characteristic.CameraOperatingModeIndicator.ENABLE)
  })

  it('marks the camera state and the status light admin-only on both services and leaves night vision unmarked', () => {
    const { camera, map } = configured(withCapabilities())
    const global = globalOf(map)
    const legacyIndicator = camera.recordingManagement!.operatingModeService.getCharacteristic(Characteristic.CameraOperatingModeIndicator)

    expect(global.getCharacteristic(Characteristic.HomeKitCameraActive).props.adminOnlyAccess).toEqual([Access.WRITE])
    expect(global.getCharacteristic(Characteristic.CameraOperatingModeIndicator).props.adminOnlyAccess).toEqual([Access.WRITE])
    expect(global.getCharacteristic(Characteristic.StreamingEnabled).props.adminOnlyAccess).toEqual([Access.WRITE])
    expect(global.getCharacteristic(Characteristic.NightVision).props.adminOnlyAccess).toBeUndefined()
    expect(legacyIndicator.props.adminOnlyAccess).toEqual([Access.WRITE])
  })

  it('marks the legacy operating-mode fields and recording audio admin-only on a recording camera', () => {
    const { camera } = configured(legacyOptions())
    const { operatingModeService, recordingManagementService } = camera.recordingManagement!

    expect(operatingModeService.getCharacteristic(Characteristic.HomeKitCameraActive).props.adminOnlyAccess).toEqual([Access.WRITE])
    expect(operatingModeService.getCharacteristic(Characteristic.EventSnapshotsActive).props.adminOnlyAccess).toEqual([Access.WRITE])
    expect(operatingModeService.getCharacteristic(Characteristic.PeriodicSnapshotsActive).props.adminOnlyAccess).toEqual([Access.WRITE])
    expect(recordingManagementService.getCharacteristic(Characteristic.Active).props.adminOnlyAccess).toEqual([Access.WRITE])
    expect(recordingManagementService.getCharacteristic(Characteristic.RecordingAudioActive).props.adminOnlyAccess).toEqual([Access.WRITE])
  })

  it('adopts a saved service with its cached values and reports no change', () => {
    const saved = savedMapOf(new CameraController(withCapabilities()))
    const global = globalOf(saved)
    global.getCharacteristic(Characteristic.StreamingEnabled).value = false
    global.getCharacteristic(Characteristic.CameraOperatingModeIndicator).value = Characteristic.CameraOperatingModeIndicator.DISABLE
    const camera = new CameraController(withCapabilities())
    const changes = vi.fn()
    const saves = vi.fn()
    camera.on(CameraControllerEvents.OPERATING_MODE_CHANGED, changes)
    camera.setupStateChangeDelegate(saves)

    expect(camera.initWithServices(saved)).toBeUndefined()

    camera.configureServices()

    expect(globalOf(saved)).toBe(global)
    expect(camera.serialize()!.operatingMode).toMatchObject({
      globalStreamingEnabled: false,
      operatingModeIndicator: false,
    })
    expect(changes).not.toHaveBeenCalled()
    expect(saves).not.toHaveBeenCalled()
  })

  it('constructs the global service under its prefixed key only for a camera with the capabilities block', () => {
    expect(capabilityKeys(configured(withCapabilities()).map)).toContain(GLOBAL_OPERATING_MODE)
    expect(capabilityKeys(configured(legacyOptions()).map)).toEqual([])
  })

  it('deletes every prefixed key but Camera Capabilities\' a camera without the block restores, keeps every other key and reports the change', () => {
    const saved = savedMapOf(new CameraController(withCapabilities()))
    saved['cameraCapabilities:retired'] = new Service.CameraCapabilities('', '')
    const kept = Object.keys(saved).filter(key => !key.startsWith('cameraCapabilities:'))

    const restored = new CameraController(legacyOptions()).initWithServices(saved)

    expect(restored).toBeDefined()
    expect(capabilityKeys(restored!)).toEqual(['cameraCapabilities:cameraCapabilities'])
    expect(Object.keys(restored!)).toEqual(expect.arrayContaining(kept))
  })

  it('reconciles the prefixed keys of a doorbell', () => {
    const constructed = new DoorbellController(withCapabilities()).constructServices()
    const saved = savedMapOf(new DoorbellController(withCapabilities()))

    const restored = new DoorbellController(legacyOptions()).initWithServices(saved)

    expect(capabilityKeys(constructed)).toContain(GLOBAL_OPERATING_MODE)
    expect(capabilityKeys(restored!)).toEqual(['cameraCapabilities:cameraCapabilities'])
  })

  it('emits one operating-mode change per write on either projection and none for the refresh', async () => {
    const { camera, map } = configured(withCapabilities())
    const changes = vi.fn()
    camera.on(CameraControllerEvents.OPERATING_MODE_CHANGED, changes)

    await camera.recordingManagement!.operatingModeService.getCharacteristic(Characteristic.HomeKitCameraActive).handleSetRequest(0, HUB)
    await globalOf(map).getCharacteristic(Characteristic.HomeKitCameraActive).handleSetRequest(1, HUB)

    expect(changes.mock.calls).toEqual([
      [
        { field: 'homeKitCameraActive', value: false, reason: 'write' },
      ],
      [
        { field: 'homeKitCameraActive', value: true, reason: 'write' },
      ],
    ])
  })

  // A camera with the capabilities block must record, because one without the recording option throws at its construction, which is why this row resets the global
  // service of a recording camera alone.
  it('resets the global service at a factory reset run twice', () => {
    const { camera, map } = configured(withCapabilities())
    const global = globalOf(map)
    global.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)
    global.updateCharacteristic(Characteristic.StreamingEnabled, false)
    global.updateCharacteristic(Characteristic.CameraOperatingModeIndicator, Characteristic.CameraOperatingModeIndicator.DISABLE)

    camera.handleFactoryReset()
    camera.handleFactoryReset()

    expect(global.getCharacteristic(Characteristic.HomeKitCameraActive).value).toBe(Characteristic.HomeKitCameraActive.ON)
    expect(global.getCharacteristic(Characteristic.StreamingEnabled).value).toBe(true)
    expect(global.getCharacteristic(Characteristic.CameraOperatingModeIndicator).value).toBe(Characteristic.CameraOperatingModeIndicator.ENABLE)
  })

  it('builds a new global service over the new policy when a removed instance is configured again', () => {
    const camera = new CameraController(withCapabilities())
    const first = new Accessory('First', uuid.generate('global-operating-mode-first'))
    first.configureController(camera)
    const removed = first.getService(Service.CameraGlobalOperatingMode)!
    first.removeController(camera)
    const second = new Accessory('Second', uuid.generate('global-operating-mode-second'))

    second.configureController(camera)
    const global = second.getService(Service.CameraGlobalOperatingMode)!
    global.updateCharacteristic(Characteristic.StreamingEnabled, false)
    removed.updateCharacteristic(Characteristic.StreamingEnabled, true)

    expect(global).not.toBe(removed)
    expect(camera.serialize()!.operatingMode!.globalStreamingEnabled).toBe(false)
  })

  it('serves a stream on a camera with neither recording nor the block after it restores a recording camera with the camera off', async () => {
    const recordingCamera = configured(legacyOptions()).camera
    recordingCamera.recordingManagement!.operatingModeService.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)
    const { camera } = configured(legacyOptions({ recording: undefined }))

    camera.deserialize(recordingCamera.serialize()!)

    await expect(camera.streamManagements[0].service.getCharacteristic(Characteristic.SetupEndpoints).handleSetRequest('AAAA', HUB))
      .rejects
      .toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
  })

  it('carries the global fields a recording camera without the block restores until a factory reset', async () => {
    const { camera } = configured(legacyOptions())

    camera.deserialize({
      ...camera.serialize()!,
      operatingMode: GLOBAL_SLICE,
    })

    await expect(camera.streamManagements[0].service.getCharacteristic(Characteristic.SetupEndpoints).handleSetRequest('AAAA', HUB))
      .rejects
      .toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
    expect(camera.serialize()!.operatingMode).toEqual(GLOBAL_SLICE)

    camera.handleFactoryReset()

    expect(camera.serialize()!.operatingMode).toEqual(PERSISTED_SLICE)
  })

  it('carries a slice with the global fields untouched through a camera with neither recording nor the block, and no other slice', () => {
    const { camera } = configured(legacyOptions({ recording: undefined }))

    camera.deserialize({
      streamManagements: [],
      operatingMode: GLOBAL_SLICE,
    })

    expect(camera.serialize()!.operatingMode).toEqual(GLOBAL_SLICE)

    camera.deserialize({
      streamManagements: [],
      operatingMode: PERSISTED_SLICE,
    })

    expect(camera.serialize()!.operatingMode).toBeUndefined()
  })

  it('hands the policy a timed write of Manually Disabled on the global service, one operating-mode change with the written value', async () => {
    const { aid, changes, connection, iid, write } = manuallyDisabledCamera()

    connection.timedWritePid = 1337

    await expect(write({
      characteristics: [
        { aid, iid, value: 1 },
      ],
      pid: 1337,
    })).resolves.toEqual({
      characteristics: [
        { aid, iid, status: HAPStatus.SUCCESS },
      ],
    })
    expect(changes.mock.calls).toEqual([
      [
        { field: 'manuallyDisabled', value: true, reason: 'write' },
      ],
    ])
  })

  it('answers a plain write of Manually Disabled on the global service with an invalid value, the policy hearing no change', async () => {
    const { aid, changes, iid, write } = manuallyDisabledCamera()

    await expect(write({
      characteristics: [
        { aid, iid, value: 1 },
      ],
    })).resolves.toEqual({
      characteristics: [
        { aid, iid, status: HAPStatus.INVALID_VALUE_IN_REQUEST },
      ],
    })
    expect(changes).not.toHaveBeenCalled()
  })
})

/* A numbered camera with the capabilities block whose global operating mode service carries Manually Disabled, with the characteristic's numbers, the
 * camera's operating-mode changes a mock, and a write that goes through the accessory on one connection, an admin pairing's, as a hub's does. Manually
 * Disabled is admin-only by its definition, which refuses a write on a connection without an admin before the timed-write and value checks.
 */
function manuallyDisabledCamera(): {
  aid: number
  changes: Mock
  connection: HAPConnection
  iid: number
  write: (request: CharacteristicsWriteRequest) => Promise<unknown>
} {
  const camera = new CameraController(withCapabilities())
  const cache = new IdentifierCache(NUMBERED_USERNAME)
  const accessory = numberedAccessory(camera, cache)
  const characteristic = accessory.getService(Service.CameraGlobalOperatingMode)!.addCharacteristic(Characteristic.ManuallyDisabled)
  const connection = { username: ADMIN } as HAPConnection
  const changes = vi.fn()
  const pairings = AccessoryInfo.create(NUMBERED_USERNAME)

  pairings.addPairedClient(ADMIN, Buffer.alloc(32, 1), PermissionTypes.ADMIN)
  accessory._accessoryInfo = pairings

  // The characteristic joins after the accessory was numbered, which is why it is numbered again.
  accessory._assignIDs(cache)
  camera.on(CameraControllerEvents.OPERATING_MODE_CHANGED, changes)

  return {
    aid: accessory.aid!,
    changes,
    connection,
    iid: characteristic.iid!,
    write: async request => new Promise((resolve) => {
      // @ts-expect-error: private access
      accessory.handleSetCharacteristics(connection, request, (_error: unknown, written: unknown) => resolve(written))
    }),
  }
}
