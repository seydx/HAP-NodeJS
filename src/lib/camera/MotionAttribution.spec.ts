import type { SerializedAccessory } from '../Accessory.js'
import type { CharacteristicChange } from '../Characteristic.js'
import type { CameraControllerOptions, CameraControllerServiceMap } from '../controller/index.js'
import type { HAPConnection } from '../util/eventedhttp.js'
import type { CameraReporter } from './diagnostics/CameraReporter.js'
import type { CameraProblem } from './diagnostics/problems.js'
import type { OperatingModeChange } from './OperatingModePolicy.js'

import { Buffer } from 'node:buffer'

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import {
  createCameraControllerOptions,
  definedEntries,
  FIRST_VIDEO_SENSOR,
  handPublishedContext,
  NUMBERED_ACCESSORY_UUID,
  numberedAccessory,
  SECOND_VIDEO_SENSOR,
  twoSensorCameraOptions,
} from '../../test-utils/cameraFixtures.js'
import { detachedReporter, problemsOf } from '../../test-utils/reporterFixtures.js'
import { settle } from '../../test-utils/settle.js'
import { Accessory } from '../Accessory.js'
import { Access, Characteristic, CharacteristicEventTypes } from '../Characteristic.js'
import { CameraController, CameraControllerEvents, DoorbellController } from '../controller/index.js'
import { HAPStatus } from '../HAPServer.js'
import { AccessoryInfo, PermissionTypes } from '../model/AccessoryInfo.js'
import { IdentifierCache } from '../model/IdentifierCache.js'
import { Service, ServiceEventTypes } from '../Service.js'
import { decodeContributingSensors, encodeContributingSensors } from './capabilities/cameraSensors.js'
import { onCameraProblem } from './diagnostics/problems.js'
import { MotionAttribution } from './MotionAttribution.js'
import { CMAFRecordingManagement } from './recording/CMAFRecordingManagement.js'

// The first and the second video sensor's UUIDs in the registry's order and in lowercase, as the attribution takes them, and one no camera here has.
const FIRST = FIRST_VIDEO_SENSOR.uuid.toLowerCase()
const SECOND = SECOND_VIDEO_SENSOR.uuid.toLowerCase()
const SENSOR_UUIDS = [FIRST, SECOND]
const UNKNOWN = 'e0000009-0000-4000-8000-000000000009'
const ANOTHER_UNKNOWN = 'e000000a-0000-4000-8000-00000000000a'

const HUB = {} as HAPConnection

// The cameras a row wires, removed after it. No listener outlives its row.
const wiredCameras: CameraController[] = []

afterEach(() => {
  for (const camera of wiredCameras.splice(0)) {
    camera.handleControllerRemoved()
  }

  vi.restoreAllMocks()
})

// An attribution over the given motion sensor and the fixture's video sensors, which hears no edge of Motion Detected, its reporter one of no camera
// unless a row hands its own.
function attributed(sensor = new Service.MotionSensor('', ''), reporter: CameraReporter = detachedReporter()): { attribution: MotionAttribution, sensor: Service } {
  return {
    attribution: new MotionAttribution(sensor, SENSOR_UUIDS, reporter),
    sensor,
  }
}

// The attribution of a configured two-sensor camera whose motion sensor is the given one: each edge of Motion Detected reaches it through the camera
// controller's own listener.
function wired(sensor = new Service.MotionSensor('', '')): { attribution: MotionAttribution, camera: CameraController, sensor: Service } {
  const camera = new CameraController({
    ...twoSensorCameraOptions(),
    sensors: { motion: sensor },
  })

  wiredCameras.push(camera)
  camera.constructServices()
  camera.configureServices()

  // @ts-expect-error: private access
  return { attribution: camera.motionAttribution!, camera, sensor }
}

// The video sensors a motion sensor's Contributing Sensors lists, in its order, as the codec decodes them.
function listed(sensor: Service): string[] {
  return decodeContributingSensors(sensor.getCharacteristic(Characteristic.ContributingSensors).value as string).sensorList.map(({ sensorUUID }) => sensorUUID)
}

// Each write of Contributing Sensors and Motion Detected from here on, in the order their change events arrive.
function writesOf(sensor: Service): string[] {
  const writes: string[] = []

  sensor.getCharacteristic(Characteristic.ContributingSensors).on(CharacteristicEventTypes.CHANGE, () => writes.push('contributing sensors'))
  sensor.getCharacteristic(Characteristic.MotionDetected).on(CharacteristicEventTypes.CHANGE, () => writes.push('motion detected'))

  return writes
}

describe('motion attribution', () => {
  it('adds contributing sensors listing none to a sensor at rest, and lists every sensor in registry order on one with motion and a stale list', () => {
    const sensor = new Service.MotionSensor('', '')

    expect(sensor.testCharacteristic(Characteristic.ContributingSensors)).toBe(false)

    attributed(sensor)

    expect(sensor.testCharacteristic(Characteristic.ContributingSensors)).toBe(true)
    expect(listed(sensor)).toEqual([])

    const stale = new Service.MotionSensor('', '')
    const staleList = encodeContributingSensors({
      sensorList: [
        { sensorUUID: SECOND },
      ],
    })
    stale.updateCharacteristic(Characteristic.MotionDetected, true)
    stale.getCharacteristic(Characteristic.ContributingSensors).updateValue(staleList)

    attributed(stale)

    expect(listed(stale)).toEqual([FIRST, SECOND])
  })

  it('lists every sensor in registry order at a direct write of motion detected true', () => {
    const { sensor } = wired()

    sensor.updateCharacteristic(Characteristic.MotionDetected, true)

    expect(listed(sensor)).toEqual([FIRST, SECOND])
  })

  it('lists no sensor at a direct write of motion detected false', () => {
    const { sensor } = wired()
    sensor.updateCharacteristic(Characteristic.MotionDetected, true)

    sensor.updateCharacteristic(Characteristic.MotionDetected, false)

    expect(listed(sensor)).toEqual([])
  })

  it('writes the list before the service forwards the motion change at a direct write of motion detected, raised and cleared alike', () => {
    const { sensor } = wired()
    const forwarded: string[] = []
    sensor.on(ServiceEventTypes.CHARACTERISTIC_CHANGE, ({ characteristic }) => forwarded.push(characteristic.UUID))

    sensor.updateCharacteristic(Characteristic.MotionDetected, true)
    sensor.updateCharacteristic(Characteristic.MotionDetected, false)

    expect(forwarded).toEqual([
      Characteristic.ContributingSensors.UUID,
      Characteristic.MotionDetected.UUID,
      Characteristic.ContributingSensors.UUID,
      Characteristic.MotionDetected.UUID,
    ])
  })

  it('lists every sensor for a report of motion that names none', () => {
    const { attribution, sensor } = attributed()

    attribution.report(true)

    expect(listed(sensor)).toEqual([FIRST, SECOND])

    attribution.report(true, [SECOND])
    attribution.report(true, [])

    expect(listed(sensor)).toEqual([FIRST, SECOND])
  })

  it('lists each named sensor once in registry order whatever its case, leaving out an unknown one with one warning, and every sensor for all unknown', () => {
    const { attribution, sensor } = attributed()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    attribution.report(true, [
      SECOND_VIDEO_SENSOR.uuid,
      FIRST,
      SECOND,
      UNKNOWN,
    ])

    expect(listed(sensor)).toEqual([FIRST, SECOND])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain(UNKNOWN)

    warn.mockClear()
    attribution.report(true, [UNKNOWN, ANOTHER_UNKNOWN])

    expect(listed(sensor)).toEqual([FIRST, SECOND])
    expect(warn).toHaveBeenCalledTimes(2)
    expect(warn.mock.calls[0][0]).toContain(UNKNOWN)
    expect(warn.mock.calls[1][0]).toContain(ANOTHER_UNKNOWN)
  })

  it('rewrites the list and writes no motion detected for a report of motion while motion is detected', () => {
    const { attribution, sensor } = attributed()
    attribution.report(true)
    const writes = writesOf(sensor)

    attribution.report(true, [FIRST])

    expect(listed(sensor)).toEqual([FIRST])
    expect(writes).toEqual(['contributing sensors'])
    expect(sensor.getCharacteristic(Characteristic.MotionDetected).value).toBe(true)
  })

  it('lists no sensor and warns nothing for a report of cleared motion naming an unknown sensor', () => {
    const { attribution, sensor } = attributed()
    attribution.report(true)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    attribution.report(false, [UNKNOWN])

    expect(listed(sensor)).toEqual([])
    expect(sensor.getCharacteristic(Characteristic.MotionDetected).value).toBe(false)
    expect(warn).not.toHaveBeenCalled()
  })

  it('writes the list once and then motion detected once for a report of motion at rest', () => {
    const { attribution, sensor } = attributed()
    const writes = writesOf(sensor)

    attribution.report(true, [SECOND])

    expect(writes).toEqual(['contributing sensors', 'motion detected'])
    expect(listed(sensor)).toEqual([SECOND])
  })

  it('writes the list once and then motion detected once for a report of cleared motion while motion is detected', () => {
    const { attribution, sensor } = attributed()
    attribution.report(true)
    const writes = writesOf(sensor)

    attribution.report(false)

    expect(writes).toEqual(['contributing sensors', 'motion detected'])
    expect(listed(sensor)).toEqual([])
  })

  it('lists no sensor at a direct write of motion detected false after a report of motion naming the second sensor', () => {
    const { attribution, sensor } = wired()
    attribution.report(true, [SECOND])

    sensor.updateCharacteristic(Characteristic.MotionDetected, false)

    expect(listed(sensor)).toEqual([])
  })

  it('leaves the list at a motion detected write after its camera\'s removal, the service keeping its own listener alone', () => {
    const sensor = new Service.MotionSensor('', '')
    const motionDetected = sensor.getCharacteristic(Characteristic.MotionDetected)
    const own = motionDetected.listenerCount(CharacteristicEventTypes.CHANGE)
    const { attribution, camera } = wired(sensor)

    expect(motionDetected.listenerCount(CharacteristicEventTypes.CHANGE)).toBe(own + 1)

    attribution.report(true, [SECOND])
    camera.handleControllerRemoved()
    sensor.updateCharacteristic(Characteristic.MotionDetected, false)

    expect(motionDetected.listenerCount(CharacteristicEventTypes.CHANGE)).toBe(own)
    expect(listed(sensor)).toEqual([SECOND])
  })

  it('keeps a named list at a direct write that leaves motion detected as it stands, and writes no motion detected for cleared motion at rest', () => {
    const { attribution, sensor } = wired()
    attribution.report(true, [SECOND])

    sensor.updateCharacteristic(Characteristic.MotionDetected, true)

    expect(listed(sensor)).toEqual([SECOND])

    attribution.report(false)
    const writes = writesOf(sensor)
    attribution.report(false)

    expect(writes).toEqual(['contributing sensors'])
    expect(listed(sensor)).toEqual([])
  })

  it('lists every sensor for a report whose names are no list, and leaves out an entry that is no string, each with one warning', () => {
    const { attribution, sensor } = attributed()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    attribution.report(true, SECOND as unknown as readonly string[])

    expect(listed(sensor)).toEqual([FIRST, SECOND])
    expect(warn).toHaveBeenCalledTimes(1)

    warn.mockClear()
    attribution.report(true, [SECOND, 7] as unknown as readonly string[])

    expect(listed(sensor)).toEqual([SECOND])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('7')
  })

  it.each([
    {
      named: [UNKNOWN],
      refusal: 'an unknown sensor',
    },
    {
      named: SECOND as unknown as readonly string[],
      refusal: 'names that are no list',
    },
    {
      named: [7] as unknown as readonly string[],
      refusal: 'an entry that is no string',
    },
  ])('raises one value-refused problem at the level warning, carrying no field but its accessory, for a report naming $refusal', ({ named }) => {
    const { problems, reporter } = problemsOf()
    const { attribution } = attributed(new Service.MotionSensor('', ''), reporter)

    attribution.report(true, named)

    // Each problem is read whole, its sentence's wording aside, and a field it gains or loses is read too.
    expect(problems).toEqual([
      {
        accessoryUUID: expect.any(String),
        kind: 'value-refused',
        level: 'warning',
        sentence: expect.any(String),
      },
    ])
  })

  describe('camera controller wiring', () => {
    // The username of an accessory a row pairs and numbers, and the pairings a write arrives under. Each row numbers over an identifier cache of its own.
    const USERNAME = 'AA:BB:CC:DD:EE:01'
    const ADMIN = 'AA:BB:CC:DD:EE:02'
    const USER = 'AA:BB:CC:DD:EE:03'

    // The cameras a row builds, removed after it. No policy or attribution listener outlives its row.
    const cameras: CameraController[] = []

    afterEach(() => {
      for (const camera of cameras.splice(0)) {
        camera.handleControllerRemoved()
      }
    })

    // A camera built from the given options, by default the two-sensor camera with the capabilities block.
    function cameraOf(options: CameraControllerOptions = twoSensorCameraOptions()): CameraController {
      const camera = new CameraController(options)

      cameras.push(camera)
      return camera
    }

    // A camera's services, constructed and configured as a first run of the accessory configures them.
    function configured(camera: CameraController): CameraControllerServiceMap {
      const map = camera.constructServices()
      camera.configureServices()

      return map
    }

    // A saved accessory as a cached accessory restores at startup, its camera not yet configured.
    function cachedAccessory(saved: Accessory): Accessory {
      return Accessory.deserialize(Accessory.serialize(saved))
    }

    // Each change of Motion Detected the sensor's service forwards from here on, by its old and new values.
    function motionForwarded(sensor: Service): Pick<CharacteristicChange, 'newValue' | 'oldValue'>[] {
      const forwarded: Pick<CharacteristicChange, 'newValue' | 'oldValue'>[] = []

      sensor.on(ServiceEventTypes.CHARACTERISTIC_CHANGE, ({ characteristic, newValue, oldValue }) => {
        if (characteristic.UUID === Characteristic.MotionDetected.UUID) {
          forwarded.push({ newValue, oldValue })
        }
      })

      return forwarded
    }

    // Each way a plugin writes motion on a motion sensor's Motion Detected, or answers it to a hub's read through a read handler.
    const WRITERS = [
      {
        read: false,
        write: async (sensor: Service) => sensor.getCharacteristic(Characteristic.MotionDetected).updateValue(true),
        writer: 'updateValue of true',
      },
      {
        read: false,
        write: async (sensor: Service) => sensor.getCharacteristic(Characteristic.MotionDetected).updateValue(1),
        writer: 'updateValue of 1',
      },
      {
        read: false,
        write: async (sensor: Service) => sensor.getCharacteristic(Characteristic.MotionDetected).setValue(true),
        writer: 'setValue',
      },
      {
        read: false,
        write: async (sensor: Service) => sensor.getCharacteristic(Characteristic.MotionDetected).sendEventNotification(true),
        writer: 'sendEventNotification',
      },
      {
        read: false,
        write: async (sensor: Service) => sensor.updateCharacteristic(Characteristic.MotionDetected, true),
        writer: 'the service\'s updateCharacteristic',
      },
      {
        read: false,
        write: async (sensor: Service) => sensor.setCharacteristic(Characteristic.MotionDetected, true),
        writer: 'the service\'s setCharacteristic',
      },
      {
        read: true,
        write: async (sensor: Service) => sensor.getCharacteristic(Characteristic.MotionDetected).onGet(() => true).handleGetRequest(HUB),
        writer: 'an onGet handler\'s answer to a hub\'s read',
      },
      {
        read: true,
        write: async (sensor: Service) => sensor.getCharacteristic(Characteristic.MotionDetected)
          .on(CharacteristicEventTypes.GET, callback => callback(null, true))
          .handleGetRequest(HUB),
        writer: 'a get listener\'s answer to a hub\'s read',
      },
    ]

    it('adds contributing sensors listing none and motion enabled reading on to a block camera\'s own motion sensor', () => {
      const camera = cameraOf()
      configured(camera)
      const sensor = camera.motionService!

      expect(sensor.testCharacteristic(Characteristic.ContributingSensors)).toBe(true)
      expect(listed(sensor)).toEqual([])
      expect(sensor.getCharacteristic(Characteristic.MotionEnabled).value).toBe(true)
    })

    it('adds neither characteristic to the motion sensor of a camera without the block', () => {
      const camera = cameraOf(createCameraControllerOptions())
      configured(camera)

      expect(camera.motionService!.testCharacteristic(Characteristic.ContributingSensors)).toBe(false)
      expect(camera.motionService!.testCharacteristic(Characteristic.MotionEnabled)).toBe(false)
    })

    it('raises motion naming the second sensor and clears it, listing the second sensor and then none', () => {
      const camera = cameraOf()
      configured(camera)
      const sensor = camera.motionService!

      camera.updateMotionDetected(true, [SECOND_VIDEO_SENSOR.uuid])

      expect(listed(sensor)).toEqual([SECOND])
      expect(sensor.getCharacteristic(Characteristic.MotionDetected).value).toBe(true)

      camera.updateMotionDetected(false)

      expect(listed(sensor)).toEqual([])
      expect(sensor.getCharacteristic(Characteristic.MotionDetected).value).toBe(false)
    })

    it('hands the attribution each edge of a direct write of motion detected once, from the controller\'s one listener', () => {
      const motionChanged = vi.spyOn(MotionAttribution.prototype, 'motionChanged')
      const camera = cameraOf()
      configured(camera)
      const sensor = camera.motionService!

      sensor.updateCharacteristic(Characteristic.MotionDetected, true)

      expect(listed(sensor)).toEqual([FIRST, SECOND])

      sensor.updateCharacteristic(Characteristic.MotionDetected, false)

      expect(listed(sensor)).toEqual([])
      expect(motionChanged.mock.calls).toEqual([
        [true],
        [false],
      ])
    })

    it('hands the attribution the edge of a report once, which leaves the list the report named', () => {
      const motionChanged = vi.spyOn(MotionAttribution.prototype, 'motionChanged')
      const camera = cameraOf()
      configured(camera)
      const sensor = camera.motionService!

      camera.updateMotionDetected(true, [SECOND_VIDEO_SENSOR.uuid])

      expect(listed(sensor)).toEqual([SECOND])
      expect(motionChanged.mock.calls).toEqual([
        [true],
      ])
    })

    it('hands the attribution nothing for a repeat, and releases the controller\'s listener at a removal', () => {
      const motionChanged = vi.spyOn(MotionAttribution.prototype, 'motionChanged')
      const camera = cameraOf()
      configured(camera)
      const sensor = camera.motionService!
      const motionDetected = sensor.getCharacteristic(Characteristic.MotionDetected)
      const listening = motionDetected.listenerCount(CharacteristicEventTypes.CHANGE)
      camera.updateMotionDetected(true, [SECOND_VIDEO_SENSOR.uuid])
      motionChanged.mockClear()

      sensor.updateCharacteristic(Characteristic.MotionDetected, true)
      camera.updateMotionDetected(true, [SECOND_VIDEO_SENSOR.uuid])

      expect(motionChanged).not.toHaveBeenCalled()
      expect(listed(sensor)).toEqual([SECOND])

      camera.handleControllerRemoved()

      expect(motionDetected.listenerCount(CharacteristicEventTypes.CHANGE)).toBe(listening - 1)
    })

    it('writes motion detected alone on a camera without the block', () => {
      const camera = cameraOf(createCameraControllerOptions())
      configured(camera)

      camera.updateMotionDetected(true, [SECOND_VIDEO_SENSOR.uuid])

      expect(camera.motionService!.getCharacteristic(Characteristic.MotionDetected).value).toBe(true)
      expect(camera.motionService!.testCharacteristic(Characteristic.ContributingSensors)).toBe(false)
    })

    it('warns once and changes nothing for a motion update on a camera without a motion sensor', () => {
      // A camera with the block needs its motion sensor unless it is a doorbell, which is why the camera without one is a doorbell with the block.
      const camera = new DoorbellController({
        ...twoSensorCameraOptions(),
        sensors: { occupancy: true },
      })

      cameras.push(camera)

      const map = configured(camera)
      const before = camera.serialize()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      camera.updateMotionDetected(true, [FIRST])

      expect(warn).toHaveBeenCalledTimes(1)
      expect(camera.motionService).toBeUndefined()
      expect(Object.values(map).some(service => service?.UUID === Service.MotionSensor.UUID)).toBe(false)
      expect(camera.serialize()).toEqual(before)
    })

    it('reports a motion update on a camera with the block and without a motion sensor as a refused value, printed bare before its configure and '
      + 'published on its accessory\'s channel once it holds that accessory and the channel has a subscriber', async () => {
      const sentence = 'The camera has no motion sensor, which means the motion update reaches nothing.'
      const camera = new DoorbellController({
        ...twoSensorCameraOptions(),
        sensors: { occupancy: true },
      })
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const problems: CameraProblem[] = []

      cameras.push(camera)
      camera.updateMotionDetected(true)

      expect(warn.mock.calls).toEqual([
        [sentence],
      ])

      configured(camera)
      handPublishedContext(camera)

      const subscription = onCameraProblem(NUMBERED_ACCESSORY_UUID, problem => problems.push(problem))

      onTestFinished(() => {
        subscription[Symbol.dispose]()
      })
      camera.updateMotionDetected(true, [FIRST])
      await settle()

      expect(problems).toEqual([
        {
          accessoryUUID: NUMBERED_ACCESSORY_UUID,
          kind: 'value-refused',
          level: 'warning',
          sentence,
        },
      ])
      expect(warn).toHaveBeenCalledOnce()
    })

    it('adds each characteristic only the block adds to a plugin\'s own motion sensor and removes them from it at a restore without the block, where a '
      + 'camera that never had the block keeps what the plugin gave its sensor', () => {
      const supplied = new Service.MotionSensor('', '')
      const map = configured(cameraOf({
        ...twoSensorCameraOptions(),
        sensors: { motion: supplied, occupancy: true },
      }))

      expect(supplied.testCharacteristic(Characteristic.ContributingSensors)).toBe(true)
      expect(supplied.testCharacteristic(Characteristic.MotionEnabled)).toBe(true)

      const legacy = cameraOf({
        ...createCameraControllerOptions(),
        sensors: { motion: supplied, occupancy: true },
      })
      legacy.initWithServices(definedEntries(map))
      legacy.configureServices()

      expect(legacy.motionService).toBe(supplied)
      expect(supplied.testCharacteristic(Characteristic.ContributingSensors)).toBe(false)
      expect(supplied.testCharacteristic(Characteristic.MotionEnabled)).toBe(false)

      // A plugin's own sensor on a camera that never had the block carries the Motion Enabled its plugin gave it, and the map that camera saved carries no
      // key under the capability prefix.
      const own = new Service.MotionSensor('', '')
      own.getCharacteristic(Characteristic.MotionEnabled)
      const ownOptions = {
        ...createCameraControllerOptions(),
        sensors: { motion: own, occupancy: true },
      }
      const legacySaved = definedEntries(configured(cameraOf(ownOptions)))

      cameraOf(ownOptions).initWithServices(legacySaved)

      expect(Object.keys(legacySaved).filter(key => key.startsWith('cameraCapabilities:'))).toEqual([])
      expect(own.testCharacteristic(Characteristic.MotionEnabled)).toBe(true)
    })

    it('adopts a block camera\'s saved owned sensor a plugin hands back as its own at a restore without the block, removing each characteristic only the '
      + 'block adds', () => {
      const saved = definedEntries(configured(cameraOf()))
      const owned = saved.motionService!

      const restored = cameraOf({
        ...createCameraControllerOptions(),
        sensors: { motion: owned, occupancy: true },
      })
      restored.initWithServices(saved)

      expect(restored.motionService).toBe(owned)
      expect(owned.testCharacteristic(Characteristic.ContributingSensors)).toBe(false)
      expect(owned.testCharacteristic(Characteristic.MotionEnabled)).toBe(false)
    })

    it('drops each characteristic only the block adds from an owned sensor a block camera saved at a restore without the block, and keeps a legacy camera\'s', () => {
      const saved = definedEntries(configured(cameraOf()))
      const owned = saved.motionService!

      expect(owned.testCharacteristic(Characteristic.ContributingSensors)).toBe(true)
      expect(owned.testCharacteristic(Characteristic.MotionEnabled)).toBe(true)

      const restored = cameraOf(createCameraControllerOptions())
      restored.initWithServices(saved)

      expect(restored.motionService).toBe(owned)
      expect(owned.testCharacteristic(Characteristic.ContributingSensors)).toBe(false)
      expect(owned.testCharacteristic(Characteristic.MotionEnabled)).toBe(false)

      // A legacy camera's plugin gave its own sensor Motion Enabled, and the map it saved carries no key under the capability prefix.
      const legacySaved = definedEntries(configured(cameraOf(createCameraControllerOptions())))
      const legacy = legacySaved.motionService!
      legacy.getCharacteristic(Characteristic.MotionEnabled)

      expect(Object.keys(legacySaved).filter(key => key.startsWith('cameraCapabilities:'))).toEqual([])

      cameraOf(createCameraControllerOptions()).initWithServices(legacySaved)

      expect(legacy.testCharacteristic(Characteristic.MotionEnabled)).toBe(true)
    })

    it('reports motion enabled for a hub write, a factory reset and a restore, each under its reason, and serializes the value each leaves', async () => {
      const camera = cameraOf()
      configured(camera)
      const motionEnabled = camera.motionService!.getCharacteristic(Characteristic.MotionEnabled)
      const changes: OperatingModeChange[] = []
      camera.on(CameraControllerEvents.OPERATING_MODE_CHANGED, change => changes.push(change))
      const heard = (): OperatingModeChange[] => changes.filter(({ field }) => field === 'motionEnabled')

      await motionEnabled.handleSetRequest(false, HUB)

      expect(heard()).toEqual([
        { field: 'motionEnabled', value: false, reason: 'write' },
      ])
      expect(camera.serialize()!.operatingMode!.motionEnabled).toBe(false)

      camera.handleFactoryReset()

      expect(heard().at(-1)).toEqual({ field: 'motionEnabled', value: true, reason: 'reset' })
      expect(camera.serialize()!.operatingMode!.motionEnabled).toBe(true)

      camera.deserialize({
        streamManagements: [],
        operatingMode: {
          ...camera.serialize()!.operatingMode!,
          motionEnabled: false,
        },
      })

      expect(heard().at(-1)).toEqual({ field: 'motionEnabled', value: false, reason: 'restore' })
      expect(heard()).toHaveLength(3)
      expect(camera.serialize()!.operatingMode!.motionEnabled).toBe(false)
      expect(motionEnabled.value).toBe(false)
    })

    it('refuses a user pairing\'s write of a motion enabled cached without the admin-only mark, leaving the value and the policy', async () => {
      // The accessory as its cache holds it once saved with no admin-only mark on Motion Enabled, read back through the cache's JSON.
      const json = JSON.parse(JSON.stringify(Accessory.serialize(numberedAccessory(cameraOf())))) as SerializedAccessory
      const sensor = json.services.find(service => service.UUID === Service.MotionSensor.UUID)!
      const saved = sensor.characteristics.find(characteristic => characteristic.UUID === Characteristic.MotionEnabled.UUID)!

      delete saved.props.adminOnlyAccess

      const restored = Accessory.deserialize(json)
      const motionEnabled = restored.getService(Service.MotionSensor)!.getCharacteristic(Characteristic.MotionEnabled)

      expect(motionEnabled.props.adminOnlyAccess).toEqual([Access.WRITE])

      const camera = cameraOf()
      const accessory = numberedAccessory(camera, new IdentifierCache(USERNAME), restored)
      const changes = vi.fn()
      camera.on(CameraControllerEvents.OPERATING_MODE_CHANGED, changes)
      const pairings = AccessoryInfo.create(USERNAME)
      pairings.addPairedClient(ADMIN, Buffer.alloc(32, 1), PermissionTypes.ADMIN)
      pairings.addPairedClient(USER, Buffer.alloc(32, 2), PermissionTypes.USER)
      accessory._accessoryInfo = pairings

      const response = await new Promise((resolve) => {
        // @ts-expect-error: private access
        accessory.handleSetCharacteristics({ username: USER } as HAPConnection, {
          characteristics: [
            { aid: accessory.aid!, iid: motionEnabled.iid!, value: false },
          ],
        }, (_error: unknown, written: unknown) => resolve(written))
      })

      expect(response).toEqual({
        characteristics: [
          { aid: accessory.aid, iid: motionEnabled.iid, status: HAPStatus.INSUFFICIENT_PRIVILEGES },
        ],
      })
      expect(motionEnabled.props.adminOnlyAccess).toEqual([Access.WRITE])
      expect(motionEnabled.value).toBe(true)
      expect(camera.serialize()!.operatingMode!.motionEnabled).toBe(true)
      expect(changes).not.toHaveBeenCalled()
    })

    it('leaves motion detected and motion enabled their service\'s listener alone after a removal, a motion detected write rewriting no list', () => {
      const camera = cameraOf()
      configured(camera)
      const sensor = camera.motionService!
      camera.updateMotionDetected(true, [SECOND])

      camera.handleControllerRemoved()

      expect(sensor.getCharacteristic(Characteristic.MotionDetected).listenerCount(CharacteristicEventTypes.CHANGE)).toBe(1)
      expect(sensor.getCharacteristic(Characteristic.MotionEnabled).listenerCount(CharacteristicEventTypes.CHANGE)).toBe(1)

      sensor.updateCharacteristic(Characteristic.MotionDetected, false)

      expect(listed(sensor)).toEqual([SECOND])
    })

    it.each(WRITERS)('stores motion written by $writer while motion enabled reads on, the service forwarding one change to it', async ({ write }) => {
      const camera = cameraOf()
      configured(camera)
      const sensor = camera.motionService!
      const forwarded = motionForwarded(sensor)

      await write(sensor)

      expect(sensor.getCharacteristic(Characteristic.MotionDetected).value).toBe(true)
      expect(forwarded).toEqual([
        {
          newValue: true,
          oldValue: false,
        },
      ])
    })

    it('stores motion written on its motion detected after a removal, whatever motion enabled is written to after it', () => {
      const camera = cameraOf()
      configured(camera)
      const sensor = camera.motionService!

      // Motion Enabled reads on as configured, so only a write of off after the removal shows a guard left behind.
      camera.handleControllerRemoved()
      sensor.getCharacteristic(Characteristic.MotionEnabled).updateValue(false)

      const forwarded = motionForwarded(sensor)

      sensor.getCharacteristic(Characteristic.MotionDetected).updateValue(true)

      expect(sensor.getCharacteristic(Characteristic.MotionDetected).value).toBe(true)
      expect(forwarded).toEqual([
        {
          newValue: true,
          oldValue: false,
        },
      ])
    })

    it('adopts a cached owned sensor with one of each characteristic, its cached motion enabled off standing until the restore writes the field', () => {
      const saved = numberedAccessory(cameraOf())
      saved.getService(Service.MotionSensor)!.getCharacteristic(Characteristic.MotionEnabled).updateValue(false)
      const camera = cameraOf()
      const sensor = numberedAccessory(camera, new IdentifierCache(USERNAME), cachedAccessory(saved)).getService(Service.MotionSensor)!
      const motionEnabled = sensor.getCharacteristic(Characteristic.MotionEnabled)

      expect(sensor.characteristics.filter(({ UUID }) => UUID === Characteristic.ContributingSensors.UUID)).toHaveLength(1)
      expect(sensor.characteristics.filter(({ UUID }) => UUID === Characteristic.MotionEnabled.UUID)).toHaveLength(1)
      expect(motionEnabled.value).toBe(false)

      camera.deserialize({
        streamManagements: [],
        operatingMode: {
          ...camera.serialize()!.operatingMode!,
          motionEnabled: true,
        },
      })

      expect(motionEnabled.value).toBe(true)
    })

    describe('motion enabled off', () => {
      /* A cached accessory saved with its motion standing and its Motion Enabled as the row asks, each written into its serialized form, since the saved
       * camera's guard stores no motion written while Motion Enabled reads off, and a fresh camera configured on it, as a cached accessory restores at
       * startup with no stored operating mode.
       */
      function restoredStanding(motionEnabled: boolean): { camera: CameraController, sensor: Service } {
        const serialized = Accessory.serialize(numberedAccessory(cameraOf()))
        const savedSensor = serialized.services.find(({ UUID }) => UUID === Service.MotionSensor.UUID)!

        for (const characteristic of savedSensor.characteristics) {
          if (characteristic.UUID === Characteristic.MotionDetected.UUID) {
            characteristic.value = true
          }

          if (characteristic.UUID === Characteristic.MotionEnabled.UUID) {
            characteristic.value = motionEnabled
          }
        }

        const camera = cameraOf()

        return {
          camera,
          sensor: numberedAccessory(camera, new IdentifierCache(USERNAME), Accessory.deserialize(serialized)).getService(Service.MotionSensor)!,
        }
      }

      it('holds back reported motion and motion written directly, writing no characteristic and raising no problem for a refused report, and lets a '
        + 'reported clear through', async () => {
        const camera = cameraOf()
        configured(camera)
        const sensor = camera.motionService!

        await sensor.getCharacteristic(Characteristic.MotionEnabled).handleSetRequest(false, HUB)

        const writes = writesOf(sensor)
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

        // The refused report names a sensor the camera does not have beside its own, and reads neither.
        camera.updateMotionDetected(true, [SECOND_VIDEO_SENSOR.uuid, UNKNOWN])

        expect(writes).toEqual([])
        expect(warn).not.toHaveBeenCalled()
        expect(sensor.getCharacteristic(Characteristic.MotionDetected).value).toBe(false)

        // Motion the plugin writes directly is stored as no motion, and a reported clear lists none.
        sensor.updateCharacteristic(Characteristic.MotionDetected, true)

        expect(sensor.getCharacteristic(Characteristic.MotionDetected).value).toBe(false)

        camera.updateMotionDetected(false)

        expect(sensor.getCharacteristic(Characteristic.MotionDetected).value).toBe(false)
        expect(listed(sensor)).toEqual([])
      })

      it.each(WRITERS)('stores no motion for motion written by $writer, which the clip path does not hear and a read answers as none', async ({
        read,
        write,
      }) => {
        const camera = cameraOf()
        configured(camera)
        const sensor = camera.motionService!

        await sensor.getCharacteristic(Characteristic.MotionEnabled).handleSetRequest(false, HUB)

        const clip = vi.spyOn(CMAFRecordingManagement.prototype, 'motionChanged')
        const forwarded = motionForwarded(sensor)
        const motionDetected = sensor.getCharacteristic(Characteristic.MotionDetected)

        await write(sensor)

        expect(motionDetected.value).toBe(false)
        // A write forwards one change of no motion to no motion, and a read handler's answer forwards none.
        expect(forwarded).toEqual(read
          ? []
          : [
              {
                newValue: false,
                oldValue: false,
              },
            ])
        expect(listed(sensor)).toEqual([])
        expect(clip).not.toHaveBeenCalled()
        expect(await motionDetected.handleGetRequest(HUB)).toBe(false)
      })

      it('answers no motion to a hub\'s read of motion assigned directly to motion detected\'s value, with no read handler', async () => {
        const camera = cameraOf()
        configured(camera)
        const sensor = camera.motionService!
        const motionDetected = sensor.getCharacteristic(Characteristic.MotionDetected)

        await sensor.getCharacteristic(Characteristic.MotionEnabled).handleSetRequest(false, HUB)
        motionDetected.value = true

        expect(await motionDetected.handleGetRequest(HUB)).toBe(false)
      })

      it('clears standing motion at a hub write of motion enabled off, writing an empty list and then motion detected false, and hands the clip path '
        + 'the clear', async () => {
        const clip = vi.spyOn(CMAFRecordingManagement.prototype, 'motionChanged')
        const camera = cameraOf()
        configured(camera)
        const sensor = camera.motionService!

        camera.updateMotionDetected(true, [SECOND_VIDEO_SENSOR.uuid])

        const writes = writesOf(sensor)

        await sensor.getCharacteristic(Characteristic.MotionEnabled).handleSetRequest(false, HUB)

        expect(writes).toEqual(['contributing sensors', 'motion detected'])
        expect(listed(sensor)).toEqual([])
        expect(sensor.getCharacteristic(Characteristic.MotionDetected).value).toBe(false)
        expect(clip.mock.calls).toEqual([
          [true],
          [false],
        ])
      })

      it('clears the motion a cached accessory restored standing at a restore of motion enabled off', () => {
        const { camera, sensor } = restoredStanding(true)

        expect(sensor.getCharacteristic(Characteristic.MotionDetected).value).toBe(true)
        expect(listed(sensor)).toEqual([FIRST, SECOND])

        camera.deserialize({
          streamManagements: [],
          operatingMode: {
            ...camera.serialize()!.operatingMode!,
            motionEnabled: false,
          },
        })

        expect(sensor.getCharacteristic(Characteristic.MotionDetected).value).toBe(false)
        expect(listed(sensor)).toEqual([])
      })

      it('clears the motion a cached accessory restored standing beside motion enabled off at its configure, with no stored operating mode', () => {
        const { sensor } = restoredStanding(false)

        expect(sensor.getCharacteristic(Characteristic.MotionEnabled).value).toBe(false)
        expect(sensor.getCharacteristic(Characteristic.MotionDetected).value).toBe(false)
        expect(listed(sensor)).toEqual([])
      })

      it('raises nothing as motion enabled turns on again, and the next report of motion passes', async () => {
        const camera = cameraOf()
        configured(camera)
        const sensor = camera.motionService!
        const motionEnabled = sensor.getCharacteristic(Characteristic.MotionEnabled)

        await motionEnabled.handleSetRequest(false, HUB)
        camera.updateMotionDetected(true)

        const writes = writesOf(sensor)

        await motionEnabled.handleSetRequest(true, HUB)

        expect(writes).toEqual([])
        expect(sensor.getCharacteristic(Characteristic.MotionDetected).value).toBe(false)

        camera.updateMotionDetected(true, [SECOND_VIDEO_SENSOR.uuid])

        expect(sensor.getCharacteristic(Characteristic.MotionDetected).value).toBe(true)
        expect(listed(sensor)).toEqual([SECOND])
      })
    })

    it('serializes the base fields alone in the operating mode of a camera without the block', () => {
      const camera = cameraOf(createCameraControllerOptions())
      configured(camera)

      expect(Object.keys(camera.serialize()!.operatingMode!)).toEqual([
        'recordingActive',
        'recordingAudioActive',
        'eventSnapshotsActive',
        'homeKitCameraActive',
        'periodicSnapshotsActive',
      ])
    })
  })
})
