import type { Server } from 'node:net'
import type { Mock, MockInstance } from 'vitest'

import type { HeldWrites } from '../test-utils/storeFixtures.js'
import type {
  AccessoriesResponse,
  CharacteristicJsonObject,
  CharacteristicReadData,
  CharacteristicsReadRequest,
  CharacteristicsReadResponse,
  CharacteristicsWriteRequest,
  CharacteristicsWriteResponse,
  CharacteristicValue,
  CharacteristicWriteData,
  InterfaceName,
  IPAddress,
  ResourceRequest,
} from '../types.js'
import type { PublishInfo } from './Accessory.js'
import type {
  CharacteristicGetCallback,
  CharacteristicSetCallback,
} from './Characteristic.js'
import type { Controller, ControllerAccessoryContext, ControllerIdentifier, ControllerServiceMap, SerializableController } from './controller/index.js'
import type { IdentifyCallback } from './HAPServer.js'
import type { PairingInformation } from './model/AccessoryInfo.js'

import { Buffer } from 'node:buffer'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { format } from 'node:util'

import createDebug from 'debug'
import tweetnacl from 'tweetnacl'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import {
  bufferCamera,
  capabilitiesCameraOptions,
  createCameraControllerOptions,
  FIRST_VIDEO_SENSOR,
  idleStreaming,
  MOCK_IMAGE,
  snapshotFunction,
} from '../test-utils/cameraFixtures.js'
import { CertificateAuthority } from '../test-utils/certificateAuthority.js'
import { buildEmitterConnection } from '../test-utils/connectionFixtures.js'
import { setupWrite } from '../test-utils/dataStreamClient.js'
import { HAPHTTPClient } from '../test-utils/HAPHTTPClient.js'
import { hubWrite, unreadableWriteSentence } from '../test-utils/hubWrite.js'
import { PairVerifyClient } from '../test-utils/PairVerifyClient.js'
import { deferred, settle, until } from '../test-utils/settle.js'
import { failedWriteWarning, failWrites, holdWrites, storeDirectory, storedText } from '../test-utils/storeFixtures.js'
import {
  ResourceRequestType,
} from '../types.js'
import { Accessory, AccessoryEventTypes, Categories, CharacteristicWarningType, MDNSAdvertiser } from './Accessory.js'
import { AvahiAdvertiser, BonjourHAPAdvertiser, CiaoAdvertiser } from './Advertiser.js'
import { Bridge } from './Bridge.js'
import {
  Access,
  Characteristic,
  CharacteristicEventTypes,
  Formats,
  Perms,
  Units,
} from './Characteristic.js'
import { CameraController, DoorbellController } from './controller/index.js'
import { HAPHTTPCode, HAPServer, HAPStatus, TLVErrorCode } from './HAPServer.js'
import { AccessoryInfo, PermissionTypes } from './model/AccessoryInfo.js'
import { ControllerStorage } from './model/ControllerStorage.js'
import { HAPStorage } from './model/HAPStorage.js'
import { IdentifierCache } from './model/IdentifierCache.js'
import { RecordingProvisioning } from './model/RecordingProvisioning.js'
import { Service } from './Service.js'
import { AccessControlManagement } from './tv/AccessControlManagement.js'
import { EventedHTTPServer, HAPConnection, HAPConnectionEvent } from './util/eventedhttp.js'
import { HapStatusError } from './util/hapStatusError.js'
import { awaitEventOnce, PromiseTimeout } from './util/promise-utils.js'
import * as uuid from './util/uuid.js'
import { toShortForm } from './util/uuid.js'

describe('Accessory', () => {
  const TEST_DISPLAY_NAME = 'Test Accessory'
  const TEST_UUID = uuid.generate('HAP-NODEJS-TEST-ACCESSORY!')

  let accessory: Accessory
  let connection: HAPConnection

  const serverUsername = 'AB:CD:EF:00:11:22'
  const clientUsername0 = 'AB:CD:EF:00:11:23'
  let clientPublicKey0: Buffer
  const clientUsername1 = 'AB:CD:EF:00:11:24'
  let clientPublicKey1: Buffer

  let accessoryInfoUnpaired: AccessoryInfo
  let accessoryInfoPaired: AccessoryInfo
  const saveMock: Mock = vi.fn()

  let callback: Mock
  // a void promise to wait for the above callback to be called!
  let callbackPromise: Promise<void>

  beforeEach(() => {
    clientPublicKey0 = crypto.randomBytes(32)
    clientPublicKey1 = crypto.randomBytes(32)

    accessoryInfoUnpaired = AccessoryInfo.create(serverUsername)
    // @ts-expect-error: private access
    accessoryInfoUnpaired.setupID = Accessory._generateSetupID()
    accessoryInfoUnpaired.displayName = 'Outlet'
    accessoryInfoUnpaired.category = 7
    accessoryInfoUnpaired.pincode = ' 031-45-154'
    accessoryInfoUnpaired.save = saveMock

    accessoryInfoPaired = AccessoryInfo.create(serverUsername)
    // @ts-expect-error: private access
    accessoryInfoPaired.setupID = Accessory._generateSetupID()
    accessoryInfoPaired.displayName = 'Outlet'
    accessoryInfoPaired.category = 7
    accessoryInfoPaired.pincode = ' 031-45-154'
    accessoryInfoPaired.addPairedClient(clientUsername0, clientPublicKey0, PermissionTypes.ADMIN)
    accessoryInfoPaired.save = saveMock

    // ensure we start with a clean Accessory for every test
    Accessory.cleanupAccessoryData(serverUsername)
    accessory = new Accessory(TEST_DISPLAY_NAME, TEST_UUID)

    connection = {
      username: clientUsername0,

    } as any

    callback = vi.fn()
    const originalReset = callback.mockReset
    callback.mockReset = () => {
      const resetResult = originalReset()
      callbackPromise = new Promise((resolve) => {
        callback.mockImplementationOnce(() => resolve())
      })
      return resetResult
    }

    callback.mockReset()

    saveMock.mockReset()
  })

  afterEach(async () => {
    await accessory?.unpublish()
    await accessory?.destroy()
  })

  describe('constructor', () => {
    it('fail to load with no display name', () => {
      expect(() => new Accessory('', ''))
        .toThrow('non-empty displayName')
    })

    it('fail to load with no UUID', () => {
      expect(() => new Accessory('Test', ''))
        .toThrow('valid UUID')
    })

    it('fail to load with an invalid UUID', () => {
      expect(() => new Accessory('Test', 'test'))
        .toThrow('not a valid UUID')
    })

    it('controllerStorage is constructed with the accessory UUID (homebridge#3928)', () => {
      // Regression: prior to the fix, `controllerStorage` was a class-field
      // initialiser that ran before `this.UUID` was assigned (under
      // target: ES2022 / native class fields), so the storage object
      // captured `undefined` as its accessory UUID. Constructing it in
      // the constructor body, after UUID validation, prevents this.
      // @ts-expect-error: private access
      expect(accessory.controllerStorage.accessoryUUID).toBe(TEST_UUID)
    })
  })

  describe('handling services', () => {
    it('addService', () => {
      const existingCount = 1 // accessoryInformation service; protocolInformation is only added on publish

      const instance = new Service.Switch('Switch')
      expect(accessory.services.length).toEqual(existingCount)

      const switchService = accessory.addService(instance)
      expect(accessory.services.length).toEqual(existingCount + 1)
      expect(accessory.services.includes(instance)).toBeTruthy()
      expect(switchService).toBe(instance)

      const outletService = accessory.addService(Service.Outlet, 'Outlet')
      expect(outletService.displayName).toEqual('Outlet')
      expect(accessory.services.length).toEqual(existingCount + 2)
      expect(accessory.services.includes(outletService)).toBeTruthy()

      // CHECKING DUPLICATES
      const instance0 = new Service.Switch('Switch1')
      expect(() => accessory.addService(instance0)).toThrow()

      const instance1 = accessory.addService(Service.Switch, 'Switch2', 'subtype')
      expect(instance1.displayName).toEqual('Switch2')
      expect(() => accessory.addService(Service.Switch, 'Switch3', 'subtype')).toThrow()

      expect(accessory.getService(Service.Switch))
        .toBe(instance)
      expect(accessory.getService('Switch'))
        .toBe(instance)

      expect(accessory.getServiceById(Service.Switch, 'subtype'))
        .toBe(instance1)
      expect(accessory.getServiceById('Switch2', 'subtype'))
        .toBe(instance1)
      expect(accessory.getServiceById('Switch3', 'subtype'))
        .toBeUndefined()
    })

    it('removeService', () => {
      const existingCount = 1 // accessoryInformation service; protocolInformation is only added on publish

      const instance = new Service.Switch('Switch')
      instance.setPrimaryService()
      expect(accessory.services.length).toEqual(existingCount)

      accessory.addService(instance)
      expect(accessory.services.length).toEqual(existingCount + 1)

      const outlet = accessory.addService(Service.Outlet)
      outlet.addLinkedService(instance)
      expect(accessory.services.length).toEqual(existingCount + 2)

      accessory.removeService(instance)
      expect(accessory.services.length).toEqual(existingCount + 1)
      expect(accessory.services.includes(instance)).toBeFalsy()

      // HANDLING PRIMARY AND LINKED SERVICES
      // @ts-expect-error: private access
      expect(accessory.primaryService).toBe(undefined)
      expect(instance.isPrimaryService).toBeTruthy()
      expect(outlet.linkedServices.length).toEqual(0)
    })

    it('primary service handling', () => {
      const instance = new Service.Switch('Switch')
      instance.setPrimaryService()
      accessory.addService(instance)

      // @ts-expect-error: private access
      expect(accessory.primaryService).toBe(instance)

      const outlet = new Service.Outlet('Outlet')
      outlet.setPrimaryService()
      accessory.addService(outlet)

      // @ts-expect-error: private access
      expect(accessory.primaryService).toBe(outlet)
      expect(instance.isPrimaryService).toBeFalsy()
      expect(outlet.isPrimaryService).toBeTruthy()

      instance.setPrimaryService()
      // @ts-expect-error: private access
      expect(accessory.primaryService).toBe(instance)
      expect(instance.isPrimaryService).toBeTruthy()
      expect(outlet.isPrimaryService).toBeFalsy()

      instance.setPrimaryService(false)
      // @ts-expect-error: private access
      expect(accessory.primaryService).toBe(undefined)
      expect(instance.isPrimaryService).toBeFalsy()
      expect(outlet.isPrimaryService).toBeFalsy()
    })
  })

  describe('bridged accessories', () => {
    it('should keep the listeners of the plugin when a bridged accessory is removed', () => {
      const bridge = new Bridge('TestBridge', uuid.generate('bridge listener test'))
      const bridged = new Accessory('Bridged', uuid.generate('bridged with listeners'))
      const identify = vi.fn()
      bridged.on(AccessoryEventTypes.IDENTIFY, identify)

      bridge.addBridgedAccessory(bridged)
      const whileBridged = bridged.listenerCount(AccessoryEventTypes.SERVICE_CONFIGURATION_CHANGE)
      bridge.removeBridgedAccessory(bridged)

      expect(bridged.listenerCount(AccessoryEventTypes.IDENTIFY)).toBe(1)
      // what the bridge added itself is gone again, also after it was bridged a second time
      expect(bridged.listenerCount(AccessoryEventTypes.SERVICE_CONFIGURATION_CHANGE)).toBe(whileBridged - 1)
      bridge.addBridgedAccessory(bridged)
      expect(bridged.listenerCount(AccessoryEventTypes.SERVICE_CONFIGURATION_CHANGE)).toBe(whileBridged)
      expect(bridged.listenerCount(AccessoryEventTypes.CHARACTERISTIC_WARNING)).toBe(1)
    })

    it('should refuse a second bridged accessory with the same UUID', () => {
      const bridge = new Bridge('TestBridge', uuid.generate('bridge duplicate uuid test'))
      const sharedUUID = uuid.generate('bridged twice')
      bridge.addBridgedAccessory(new Accessory('One', sharedUUID))

      expect(() => bridge.addBridgedAccessory(new Accessory('Two', sharedUUID)))
        .toThrow(/Cannot bridge Two: an accessory with the same UUID .* is already bridged/)
      expect(bridge.bridgedAccessories).toHaveLength(1)
    })

    it('addBridgedAccessory', () => {
      const bridge = new Bridge('TestBridge', uuid.generate('bridge test'))

      bridge.addBridgedAccessories([accessory])
      expect(bridge.bridged).toBeFalsy()
      expect(bridge.bridge).toBeUndefined()
      expect(accessory.bridged).toBeTruthy()
      expect(accessory.bridge).toBe(bridge)

      expect(bridge.getPrimaryAccessory()).toBe(bridge)
      expect(accessory.getPrimaryAccessory()).toBe(bridge)

      expect(bridge.bridgedAccessories.includes(accessory)).toBeTruthy()

      expect(() => bridge.addBridgedAccessory(accessory)).toThrow()
      expect(() => bridge.addBridgedAccessory(new Bridge('asdf', uuid.generate('asdf'))))
        .toThrow()
    })

    it('removeBridgedAccessory', () => {
      const bridge = new Bridge('TestBridge', uuid.generate('bridge test'))

      const validate = () => {
        expect(bridge.bridged).toBeFalsy()
        expect(bridge.bridge).toBeUndefined()
        expect(accessory.bridged).toBeFalsy()
        expect(accessory.bridge).toBeUndefined()

        expect(bridge.getPrimaryAccessory()).toBe(bridge)
        expect(accessory.getPrimaryAccessory()).toBe(accessory)

        expect(bridge.bridgedAccessories.includes(accessory)).toBeFalsy()
      }

      bridge.addBridgedAccessories([accessory])
      bridge.removeBridgedAccessory(accessory)
      validate()

      bridge.addBridgedAccessories([accessory])
      bridge.removeBridgedAccessories([accessory])
      validate()

      bridge.addBridgedAccessories([accessory])
      bridge.removeAllBridgedAccessories()
      validate()

      expect(() => bridge.removeBridgedAccessory(accessory)).toThrow()
    })

    it('getAccessoryByAID', () => {
      const bridge = new Bridge('TestBridge', uuid.generate('bridge test'))
      bridge.addBridgedAccessory(accessory)

      bridge._identifierCache = new IdentifierCache(serverUsername)
      bridge._assignIDs(bridge._identifierCache)

      // @ts-expect-error: private access
      expect(bridge.getAccessoryByAID(1)).toBe(bridge)
      // @ts-expect-error: private access
      expect(bridge.getAccessoryByAID(2)).toBe(accessory)
      // @ts-expect-error: private access
      expect(accessory.getAccessoryByAID(2)).toBe(accessory)
    })

    it('removing a bridged accessory drops the event registrations of connected clients', async () => {
      const bridge = new Bridge('TestBridge', uuid.generate('bridge test'))
      bridge._identifierCache = new IdentifierCache(serverUsername)
      const registeredEvents = new Set<string>()
      const client = {
        username: clientUsername0,
        registeredEvents,
        enableEventNotifications: (aid: number, iid: number) => registeredEvents.add(`${aid}.${iid}`),
        disableEventNotifications: (aid: number, iid: number) => registeredEvents.delete(`${aid}.${iid}`),
        hasEventNotifications: (aid: number, iid: number) => registeredEvents.has(`${aid}.${iid}`),
      } as unknown as HAPConnection
      bridge._server = {
        disableEventNotificationsForAccessory: (aid: number) => HAPConnection.prototype.disableEventNotificationsForAccessory.call(client, aid),
      } as unknown as HAPServer

      const subscribe = async (target: Accessory, characteristic: Characteristic) => {
        const done = vi.fn()
        // @ts-expect-error: private access
        bridge.handleSetCharacteristics(client, {
          characteristics: [
            { aid: target.aid!, iid: characteristic.iid!, ev: true },
          ],
        }, done)
        await vi.waitFor(() => expect(done).toHaveBeenCalled())
      }

      const on = accessory.addService(Service.Switch, 'Switch').getCharacteristic(Characteristic.On)
      bridge.addBridgedAccessory(accessory)
      bridge._assignIDs(bridge._identifierCache)
      const unsubscribed = vi.fn()
      on.on(CharacteristicEventTypes.UNSUBSCRIBE, unsubscribed)
      await subscribe(accessory, on)

      bridge.removeBridgedAccessory(accessory)
      expect(registeredEvents.size).toBe(0)
      expect(unsubscribed).toHaveBeenCalledTimes(1)

      // a replacement under the same UUID gets the same ids, and must see the client subscribe again
      const replacement = new Accessory(TEST_DISPLAY_NAME, TEST_UUID)
      const replacementOn = replacement.addService(Service.Switch, 'Switch').getCharacteristic(Characteristic.On)
      bridge.addBridgedAccessory(replacement)
      bridge._assignIDs(bridge._identifierCache)
      expect(replacementOn.iid).toBe(on.iid)
      const subscribed = vi.fn()
      replacementOn.on(CharacteristicEventTypes.SUBSCRIBE, subscribed)
      await subscribe(replacement, replacementOn)
      expect(subscribed).toHaveBeenCalledTimes(1)
    })

    it('slow and timed out handlers are reported through the bridged accessory', async () => {
      vi.useFakeTimers()

      try {
        const bridge = new Bridge('TestBridge', uuid.generate('bridge test'))
        const on = accessory.addService(Service.Switch, 'Switch').getCharacteristic(Characteristic.On)
        on.onGet(() => new Promise(() => {}))
        on.onSet(() => new Promise(() => {}))
        bridge.addBridgedAccessory(accessory)
        bridge._identifierCache = new IdentifierCache(serverUsername)
        bridge._assignIDs(bridge._identifierCache)

        // homebridge listens on every bridged accessory (to know the plugin) and silences the bridge itself
        const accessoryWarnings: [CharacteristicWarningType, string[]][] = []
        accessory.on(AccessoryEventTypes.CHARACTERISTIC_WARNING, warning => accessoryWarnings.push([
          warning.type,
          [...warning.originatorChain],
        ]))
        bridge.on(AccessoryEventTypes.CHARACTERISTIC_WARNING, () => {})

        // @ts-expect-error: private access
        bridge.handleGetCharacteristics(connection, {
          ids: [
            { aid: accessory.aid!, iid: on.iid! },
          ],
          includeMeta: false,
          includeEvent: false,
          includeType: false,
          includePerms: false,
        }, vi.fn())
        // @ts-expect-error: private access
        bridge.handleSetCharacteristics(connection, {
          characteristics: [
            { aid: accessory.aid!, iid: on.iid!, value: true },
          ],
        }, vi.fn())
        vi.advanceTimersByTime(9000)

        expect(accessoryWarnings.map(([type]) => type)).toEqual([
          CharacteristicWarningType.SLOW_READ,
          CharacteristicWarningType.SLOW_WRITE,
          CharacteristicWarningType.TIMEOUT_READ,
          CharacteristicWarningType.TIMEOUT_WRITE,
        ])
        expect(accessoryWarnings[0][1]).toContain(accessory.displayName)
      } finally {
        vi.useRealTimers()
      }
    })
  })

  describe('configuration number', () => {
    const setUp = (target: Accessory) => {
      target._identifierCache = new IdentifierCache(serverUsername)
      target._accessoryInfo = AccessoryInfo.create(serverUsername)
      const updateAdvertisement = vi.fn()
      target._advertiser = {
        updateAdvertisement,
        destroy: vi.fn(),
      } as unknown as BonjourHAPAdvertiser
      // @ts-expect-error: private access
      target._accessoryInfo.checkForCurrentConfigurationNumberIncrement(target.internalHAPRepresentation(), true) // what publish() does
      return updateAdvertisement
    }

    it('setProps after publish increments the configuration number, unless nothing changed', () => {
      vi.useFakeTimers()

      try {
        // created under the fake timers, so its queued configuration updates can be run
        const light = new Accessory('Light', uuid.generate('configuration number'))
        const brightness = light.addService(Service.Lightbulb, 'Light').getCharacteristic(Characteristic.Brightness)
        const updateAdvertisement = setUp(light)
        const configVersion = light._accessoryInfo!.getConfigVersion()
        vi.advanceTimersByTime(1000) // the update queued by adding the service changes nothing
        expect(light._accessoryInfo!.getConfigVersion()).toBe(configVersion)

        brightness.setProps({ minValue: 0, maxValue: 100 }) // the defaults: nothing changes
        vi.advanceTimersByTime(1000)
        expect(light._accessoryInfo!.getConfigVersion()).toBe(configVersion)
        expect(updateAdvertisement).not.toHaveBeenCalled()

        brightness.setProps({ maxValue: 50 })
        vi.advanceTimersByTime(1000)
        expect(light._accessoryInfo!.getConfigVersion()).toBe(configVersion + 1)
        expect(updateAdvertisement).toHaveBeenCalledTimes(1)
      } finally {
        vi.useRealTimers()
      }
    })

    it('setProps on a bridged accessory increments the configuration number of the bridge', () => {
      vi.useFakeTimers()

      try {
        const bridge = new Bridge('TestBridge', uuid.generate('bridge test'))
        const light = new Accessory('Light', uuid.generate('configuration number'))
        const brightness = light.addService(Service.Lightbulb, 'Light').getCharacteristic(Characteristic.Brightness)
        bridge.addBridgedAccessory(light)
        const updateAdvertisement = setUp(bridge)
        const configVersion = bridge._accessoryInfo!.getConfigVersion()
        vi.advanceTimersByTime(1000) // the update queued by adding the accessory changes nothing
        expect(bridge._accessoryInfo!.getConfigVersion()).toBe(configVersion)

        brightness.setProps({ minStep: 5 })
        vi.advanceTimersByTime(1000)
        expect(bridge._accessoryInfo!.getConfigVersion()).toBe(configVersion + 1)
        expect(updateAdvertisement).toHaveBeenCalledTimes(1)
      } finally {
        vi.useRealTimers()
      }
    })
  })

  describe('accessory controllers', () => {
    it('configureController deserialize controllers and remove/add/replace services correctly', () => {
      accessory.configureController(new TestController())

      const serialized = Accessory.serialize(accessory)

      const restoredAccessory = Accessory.deserialize(serialized)
      restoredAccessory.configureController(new TestController()) // restore Controller;

      expect(restoredAccessory.services).toBeDefined()
      expect(restoredAccessory.services.length).toEqual(3) // accessory information, light sensor, outlet

      expect(restoredAccessory.getService(Service.Lightbulb)).toBeUndefined()
      expect(restoredAccessory.getService(Service.LightSensor)).toBeDefined()
      expect(restoredAccessory.getService(Service.Outlet)).toBeDefined()
      expect(restoredAccessory.getService(Service.Switch)).toBeUndefined()
    })

    it('should remove a service a restored controller drops from the accessory and from every link to it, though another of its services linked it', () => {
      accessory.configureController(new LinkedDropController())

      const restoredAccessory = Accessory.deserialize(Accessory.serialize(accessory))
      restoredAccessory.configureController(new LinkedDropController())

      expect(restoredAccessory.getService(Service.LightSensor)).toBeUndefined()
      expect(restoredAccessory.getService(Service.Lightbulb)!.linkedServices).toEqual([])
      expect(restoredAccessory.getService(Service.Switch)).toBeUndefined()
    })

    it('should keep a cached camera sensor which the plugin supplies as its own, linked to the recording management', () => {
      accessory.configureController(new CameraController(createCameraControllerOptions()))

      const restoredAccessory = Accessory.deserialize(Accessory.serialize(accessory))
      const cached = restoredAccessory.getService(Service.MotionSensor)!
      const options = createCameraControllerOptions()
      options.sensors = { motion: cached }
      const controller = new CameraController(options)
      restoredAccessory.configureController(controller)

      expect(restoredAccessory.services).toContain(cached)
      expect(controller.recordingManagement!.recordingManagementService.linkedServices).toContain(cached)
    })

    it('should remove a cached camera sensor which the plugin replaces with a new one, linking the new one to the recording management', () => {
      accessory.configureController(new CameraController(createCameraControllerOptions()))

      const restoredAccessory = Accessory.deserialize(Accessory.serialize(accessory))
      const cached = restoredAccessory.getService(Service.MotionSensor)!
      const replacement = restoredAccessory.addService(Service.MotionSensor, 'Replacement', 'replacement')
      const options = createCameraControllerOptions()
      options.sensors = { motion: replacement, occupancy: true }
      const controller = new CameraController(options)
      restoredAccessory.configureController(controller)

      const linked = controller.recordingManagement!.recordingManagementService.linkedServices
      expect(restoredAccessory.services).not.toContain(cached)
      expect(restoredAccessory.services).toContain(replacement)
      expect(linked).toContain(replacement)
      expect(linked).not.toContain(cached)
    })

    it('should keep a cached camera occupancy sensor the plugin supplies as its own, alone or beside the motion sensor, each linked to the recording management', () => {
      accessory.configureController(new CameraController(createCameraControllerOptions()))

      const serialized = Accessory.serialize(accessory)
      const handBacks = [
        (_motion: Service, occupancy: Service) => ({ motion: true, occupancy }),
        (motion: Service, occupancy: Service) => ({ motion, occupancy }),
      ]

      for (const handBack of handBacks) {
        const restoredAccessory = Accessory.deserialize(serialized)
        const motion = restoredAccessory.getService(Service.MotionSensor)!
        const occupancy = restoredAccessory.getService(Service.OccupancySensor)!
        const options = createCameraControllerOptions()
        options.sensors = handBack(motion, occupancy)
        const controller = new CameraController(options)
        restoredAccessory.configureController(controller)

        const linked = controller.recordingManagement!.recordingManagementService.linkedServices
        expect(restoredAccessory.services).toEqual(expect.arrayContaining([motion, occupancy]))
        expect(linked).toEqual(expect.arrayContaining([motion, occupancy]))
      }
    })

    it('should keep a cached doorbell service which the plugin supplies as its own as the accessory\'s primary service', () => {
      accessory.configureController(new DoorbellController(createCameraControllerOptions()))

      const restoredAccessory = Accessory.deserialize(Accessory.serialize(accessory))
      const cached = restoredAccessory.getService(Service.Doorbell)!
      restoredAccessory.configureController(new DoorbellController({
        ...createCameraControllerOptions(),
        externalDoorbellService: cached,
      }))

      expect(restoredAccessory.services).toContain(cached)
      expect(cached.isPrimaryService).toBe(true)
      // @ts-expect-error: private access
      expect(restoredAccessory.primaryService).toBe(cached)
    })

    it('resets each controller and then purges its data, controller by controller, at an unpairing whose first reset throws, logging that once', () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const log: string[] = []
      const target = new Accessory('Lights', uuid.generate('unpaired controller resets'))

      target.configureController(new LoggedController('first', log, true))
      target.configureController(new LoggedController('second', log))
      vi.spyOn(target.controllerStorage, 'purgeControllerData').mockImplementation((controller) => {
        log.push(`purge ${controller.controllerId()}`)
      })

      try {
        // @ts-expect-error: private access
        target.handleAccessoryUnpairedForControllers()

        expect(log).toEqual([
          'reset first',
          'purge first',
          'reset second',
          'purge second',
        ])
        expect(error).toHaveBeenCalledOnce()
        expect(error.mock.calls[0][0]).toContain('[Lights] A controller failed its factory reset')
      } finally {
        error.mockRestore()
      }
    })
  })

  // The rows that follow publish under usernames of their own, every one cleaned after its row with whatever the row published.
  const usernames: string[] = []
  const published: Accessory[] = []

  afterEach(async () => {
    for (const target of published.splice(0)) {
      await target.unpublish()
      await target.destroy()
    }

    for (const username of usernames.splice(0)) {
      Accessory.cleanupAccessoryData(username)
    }
  })

  function username(last: number): string {
    const name = `AB:CD:EF:00:33:${last.toString(16).padStart(2, '0').toUpperCase()}`

    usernames.push(name)
    return name
  }

  // Publishes an accessory through the advertiser the suite mocks, and nothing is announced.
  async function publish(target: Accessory, name: string): Promise<void> {
    if (!published.includes(target)) {
      published.push(target)
    }

    await target.publish({
      advertiser: MDNSAdvertiser.BONJOUR,
      category: Categories.CAMERA,
      pincode: '031-45-154',
      username: name,
    })
  }

  describe('a controller\'s accessory context', () => {
    afterEach(() => {
      vi.restoreAllMocks()
    })

    // A camera whose every handed context is recorded as its UUID, whether it reads published and its username, the method itself still running.
    function recordedCamera(): { camera: CameraController, contexts: { accessoryUUID: string, published: boolean, username?: string }[] } {
      const camera = new CameraController(createCameraControllerOptions())
      const contexts: { accessoryUUID: string, published: boolean, username?: string }[] = []
      const handle = camera.handleAccessoryContext.bind(camera)

      vi.spyOn(camera, 'handleAccessoryContext').mockImplementation((context) => {
        contexts.push({ accessoryUUID: context.accessoryUUID, published: context.published, username: context.username })
        handle(context)
      })

      return { camera, contexts }
    }

    function heldContext(camera: CameraController): unknown {
      // @ts-expect-error: private access
      return camera.accessoryContext
    }

    it('hands a published accessory\'s camera a context with its username and UUID once the restore has run', async () => {
      const name = username(1)
      const target = new Accessory('Camera', uuid.generate('context published'))
      const source = new CameraController(createCameraControllerOptions())
      source.constructServices()
      source.configureServices()
      HAPStorage.storage().setItemSync(ControllerStorage.persistKey(name), {
        accessories: {
          [target.UUID]: [
            {
              type: 'camera',
              controllerData: {
                data: source.serialize(),
              },
            },
          ],
        },
      })
      source.handleControllerRemoved()
      const { camera, contexts } = recordedCamera()
      const restore = camera.deserialize.bind(camera)
      const handedBeforeRestore: number[] = []
      vi.spyOn(camera, 'deserialize').mockImplementation((state) => {
        handedBeforeRestore.push(contexts.length)
        restore(state)
      })
      target.configureController(camera)

      await publish(target, name)

      expect(contexts).toEqual([
        { accessoryUUID: target.UUID, published: false, username: undefined },
        { accessoryUUID: target.UUID, published: false, username: name },
        { accessoryUUID: target.UUID, published: true, username: name },
      ])
      expect(handedBeforeRestore).toEqual([1])
      expect(heldContext(camera)).toEqual({
        accessoryInformation: target.getService(Service.AccessoryInformation),
        accessoryUUID: target.UUID,
        published: true,
        username: name,
      })
    })

    it('hands an unpublished accessory\'s camera a context without a username', () => {
      const target = new Accessory('Camera', uuid.generate('context unpublished'))
      const { camera, contexts } = recordedCamera()

      target.configureController(camera)

      expect(contexts).toEqual([
        { accessoryUUID: target.UUID, published: false, username: undefined },
      ])
    })

    it('hands a bridged camera its bridge\'s username, and none once it leaves the bridge', async () => {
      const name = username(2)
      const bridge = new Bridge('Bridge', uuid.generate('context bridge'))
      await publish(bridge, name)
      const target = new Accessory('Camera', uuid.generate('context bridged'))
      const { camera, contexts } = recordedCamera()
      target.configureController(camera)

      bridge.addBridgedAccessory(target)
      bridge.removeBridgedAccessory(target)

      expect(contexts).toEqual([
        { accessoryUUID: target.UUID, published: false, username: undefined },
        { accessoryUUID: target.UUID, published: true, username: name },
        { accessoryUUID: target.UUID, published: false, username: undefined },
      ])
    })

    it('hands a camera the new username when its accessory is published again under another', async () => {
      const first = username(3)
      const second = username(4)
      const target = new Accessory('Camera', uuid.generate('context renamed'))
      const { camera, contexts } = recordedCamera()
      target.configureController(camera)
      await publish(target, first)
      await target.unpublish()

      await publish(target, second)

      expect(contexts.map(context => context.username)).toEqual([
        undefined,
        first,
        first,
        first,
        second,
        second,
      ])
      expect((heldContext(camera) as { username: string }).username).toBe(second)
    })

    it('hands a controller that is not serializable no context', async () => {
      const target = new Accessory('Switch', uuid.generate('context plain'))
      const controller = Object.assign(new TestController(), {
        handleAccessoryContext: vi.fn(),
      })
      target.configureController(controller)

      await publish(target, username(5))

      expect(controller.handleAccessoryContext).not.toHaveBeenCalled()
    })

    it('hands a camera the same context again at a second publish, alone and behind a bridge, holding one equal to the first and loading or writing no '
      + 'record', async () => {
      const setItem = vi.spyOn(HAPStorage.storage(), 'setItem')
      const load = vi.spyOn(RecordingProvisioning, 'load')
      const name = username(6)
      const target = new Accessory('Camera', uuid.generate('context repeated'))
      const { camera, contexts } = recordedCamera()
      target.configureController(camera)
      await publish(target, name)
      const held = heldContext(camera)

      await target.unpublish()
      await publish(target, name)

      const bridgeName = username(7)
      const bridge = new Bridge('Bridge', uuid.generate('context repeated bridge'))
      const bridged = new Accessory('Camera', uuid.generate('context repeated bridged'))
      const behind = recordedCamera()
      bridged.configureController(behind.camera)
      bridge.addBridgedAccessory(bridged)
      await publish(bridge, bridgeName)
      const heldBehind = heldContext(behind.camera)

      await bridge.unpublish()
      await publish(bridge, bridgeName)

      expect(contexts.map(context => context.username)).toEqual([
        undefined,
        name,
        name,
        name,
        name,
        name,
      ])
      expect(heldContext(camera)).toEqual(held)
      expect(heldContext(camera)).not.toBe(held)
      expect(behind.contexts.map(context => context.username)).toEqual([
        undefined,
        undefined,
        bridgeName,
        bridgeName,
        bridgeName,
        bridgeName,
        bridgeName,
      ])
      expect(heldContext(behind.camera)).toEqual(heldBehind)
      expect(heldContext(behind.camera)).not.toBe(heldBehind)
      expect(setItem.mock.calls.filter(([key]) => key.startsWith('RecordingProvisioning.'))).toEqual([])
      expect(load).not.toHaveBeenCalled()
    })

    it('hands a standalone accessory\'s camera a context reading not published at its configure and after its first publish\'s restore, published at '
      + 'the publish\'s end and not published at its unpublish', async () => {
      const name = username(8)
      const target = new Accessory('Camera', uuid.generate('context published standalone'))
      const { camera, contexts } = recordedCamera()

      target.configureController(camera)
      await publish(target, name)
      await target.unpublish()

      expect(contexts).toEqual([
        { accessoryUUID: target.UUID, published: false, username: undefined },
        { accessoryUUID: target.UUID, published: false, username: name },
        { accessoryUUID: target.UUID, published: true, username: name },
        { accessoryUUID: target.UUID, published: false, username: name },
      ])
    })

    it('hands a bridged camera a context reading published at its link to a published bridge, not published at its unlink and at the bridge\'s '
      + 'unpublish, and published at the end of the bridge\'s publish', async () => {
      const name = username(9)
      const bridge = new Bridge('Bridge', uuid.generate('context published bridge'))
      const target = new Accessory('Camera', uuid.generate('context published bridged'))
      const { camera, contexts } = recordedCamera()

      await publish(bridge, name)
      target.configureController(camera)
      bridge.addBridgedAccessory(target)
      bridge.removeBridgedAccessory(target)
      bridge.addBridgedAccessory(target)
      await bridge.unpublish()
      await publish(bridge, name)

      // The configure, the link, the unlink, the link again, the bridge's unpublish, and the bridge's publish after its restore and at its end.
      expect(contexts).toEqual([
        { accessoryUUID: target.UUID, published: false, username: undefined },
        { accessoryUUID: target.UUID, published: true, username: name },
        { accessoryUUID: target.UUID, published: false, username: undefined },
        { accessoryUUID: target.UUID, published: true, username: name },
        { accessoryUUID: target.UUID, published: false, username: name },
        { accessoryUUID: target.UUID, published: false, username: name },
        { accessoryUUID: target.UUID, published: true, username: name },
      ])
    })

    it('hands a context reading not published at a destroy to its own camera and to each bridged camera, a bridged accessory\'s own destroy among '
      + 'them', async () => {
      const name = username(10)
      const bridgeName = username(11)
      const target = new Accessory('Camera', uuid.generate('context destroyed'))
      const bridge = new Bridge('Bridge', uuid.generate('context destroyed bridge'))
      const bridged = new Accessory('Camera', uuid.generate('context destroyed bridged'))
      const leaving = new Accessory('Camera', uuid.generate('context destroyed leaving'))
      const own = recordedCamera()
      const behind = recordedCamera()
      const left = recordedCamera()
      target.configureController(own.camera)
      bridged.configureController(behind.camera)
      leaving.configureController(left.camera)
      bridge.addBridgedAccessory(bridged)
      bridge.addBridgedAccessory(leaving)
      await publish(target, name)
      await publish(bridge, bridgeName)
      const ownHanded = own.contexts.length
      const behindHanded = behind.contexts.length
      const leftHanded = left.contexts.length

      await leaving.destroy()
      const leftAtOwnDestroy = left.contexts.slice(leftHanded)
      await target.destroy()
      await bridge.destroy()

      // A destroy unpublishes first, and then hands its own context once its data is removed. A bridged accessory's own destroy takes it off its bridge
      // before that, and its controllers are handed the context the removal hands, reading no username, once at the removal and again at the destroy.
      expect(leftAtOwnDestroy).toEqual([
        { accessoryUUID: leaving.UUID, published: false, username: undefined },
        { accessoryUUID: leaving.UUID, published: false, username: undefined },
      ])
      expect(own.contexts.slice(ownHanded)).toEqual([
        { accessoryUUID: target.UUID, published: false, username: name },
        { accessoryUUID: target.UUID, published: false, username: undefined },
      ])
      expect(behind.contexts.slice(behindHanded)).toEqual([
        { accessoryUUID: bridged.UUID, published: false, username: bridgeName },
        { accessoryUUID: bridged.UUID, published: false, username: undefined },
      ])
    })

    it('hands a bridged camera no context at its bridge\'s publish after its own destroy', async () => {
      const bridge = new Bridge('Bridge', uuid.generate('context destroyed off bridge'))
      const target = new Accessory('Camera', uuid.generate('context destroyed off bridge camera'))
      const { camera, contexts } = recordedCamera()
      target.configureController(camera)
      bridge.addBridgedAccessory(target)
      await target.destroy()
      const handed = contexts.length

      await publish(bridge, username(24))

      expect(bridge.bridgedAccessories).toEqual([])
      expect(contexts.slice(handed)).toEqual([])
    })

    it('hands a camera being removed a context reading not published, after its untrack and before its factory reset', async () => {
      const name = username(12)
      const target = new Accessory('Camera', uuid.generate('context removed'))
      const { camera, contexts } = recordedCamera()
      target.configureController(camera)
      await publish(target, name)
      const untrack = vi.spyOn(ControllerStorage.prototype, 'untrackController')
      const reset = vi.spyOn(camera, 'handleFactoryReset')
      const handle = vi.mocked(camera.handleAccessoryContext)
      const handed = contexts.length

      target.removeController(camera)

      expect(contexts.slice(handed)).toEqual([
        { accessoryUUID: target.UUID, published: false, username: name },
      ])
      expect(untrack.mock.invocationCallOrder[0]).toBeLessThan(handle.mock.invocationCallOrder[handed])
      expect(handle.mock.invocationCallOrder[handed]).toBeLessThan(reset.mock.invocationCallOrder[0])
    })

    it('replaces the context a camera holds with one differing in whether it reads published alone, its clip path loading and writing no provisioning '
      + 'record', async () => {
      const name = username(13)
      const target = new Accessory('Camera', uuid.generate('context published alone'))
      const camera = new CameraController(capabilitiesCameraOptions({
        streaming: idleStreaming(),
        videoSensors: [FIRST_VIDEO_SENSOR],
      }))
      target.configureController(camera)
      await publish(target, name)
      const held = heldContext(camera) as ControllerAccessoryContext
      const load = vi.spyOn(RecordingProvisioning, 'load')
      const setItem = vi.spyOn(HAPStorage.storage(), 'setItem')
      const removeItem = vi.spyOn(HAPStorage.storage(), 'removeItem')
      const moved = { ...held, published: !held.published }

      camera.handleAccessoryContext(moved)

      expect(heldContext(camera)).toBe(moved)
      // @ts-expect-error: private access
      expect(camera.cmafRecordingManagement.identity).toEqual({ accessoryUUID: target.UUID, username: name })
      expect(load).not.toHaveBeenCalled()
      expect(setItem.mock.calls.filter(([key]) => key.startsWith('RecordingProvisioning.'))).toEqual([])
      expect(removeItem.mock.calls.filter(([key]) => key.startsWith('RecordingProvisioning.'))).toEqual([])
    })

    it('logs a controller\'s failure to take its accessory\'s context and goes on with the hand and its caller, a bridge\'s unpublish destroying its '
      + 'advertiser and telling every later controller, and a publish, an unlink and the controller\'s own removal each running to its end', async () => {
      const name = username(14)
      const bridge = new Bridge('Bridge', uuid.generate('context guarded bridge'))
      const failing = new Accessory('Failing Camera', uuid.generate('context guarded failing'))
      const later = new Accessory('Camera', uuid.generate('context guarded later'))
      const own = recordedCamera()
      const after = recordedCamera()
      const thrower = new CameraController(createCameraControllerOptions())
      const handle = thrower.handleAccessoryContext.bind(thrower)
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      // The first line of each logged failure: the accessory's name, the sentence and the thrown error's own first line.
      const failures = (): string[] => error.mock.calls.map(([line]) => String(line).split('\n')[0])
      const FAILED = '[Failing Camera] A controller failed to take its accessory\'s context: Error: A listener of the plugin\'s failed.'
      let throwing = false

      // Once armed, the controller throws out of its handler, as a listener a plugin attached to a characteristic the handler writes would.
      vi.spyOn(thrower, 'handleAccessoryContext').mockImplementation((context) => {
        if (throwing) {
          throw new Error('A listener of the plugin\'s failed.')
        }

        handle(context)
      })

      bridge.configureController(own.camera)
      failing.configureController(thrower)
      later.configureController(after.camera)
      bridge.addBridgedAccessory(failing)
      bridge.addBridgedAccessory(later)
      await publish(bridge, name)

      const destroy = vi.spyOn(bridge._advertiser!, 'destroy')
      const ownHanded = own.contexts.length
      const laterHanded = after.contexts.length

      throwing = true

      await expect(bridge.unpublish()).resolves.toBeUndefined()
      expect(destroy).toHaveBeenCalledOnce()
      expect(own.contexts.slice(ownHanded)).toEqual([
        { accessoryUUID: bridge.UUID, published: false, username: name },
      ])
      expect(after.contexts.slice(laterHanded)).toEqual([
        { accessoryUUID: later.UUID, published: false, username: name },
      ])
      expect(failures()).toEqual([FAILED])

      error.mockClear()
      await publish(bridge, name)

      // A publish hands its context once its controller storage has restored what it holds and again at its end, and the controller fails at each.
      expect(after.contexts.at(-1)).toEqual({ accessoryUUID: later.UUID, published: true, username: name })
      expect(failures()).toEqual([FAILED, FAILED])

      error.mockClear()
      bridge.removeBridgedAccessory(failing)

      expect(bridge.bridgedAccessories).toEqual([later])
      expect(failures()).toEqual([FAILED])

      const reset = vi.spyOn(thrower, 'handleFactoryReset')
      const removed = vi.spyOn(thrower, 'handleControllerRemoved')

      error.mockClear()
      failing.removeController(thrower)

      // The removal's own factory reset, its one reset of the camera, runs before handleControllerRemoved.
      expect(removed).toHaveBeenCalledOnce()
      expect(reset.mock.invocationCallOrder[0]).toBeLessThan(removed.mock.invocationCallOrder[0])
      expect(failures()).toEqual([FAILED])
    })
  })

  describe('the recording provisioning record', () => {
    afterEach(() => {
      vi.restoreAllMocks()
    })

    const CAMERA_KEY = {
      key: Buffer.alloc(32, 0x5A),
      keyNumber: 1n,
    }
    const PUBLISHING_POINT = {
      serverCACertificates: [
        {
          certificate: Buffer.from('3082a1', 'hex'),
        },
      ],
      url: 'https://ingest.example/v1/token/',
    }

    // A camera's entry with a hub's Camera Key and publishing point beside its marks.
    function provisioned(name: string, accessoryUUID: string): void {
      RecordingProvisioning.save(name, accessoryUUID, {
        cameraKey: CAMERA_KEY,
        clipMark: 9n,
        publishingPoint: PUBLISHING_POINT,
        sequenceMark: 5n,
      })
    }

    it('clears the camera\'s entry to its marks at the last pairing\'s removal before the camera resets', async () => {
      vi.spyOn(EventedHTTPServer, 'destroyExistingConnectionsAfterUnpair').mockImplementation(() => undefined)
      const name = username(16)
      const target = new Accessory('Camera', uuid.generate('record unpaired'))
      const camera = new CameraController(createCameraControllerOptions())
      target.configureController(camera)
      const pairings = AccessoryInfo.create(name)
      pairings.addPairedClient(clientUsername0, clientPublicKey0, PermissionTypes.ADMIN)
      pairings.save = vi.fn()
      target._accessoryInfo = pairings
      provisioned(name, target.UUID)
      const readAtReset: unknown[] = []
      const reset = camera.handleFactoryReset.bind(camera)
      vi.spyOn(camera, 'handleFactoryReset').mockImplementation(() => {
        readAtReset.push(RecordingProvisioning.load(name, target.UUID))
        reset()
      })

      // @ts-expect-error: private access
      target.handleRemovePairing(connection, clientUsername0, callback)
      await settle()

      expect(callback).toHaveBeenCalledWith(0)
      expect(readAtReset).toEqual([
        { clipMark: 9n, sequenceMark: 5n },
      ])
      expect(RecordingProvisioning.load(name, target.UUID)).toStrictEqual({ clipMark: 9n, sequenceMark: 5n })
    })

    it('clears every bridged camera\'s entry to its marks at the bridge\'s last pairing\'s removal before the camera resets', async () => {
      vi.spyOn(EventedHTTPServer, 'destroyExistingConnectionsAfterUnpair').mockImplementation(() => undefined)
      const name = username(19)
      const bridge = new Bridge('Bridge', uuid.generate('record unpaired bridge'))
      const target = new Accessory('Camera', uuid.generate('record unpaired bridged'))
      const camera = new CameraController(createCameraControllerOptions())
      target.configureController(camera)
      bridge.addBridgedAccessory(target)
      await publish(bridge, name)
      bridge._accessoryInfo!.addPairedClient(clientUsername0, clientPublicKey0, PermissionTypes.ADMIN)
      provisioned(name, target.UUID)
      const readAtReset: unknown[] = []
      const reset = camera.handleFactoryReset.bind(camera)
      vi.spyOn(camera, 'handleFactoryReset').mockImplementation(() => {
        readAtReset.push(RecordingProvisioning.load(name, target.UUID))
        reset()
      })

      // @ts-expect-error: private access
      bridge.handleRemovePairing(connection, clientUsername0, callback)
      // the removal is answered once the bridge's pairing record is on disk
      await HAPStorage.storage().idle()

      expect(callback).toHaveBeenCalledWith(0)
      expect(readAtReset).toEqual([
        { clipMark: 9n, sequenceMark: 5n },
      ])
      expect(RecordingProvisioning.load(name, target.UUID)).toStrictEqual({ clipMark: 9n, sequenceMark: 5n })
    })

    it('keeps the record as stored and warns once per failed write at a bridged camera\'s removal, a first publish and the last pairing\'s removal', async () => {
      vi.spyOn(EventedHTTPServer, 'destroyExistingConnectionsAfterUnpair').mockImplementation(() => undefined)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const removedName = username(20)
      const removedBridge = new Bridge('Front Bridge', uuid.generate('record failed removal bridge'))
      const removed = new Accessory('Front Camera', uuid.generate('record failed removal'))
      const earlyName = username(21)
      const earlyBridge = new Bridge('Back Bridge', uuid.generate('record failed early bridge'))
      const early = new Accessory('Back Camera', uuid.generate('record failed early'))
      const unpairedName = username(22)
      const unpaired = new Accessory('Side Camera', uuid.generate('record failed unpaired'))
      const pairings = AccessoryInfo.create(unpairedName)
      const keyOnly = { cameraKey: CAMERA_KEY, publishingPoint: PUBLISHING_POINT }
      await publish(removedBridge, removedName)
      removedBridge.addBridgedAccessory(removed)
      provisioned(removedName, removed.UUID)
      provisioned(earlyName, early.UUID)
      earlyBridge.addBridgedAccessory(early)
      earlyBridge.removeBridgedAccessory(early)
      pairings.addPairedClient(clientUsername0, clientPublicKey0, PermissionTypes.ADMIN)
      pairings.save = vi.fn()
      unpaired._accessoryInfo = pairings
      RecordingProvisioning.save(unpairedName, unpaired.UUID, keyOnly)
      await HAPStorage.storage().idle()

      // Only the records' own writes fail. The publish still stores the accessory's pairing data.
      const keys = [removedName, earlyName, unpairedName].map(name => RecordingProvisioning.persistKey(name))
      const stored = keys.map(key => storedText(key))
      // The unpaired camera's clear leaves its entry with no mark, which removes the record.
      const acts = ['written', 'written', 'removed'] as const
      let failing: ReturnType<typeof failWrites> | undefined

      try {
        failing = failWrites(keys, 'ENOSPC')
        expect(() => removedBridge.removeBridgedAccessory(removed)).not.toThrow()
        await expect(publish(earlyBridge, earlyName)).resolves.toBeUndefined()
        // @ts-expect-error: private access
        expect(() => unpaired.handleRemovePairing(connection, clientUsername0, callback)).not.toThrow()
        await settle()
        await HAPStorage.storage().idle()

        expect(callback).toHaveBeenCalledWith(0)
        // Each failed write is the store's to warn of, once for its record, naming its file.
        expect(warn.mock.calls).toEqual(keys.map((key, index) => [
          expect.stringContaining(`${failedWriteWarning(key, acts[index])}ENOSPC: `),
        ]))
        // Each file keeps the record as stored, the hubs' Camera Key and publishing point beside the marks.
        expect(keys.map(key => storedText(key))).toEqual(stored)
        expect([removed, early, unpaired].map((camera, index) => Object.keys(JSON.parse(stored[index]!).accessories[camera.UUID]).sort())).toEqual([
          [
            'cameraKey',
            'clipMark',
            'keyNumber',
            'sequenceMark',
            'serverCAs',
            'url',
          ],
          [
            'cameraKey',
            'clipMark',
            'keyNumber',
            'sequenceMark',
            'serverCAs',
            'url',
          ],
          [
            'cameraKey',
            'keyNumber',
            'serverCAs',
            'url',
          ],
        ])
        // Memory holds each failed clear's wanted state: the removed and the early camera's entries cleared to their marks, the unpaired camera's gone.
        expect(RecordingProvisioning.load(removedName, removed.UUID)).toStrictEqual({ clipMark: 9n, sequenceMark: 5n })
        expect(RecordingProvisioning.load(earlyName, early.UUID)).toStrictEqual({ clipMark: 9n, sequenceMark: 5n })
        expect(RecordingProvisioning.load(unpairedName, unpaired.UUID)).toBeUndefined()
      } finally {
        failing?.restore()
        await Promise.all(keys.map(key => HAPStorage.storage().settled(key)))
      }
    })

    it('clears a camera\'s entry to its marks when it leaves a published bridge and keeps its neighbor\'s whole', async () => {
      const name = username(17)
      const bridge = new Bridge('Bridge', uuid.generate('record bridge'))
      const target = new Accessory('Camera', uuid.generate('record bridged'))
      const neighbor = uuid.generate('record neighbor')
      await publish(bridge, name)
      provisioned(name, target.UUID)
      provisioned(name, neighbor)
      bridge.addBridgedAccessory(target)

      bridge.removeBridgedAccessory(target)

      expect(RecordingProvisioning.load(name, target.UUID)).toStrictEqual({ clipMark: 9n, sequenceMark: 5n })
      expect(RecordingProvisioning.load(name, neighbor)).toStrictEqual({
        cameraKey: CAMERA_KEY,
        clipMark: 9n,
        publishingPoint: PUBLISHING_POINT,
        sequenceMark: 5n,
      })
    })

    it('takes a camera off its published bridge at its own destroy as a removal does, its link, its bridge\'s listeners and its entry\'s credentials gone '
      + 'and its neighbor\'s entry whole', async () => {
      const name = username(23)
      const bridge = new Bridge('Bridge', uuid.generate('record destroyed bridge'))
      const target = new Accessory('Camera', uuid.generate('record destroyed bridged'))
      const neighbor = uuid.generate('record destroyed neighbor')
      await publish(bridge, name)
      provisioned(name, target.UUID)
      provisioned(name, neighbor)
      bridge.addBridgedAccessory(target)

      await target.destroy()

      expect(bridge.bridgedAccessories).toEqual([])
      expect(target.bridged).toBe(false)
      expect(target.bridge).toBeUndefined()
      // @ts-expect-error: private access
      expect(bridge.bridgedAccessoryListeners.has(target)).toBe(false)
      // @ts-expect-error: private access
      expect(bridge.controllerStorage.linkedAccessories).toEqual([])
      // @ts-expect-error: private access
      expect(target.controllerStorage.parent).toBeUndefined()
      expect(RecordingProvisioning.load(name, target.UUID)).toStrictEqual({ clipMark: 9n, sequenceMark: 5n })
      expect(RecordingProvisioning.load(name, neighbor)).toStrictEqual({
        cameraKey: CAMERA_KEY,
        clipMark: 9n,
        publishingPoint: PUBLISHING_POINT,
        sequenceMark: 5n,
      })
    })

    it('clears the entry of a camera that left a bridge before its first publish to its marks once that publish loads storage, before the camera hears it', async () => {
      const name = username(18)
      const bridge = new Bridge('Bridge', uuid.generate('record unpublished bridge'))
      const target = new Accessory('Camera', uuid.generate('record removed early'))
      const neighbor = uuid.generate('record early neighbor')
      const camera = new CameraController(createCameraControllerOptions())
      target.configureController(camera)
      provisioned(name, target.UUID)
      provisioned(name, neighbor)
      bridge.addBridgedAccessory(target)
      bridge.removeBridgedAccessory(target)

      expect(RecordingProvisioning.load(name, target.UUID)).toStrictEqual({
        cameraKey: CAMERA_KEY,
        clipMark: 9n,
        publishingPoint: PUBLISHING_POINT,
        sequenceMark: 5n,
      })

      // The camera is added back before the publish: the publish hands it the username, which it must hear only after its entry is cleared.
      bridge.addBridgedAccessory(target)
      const load = vi.spyOn(bridge.controllerStorage, 'load')
      const clearProvisioning = vi.spyOn(RecordingProvisioning, 'clearProvisioning')
      const handleAccessoryContext = vi.spyOn(camera, 'handleAccessoryContext')

      await publish(bridge, name)

      const heard = handleAccessoryContext.mock.calls.findIndex(([context]) => context.username === name)

      expect(handleAccessoryContext.mock.invocationCallOrder[heard]).toBeGreaterThan(clearProvisioning.mock.invocationCallOrder[0])

      expect(RecordingProvisioning.load(name, target.UUID)).toStrictEqual({ clipMark: 9n, sequenceMark: 5n })
      expect(RecordingProvisioning.load(name, neighbor)).toStrictEqual({
        cameraKey: CAMERA_KEY,
        clipMark: 9n,
        publishingPoint: PUBLISHING_POINT,
        sequenceMark: 5n,
      })

      // The accessory's clear comes first, and the camera, which starts without the capabilities block, then clears its own entry inside the context it
      // hears, finding it cleared already and writing nothing.
      expect(clearProvisioning.mock.calls).toEqual([
        [name, target.UUID],
        [name, target.UUID],
      ])
      expect(clearProvisioning.mock.invocationCallOrder[1]).toBeGreaterThan(handleAccessoryContext.mock.invocationCallOrder[heard])
      expect(clearProvisioning.mock.invocationCallOrder[0]).toBeGreaterThan(load.mock.invocationCallOrder[0])
    })
  })

  describe('publish', () => {
    it('blocks a standalone accessory containing invalid characteristic permissions', async () => {
      const service = accessory.addService(Service.Switch)
      const characteristic = service.getCharacteristic(Characteristic.On)
      characteristic.props.perms = [null as unknown as Perms, Perms.NOTIFY]
      const publishInfo: PublishInfo = {
        username: serverUsername,
        pincode: '000-00-000',
        category: Categories.SWITCH,
      }

      await expect(accessory.publish(publishInfo)).rejects.toThrow(
        /Test Accessory.*Switch.*On.*invalid permissions/,
      )
      // @ts-expect-error: verify publication stopped before internal initialization
      expect(accessory.initialized).toBe(false)
    })

    it('should report a service without characteristics added after publish instead of throwing from the timer', () => {
      vi.useFakeTimers()
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      try {
        accessory = new Accessory(TEST_DISPLAY_NAME, TEST_UUID)
        vi.advanceTimersByTime(1500) // the configuration update queued by the constructor
        const advertiser = {
          updateAdvertisement: vi.fn(),
          destroy: vi.fn(),
        }
        const internals = accessory as any
        internals._accessoryInfo = accessoryInfoUnpaired
        internals._identifierCache = new IdentifierCache(serverUsername)
        internals._advertiser = advertiser

        // without a name the service does not even get a Name characteristic
        accessory.addService(new Service('', uuid.generate('a service without characteristics')))

        expect(() => vi.advanceTimersByTime(1500)).not.toThrow()
        expect(error).toHaveBeenCalledWith(expect.stringMatching(/\[Test Accessory\].*does not have any characteristics/))
        expect(advertiser.updateAdvertisement).not.toHaveBeenCalled()
      } finally {
        error.mockRestore()
        vi.useRealTimers()
      }
    })

    it('should build the setup URI again when it is published again with another pincode', async () => {
      const publishInfo: PublishInfo = {
        username: 'AB:CD:EF:00:11:99',
        pincode: '123-45-678',
        category: Categories.SWITCH,
        advertiser: MDNSAdvertiser.BONJOUR,
        setupID: 'ABCD',
      }

      await accessory.publish(publishInfo)
      const first = accessory.setupURI()
      await accessory.unpublish()

      await accessory.publish({ ...publishInfo, pincode: '876-54-321', setupID: 'WXYZ' })
      const second = accessory.setupURI()

      expect(first).toMatch(/^X-HM:\/\/.*ABCD$/)
      expect(second).toMatch(/^X-HM:\/\/.*WXYZ$/)
      expect(second).not.toEqual(first)
    })

    it('should add the identifying tag to the name once when a publish that failed after adding it is called again', async () => {
      // This row holds the tag on the name alone. It does not say that a publish called again after a failed one is supported: what else a failed
      // first publish leaves behind is not read here.
      const publishInfo: PublishInfo = {
        username: serverUsername,
        pincode: '123-45-678',
        category: Categories.SWITCH,
        advertiser: MDNSAdvertiser.BONJOUR,
      }
      const load = vi.spyOn(AccessoryInfo, 'load').mockImplementationOnce(() => {
        throw new Error('the stored record could not be read')
      })

      try {
        await expect(accessory.publish(publishInfo)).rejects.toThrow('the stored record could not be read')
        const tagged = accessory.displayName
        expect(tagged).toMatch(new RegExp(`^${TEST_DISPLAY_NAME} [0-9A-F]{4}$`))

        await accessory.publish(publishInfo)

        expect(accessory.displayName).toEqual(tagged)
        expect(accessory.getService(Service.AccessoryInformation)!.getCharacteristic(Characteristic.Name).value).toEqual(tagged)
      } finally {
        load.mockRestore()
      }
    })

    it.each([
      ['the same username', serverUsername],
      ['another username', 'AB:CD:EF:00:11:9D'],
    ])('should publish again under %s after a publish that an unpublish stopped, its controller storage loaded once', async (_under, username) => {
      // This row holds a publish that follows one an unpublish stopped. A publish that follows one that failed for another reason may meet more, which
      // is not read here.
      const publishInfo: PublishInfo = {
        username: serverUsername,
        pincode: '123-45-678',
        category: Categories.SWITCH,
        advertiser: MDNSAdvertiser.BONJOUR,
      }
      const read = vi.spyOn(HAPStorage.storage(), 'getItem')

      try {
        const stopped = accessory.publish(publishInfo)

        await accessory.unpublish()
        await expect(stopped).resolves.toBeUndefined()
        expect(accessory._server).toBeUndefined()

        await accessory.publish({ ...publishInfo, username })
        await awaitEventOnce(accessory, AccessoryEventTypes.ADVERTISED)

        // The controller storage was read under the first publish's username, once, and under no other.
        const loads = read.mock.calls.map(([key]) => key).filter(key => key.startsWith('ControllerStorage.'))

        expect(accessory._server).toBeDefined()
        expect(loads).toEqual([
          ControllerStorage.persistKey(serverUsername),
        ])
      } finally {
        read.mockRestore()
      }
    })

    it.each([
      ['holds no cache', 'AB:CD:EF:00:11:9A', {}],
      [
        'holds a cache which is an array',
        'AB:CD:EF:00:11:9B',
        { cache: [] },
      ],
    ])('should warn once naming the file of a stored identifier record that %s, read it as absent and publish with fresh ids, setting it aside '
      + 'before the new cache is saved', async (_, username, value) => {
      const key = IdentifierCache.persistKey(username)
      const store = HAPStorage.storage()
      await store.setItem(key, value)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      let warnings: string[]

      try {
        expect(IdentifierCache.load(username)).toBeNull()
        expect(IdentifierCache.load(username)).toBeNull()
        expect(warn).toHaveBeenCalledOnce()

        await accessory.publish({
          username,
          pincode: '123-45-678',
          category: Categories.SWITCH,
          advertiser: MDNSAdvertiser.BONJOUR,
        })
        await store.idle()
      } finally {
        warnings = warn.mock.calls.map(([message]) => String(message)).filter(message => message.includes(key))
        warn.mockRestore()
      }

      const asideNames = fs.readdirSync(storeDirectory()).filter(name => name.startsWith(`.${key}.corrupt-`))
      expect(asideNames).toHaveLength(1)
      expect(storedText(asideNames[0])).toBe(JSON.stringify(value))
      expect(warnings).toEqual([
        expect.stringContaining(`'${path.join(storeDirectory(), key)}' holds no record HAP-NodeJS can use and was ignored.`),
        expect.stringContaining(`was kept as '${path.join(storeDirectory(), asideNames[0])}'.`),
      ])

      // the publish handed out fresh ids, one after another from the first, and the file holds the cache it saved
      const iids = accessory.services.flatMap(service => [
        service.iid!,
        ...service.characteristics.map(characteristic => characteristic.iid!),
      ])
      expect(iids.toSorted((a, b) => a - b)).toEqual(iids.map((_, index) => index + 1))
      expect(JSON.parse(storedText(key)!)).toEqual({ cache: accessory._identifierCache!._cache })
    })

    describe('the records it waits for', () => {
      // The persist key of each record the library stores under a username.
      const recordKeys = (name: string): string[] => [
        AccessoryInfo,
        IdentifierCache,
        ControllerStorage,
        RecordingProvisioning,
      ].map(record => record.persistKey(name))

      it('should start no server while the identity record\'s write is held, and reject when that write fails', async () => {
        const name = username(40)
        const target = new Accessory('Identity', uuid.generate('identity held'))
        const key = AccessoryInfo.persistKey(name)
        const held = holdWrites(key)

        try {
          const publishing = publish(target, name)
          await held.reached
          await settle()

          expect(target._server).toBeUndefined()

          held.release()
          await publishing

          expect(target._server).toBeDefined()
        } finally {
          held.restore()
        }

        const failedName = username(41)
        const failing = failWrites(AccessoryInfo.persistKey(failedName), 'EIO')
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

        try {
          await expect(publish(new Accessory('Identity', uuid.generate('identity failed')), failedName)).rejects.toMatchObject({ code: 'EIO' })
        } finally {
          failing.restore()
          warn.mockRestore()
          await HAPStorage.storage().settled(AccessoryInfo.persistKey(failedName))
        }
      })

      it('should write no identifier cache back after a destroy made while the identity record\'s write is held', async () => {
        const name = username(42)
        const target = new Accessory('Identity', uuid.generate('identity destroyed'))
        const held = holdWrites(AccessoryInfo.persistKey(name))
        let destroyed: Promise<void>

        try {
          const publishing = publish(target, name)
          await held.reached
          destroyed = target.destroy()
          held.release()

          await expect(publishing).rejects.toThrow('The accessory was destroyed while it was being published')
          await destroyed
        } finally {
          held.restore()
        }

        await HAPStorage.storage().idle()

        expect(target._server).toBeUndefined()
        expect(recordKeys(name).map(key => storedText(key))).toEqual([
          undefined,
          undefined,
          undefined,
          undefined,
        ])
      })

      it('should leave none of the records of the username it was last published under once the store is idle after a publish under another', async () => {
        const previous = username(43)
        const store = HAPStorage.storage()
        const keys = recordKeys(previous)

        await AccessoryInfo.create(previous).save()
        await new IdentifierCache(previous).save()
        await store.setItem(ControllerStorage.persistKey(previous), { accessories: {} })
        await store.setItem(RecordingProvisioning.persistKey(previous), { accessories: {} })
        expect(keys.map(key => storedText(key) === undefined)).toEqual([false, false, false, false])

        const target = new Accessory('Renamed', uuid.generate('username changed'))
        target.lastKnownUsername = previous
        await publish(target, username(44))
        await store.idle()

        expect(keys.map(key => storedText(key))).toEqual([
          undefined,
          undefined,
          undefined,
          undefined,
        ])
      })

      it('should settle an unpublish only once its username\'s records are on disk, and never reject it for a store failure', async () => {
        const name = username(45)
        const target = new Accessory('Unpublished', uuid.generate('unpublish waits'))
        const key = AccessoryInfo.persistKey(name)
        await publish(target, name)
        const held = holdWrites(key)

        try {
          target._accessoryInfo!.displayName = 'Renamed'
          void target._accessoryInfo!.save()
          await held.reached
          let unpublished = false
          const unpublishing = target.unpublish().then(() => {
            unpublished = true
          })
          await settle()

          expect(unpublished).toBe(false)

          held.release()
          await unpublishing
        } finally {
          held.restore()
        }

        expect(JSON.parse(storedText(key)!)).toMatchObject({ displayName: 'Renamed' })

        const failing = failWrites(key, 'EIO')
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

        try {
          target._accessoryInfo!.displayName = 'Renamed again'
          void target._accessoryInfo!.save()

          await expect(target.unpublish()).resolves.toBeUndefined()
          expect(failing.attempts()).toBe(1)
        } finally {
          failing.restore()
          warn.mockRestore()
          await HAPStorage.storage().settled(key)
        }
      })

      it('should reject an unpublish over an advertiser whose goodbye fails with that failure only once its username\'s records are on disk', async () => {
        const name = username(46)
        const target = new Accessory('Unpublished', uuid.generate('unpublish goodbye fails'))
        const key = AccessoryInfo.persistKey(name)
        const failure = new Error('The goodbye could not be sent.')
        await publish(target, name)
        const goodbye = vi.spyOn(target._advertiser!, 'destroy').mockRejectedValue(failure)
        const held = holdWrites(key)
        const outcome = vi.fn()

        try {
          target._accessoryInfo!.displayName = 'Renamed'
          void target._accessoryInfo!.save()
          await held.reached
          const unpublishing = target.unpublish().catch(outcome)
          await settle()

          expect(outcome).not.toHaveBeenCalled()

          held.release()
          await unpublishing
        } finally {
          held.restore()
          goodbye.mockRestore()
        }

        expect(outcome.mock.calls).toEqual([
          [failure],
        ])
        expect(JSON.parse(storedText(key)!)).toMatchObject({ displayName: 'Renamed' })
      })

      it('should reject a destroy over an advertiser whose goodbye fails with that failure only once the store is idle', async () => {
        const store = HAPStorage.storage()
        const failure = new Error('The goodbye could not be sent.')
        const target = new Accessory('Destroyed', uuid.generate('destroy goodbye fails'))
        const internals = target as any
        // a record never saved: the destroy's removals find nothing on disk, which leaves the store's idle as what the destroy waits for
        internals._accessoryInfo = AccessoryInfo.create(username(47))
        internals._advertiser = {
          destroy: vi.fn(async () => {
            throw failure
          }),
        }
        const held = holdWrites('unrelated.json')
        const outcome = vi.fn()

        try {
          const unrelated = store.setItem('unrelated.json', 1)
          await held.reached
          const destroying = target.destroy().catch(outcome)
          await settle()

          expect(outcome).not.toHaveBeenCalled()

          held.release()
          await Promise.all([destroying, unrelated])
        } finally {
          held.restore()
          await store.removeItem('unrelated.json')
        }

        expect(outcome.mock.calls).toEqual([
          [failure],
        ])
      })

      it('should settle a destroy with every record it removed off the disk', async () => {
        const name = username(48)
        const target = new Accessory('Destroyed', uuid.generate('destroy removes'))
        const store = HAPStorage.storage()
        const keys = recordKeys(name)
        await publish(target, name)
        await store.setItem(ControllerStorage.persistKey(name), { accessories: {} })
        await store.setItem(RecordingProvisioning.persistKey(name), { accessories: {} })
        await store.idle()
        expect(keys.map(key => storedText(key) === undefined)).toEqual([false, false, false, false])

        await target.unpublish()
        await target.destroy()

        expect(keys.map(key => storedText(key))).toEqual([
          undefined,
          undefined,
          undefined,
          undefined,
        ])
      })
    })

    describe('a configuration change that is still pending at destroy', () => {
      // an advertiser whose goodbye takes longer than the one second the configuration update waits
      function publishedWithSlowAdvertiser(): { updateAdvertisement: Mock } {
        // made after the timers were faked: the constructor already queues the first configuration update
        accessory = new Accessory(TEST_DISPLAY_NAME, TEST_UUID)
        vi.advanceTimersByTime(1500)

        const advertiser = {
          updateAdvertisement: vi.fn(),
          destroy: vi.fn(() => new Promise<void>(resolve => setTimeout(resolve, 5000))),
        }
        const internals = accessory as any
        internals._accessoryInfo = accessoryInfoUnpaired
        internals._identifierCache = new IdentifierCache(serverUsername)
        internals._advertiser = advertiser
        internals._server = {
          destroy: vi.fn(),
        }
        return advertiser
      }

      afterEach(() => {
        vi.useRealTimers()
      })

      it('should not run when the change was made before destroy', async () => {
        vi.useFakeTimers()
        const advertiser = publishedWithSlowAdvertiser()

        accessory.addService(Service.Switch)
        const destroyed = accessory.destroy()

        expect(() => vi.advanceTimersByTime(1500)).not.toThrow()
        expect(advertiser.updateAdvertisement).not.toHaveBeenCalled()

        await vi.advanceTimersByTimeAsync(5000)
        await destroyed
      })

      it('should not run when the change was made while the goodbye is on its way', async () => {
        vi.useFakeTimers()
        const advertiser = publishedWithSlowAdvertiser()

        const destroyed = accessory.destroy()
        accessory.addService(Service.Switch)

        expect(() => vi.advanceTimersByTime(1500)).not.toThrow()
        expect(advertiser.updateAdvertisement).not.toHaveBeenCalled()

        await vi.advanceTimersByTimeAsync(5000)
        await destroyed
      })
    })

    describe('event registrations of removed services and characteristics', () => {
      let bridge: Bridge
      let server: HAPServer
      let client: HAPConnection
      let registeredEvents: Set<string>
      let on: Characteristic
      let lightOn: Characteristic
      let switchService: Service

      const subscribe = async (target: Accessory, characteristic: Characteristic) => {
        const done = vi.fn()
        // @ts-expect-error: private access
        bridge.handleSetCharacteristics(client, {
          characteristics: [
            { aid: target.aid!, iid: characteristic.iid!, ev: true },
          ],
        }, done)
        await vi.advanceTimersByTimeAsync(0)
        expect(done).toHaveBeenCalled()
      }

      beforeEach(() => {
        vi.useFakeTimers()

        // made after the timers were faked: the constructors already queue the first configuration update
        bridge = new Bridge('TestBridge', uuid.generate('bridge with removed services'))
        accessory = new Accessory(TEST_DISPLAY_NAME, TEST_UUID)
        switchService = accessory.addService(Service.Switch, 'Switch')
        on = switchService.getCharacteristic(Characteristic.On)
        lightOn = accessory.addService(Service.Lightbulb, 'Light').getCharacteristic(Characteristic.On)
        bridge.addBridgedAccessory(accessory)
        vi.advanceTimersByTime(1500)

        // a published bridge with one connected client, without the network
        server = new HAPServer(accessoryInfoUnpaired)
        registeredEvents = new Set()
        client = Object.assign(Object.create(HAPConnection.prototype), { username: clientUsername0, registeredEvents })
        // @ts-expect-error: private access
        server.httpServer.connections.add(client)

        const internals = bridge as any
        internals._accessoryInfo = accessoryInfoUnpaired
        internals._identifierCache = new IdentifierCache(serverUsername)
        internals._advertiser = {
          updateAdvertisement: vi.fn(),
          destroy: vi.fn(),
        }
        internals._server = server
        bridge._assignIDs(bridge._identifierCache!)
      })

      afterEach(async () => {
        // @ts-expect-error: private access
        server.httpServer.connections.delete(client)
        await bridge.unpublish()
        vi.useRealTimers()
      })

      it('drops the registration for a removed service and tells its characteristic nobody listens anymore', async () => {
        const unsubscribed = vi.fn()
        on.on(CharacteristicEventTypes.UNSUBSCRIBE, unsubscribed)
        await subscribe(accessory, on)
        await subscribe(accessory, lightOn)
        expect([...registeredEvents]).toEqual([`${accessory.aid}.${on.iid}`, `${accessory.aid}.${lightOn.iid}`])

        accessory.removeService(switchService)
        vi.advanceTimersByTime(1500) // the configuration update

        expect([...registeredEvents]).toEqual([`${accessory.aid}.${lightOn.iid}`]) // the others are untouched
        expect(unsubscribed).toHaveBeenCalledTimes(1)
      })

      it('drops the registration for a removed characteristic', async () => {
        await subscribe(accessory, on)

        switchService.removeCharacteristic(on)
        vi.advanceTimersByTime(1500) // the configuration update

        expect(registeredEvents.size).toBe(0)
      })

      it('keeps the registration for a service which is removed and added back with the same ids', async () => {
        const unsubscribed = vi.fn()
        on.on(CharacteristicEventTypes.UNSUBSCRIBE, unsubscribed)
        await subscribe(accessory, on)

        accessory.removeService(switchService)
        accessory.addService(switchService)
        vi.advanceTimersByTime(1500) // the configuration update

        expect([...registeredEvents]).toEqual([`${accessory.aid}.${on.iid}`])
        expect(unsubscribed).not.toHaveBeenCalled()
      })

      it('keeps the registration while unused ids are not purged, as the service can come back under the same ids', async () => {
        bridge.disableUnusedIDPurge()
        await subscribe(accessory, on)
        const iid = on.iid

        accessory.removeService(switchService)
        vi.advanceTimersByTime(1500) // the configuration update
        expect([...registeredEvents]).toEqual([`${accessory.aid}.${iid}`])

        const back = accessory.addService(Service.Switch, 'Switch').getCharacteristic(Characteristic.On)
        vi.advanceTimersByTime(1500)
        expect(back.iid).toBe(iid)
        expect([...registeredEvents]).toEqual([`${accessory.aid}.${iid}`])
      })
    })

    it('validates bridged accessories when the bridge is validated', () => {
      const bridge = new Bridge('TestBridge', uuid.generate('bridge validation delegation'))
      const bridgedAccessory = new Accessory('Bridged Accessory', uuid.generate('validated bridged accessory'))
      bridgedAccessory.addService(Service.Switch)
      bridge.addBridgedAccessory(bridgedAccessory)

      const validateSpy = vi.spyOn(bridgedAccessory, 'validateAccessory')
      // @ts-expect-error: private access
      bridge.validateAccessory(true)

      expect(validateSpy).toHaveBeenCalledTimes(1)
      validateSpy.mockRestore()
    })

    describe('quarantine of bridged accessories with invalid characteristic permissions', () => {
      let bridge: Bridge
      let validAccessory: Accessory
      let offendingAccessory: Accessory
      let offendingService: Service
      let offendingCharacteristic: Characteristic
      let warningHandler: Mock
      let consoleErrorSpy: MockInstance
      let enqueueSpy: MockInstance

      // Serves the /accessories route the way a controller would and reports the aids that came back, which is everything HomeKit gets to see.
      const servedAids = async (): Promise<number[]> => {
        callback.mockReset()

        // @ts-expect-error: private access
        bridge.handleAccessories(connection, callback)
        await callbackPromise

        const response = callback.mock.calls[0][1] as AccessoriesResponse
        return response.accessories.map(served => served.aid)
      }

      const corruptPermissions = (): void => {
        offendingCharacteristic.props.perms = [null as unknown as Perms, Perms.NOTIFY]
      }

      beforeEach(() => {
        bridge = new Bridge('TestBridge', uuid.generate('bridge with quarantined accessory'))

        validAccessory = new Accessory('Valid Accessory', uuid.generate('valid accessory'))
        validAccessory.addService(Service.Switch)

        offendingAccessory = new Accessory('Invalid Accessory', uuid.generate('quarantined accessory'))
        offendingService = offendingAccessory.addService(Service.Switch)
        offendingCharacteristic = offendingService.getCharacteristic(Characteristic.On)

        bridge.addBridgedAccessories([validAccessory, offendingAccessory])
        bridge._identifierCache = new IdentifierCache(serverUsername)

        warningHandler = vi.fn()
        offendingAccessory.on(AccessoryEventTypes.CHARACTERISTIC_WARNING, warningHandler)

        consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        enqueueSpy = vi.spyOn(bridge, 'enqueueConfigurationUpdate')
      })

      afterEach(() => {
        consoleErrorSpy.mockRestore()
        enqueueSpy.mockRestore()
      })

      it('serves the bridge and its valid accessories only, attributing the fault once', async () => {
        corruptPermissions()

        const aids = await servedAids()

        expect(aids).toEqual([bridge.aid, validAccessory.aid])
        expect(aids).not.toContain(offendingAccessory.aid)

        // the exclusion is presentation-level: the accessory is still bridged, and only what we serve changed
        expect(bridge.bridgedAccessories).toContain(offendingAccessory)
        expect(offendingAccessory.bridged).toBe(true)
        expect(offendingAccessory.bridge).toBe(bridge)

        expect(warningHandler).toHaveBeenCalledTimes(1)
        expect(warningHandler).toHaveBeenCalledWith(expect.objectContaining({
          characteristic: offendingCharacteristic,
          type: CharacteristicWarningType.ERROR_MESSAGE,
          message: expect.stringMatching(/Invalid Accessory.*excluded from the accessory database.*Switch.*On.*contains invalid permissions/),
        }))
      })

      it('excludes an accessory whose permissions are corrupted after it was already served', async () => {
        expect(await servedAids()).toEqual([bridge.aid, validAccessory.aid, offendingAccessory.aid])

        corruptPermissions()

        expect(await servedAids()).toEqual([bridge.aid, validAccessory.aid])
      })

      it('serves the accessory again once its permissions are corrected, under the same aid', async () => {
        corruptPermissions()
        expect(await servedAids()).not.toContain(offendingAccessory.aid)

        const quarantinedAid = offendingAccessory.aid
        warningHandler.mockClear()
        offendingCharacteristic.props.perms = [Perms.PAIRED_READ, Perms.NOTIFY]

        expect(await servedAids()).toEqual([bridge.aid, validAccessory.aid, offendingAccessory.aid])
        expect(offendingAccessory.aid).toEqual(quarantinedAid)
        expect(warningHandler).not.toHaveBeenCalled()
      })

      it('enqueues a configuration update on entering and on leaving quarantine', async () => {
        await servedAids()
        enqueueSpy.mockClear()

        corruptPermissions()
        await servedAids()
        expect(enqueueSpy).toHaveBeenCalledTimes(1)

        offendingCharacteristic.props.perms = [Perms.PAIRED_READ, Perms.NOTIFY]
        await servedAids()
        expect(enqueueSpy).toHaveBeenCalledTimes(2)
      })

      it('settles while the accessory stays quarantined, without repeating itself', async () => {
        corruptPermissions()

        await servedAids()
        await servedAids()
        await servedAids()

        expect(warningHandler).toHaveBeenCalledTimes(1)
        expect(enqueueSpy).toHaveBeenCalledTimes(1)
      })

      it('quarantines an accessory whose permissions cannot be JSON-serialized, without failing the request', async () => {
        offendingCharacteristic.props.perms = [1n] as unknown as Perms[]

        expect(await servedAids()).toEqual([bridge.aid, validAccessory.aid])
        expect(warningHandler).toHaveBeenCalledTimes(1)
      })

      it('quarantines an accessory carrying a characteristic that was constructed with invalid permissions', async () => {
        const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

        const malformedCharacteristic = new Characteristic('Malformed', uuid.generate('characteristic constructed with invalid permissions'), {
          format: Formats.BOOL,
          perms: [null as unknown as Perms, Perms.NOTIFY],
        })

        // Construction is where a plugin hands us its own props, and a bare characteristic has nobody subscribed to it, so the console carries the warning.
        expect(consoleWarnSpy).toHaveBeenCalledTimes(1)
        expect(consoleWarnSpy.mock.calls[0][0]).toMatch(/Malformed.*contains invalid permissions/)

        offendingService.addCharacteristic(malformedCharacteristic)

        expect(await servedAids()).toEqual([bridge.aid, validAccessory.aid])
        expect(warningHandler).toHaveBeenCalledTimes(1)
        expect(warningHandler).toHaveBeenCalledWith(expect.objectContaining({
          characteristic: malformedCharacteristic,
          type: CharacteristicWarningType.ERROR_MESSAGE,
        }))

        consoleWarnSpy.mockRestore()
      })

      it('answers a read of an excluded accessory like a read of an id which does not exist', async () => {
        const name = offendingService.getCharacteristic(Characteristic.Name)
        const getHandler = vi.fn(() => 'Secret Name')
        name.onGet(getHandler)

        const read = async (): Promise<CharacteristicsReadResponse> => {
          callback.mockReset()
          // @ts-expect-error: private access
          bridge.handleGetCharacteristics(connection, {
            ids: [
              { aid: offendingAccessory.aid!, iid: name.iid! },
              { aid: validAccessory.aid!, iid: 1 },
            ],
            includeMeta: false,
            includeEvent: false,
            includeType: false,
            includePerms: false,
          }, callback)
          await callbackPromise
          return callback.mock.calls[0][1]
        }

        await servedAids() // assigns the ids
        expect((await read()).characteristics).toContainEqual({ aid: offendingAccessory.aid, iid: name.iid, value: 'Secret Name' })
        getHandler.mockClear()

        corruptPermissions()
        expect(await servedAids()).not.toContain(offendingAccessory.aid)

        const response = await read()
        expect(response.characteristics).toContainEqual({ aid: offendingAccessory.aid, iid: name.iid, status: HAPStatus.INVALID_VALUE_IN_REQUEST })
        expect(getHandler).not.toHaveBeenCalled()

        // back in the accessory database, back in reach
        offendingCharacteristic.props.perms = [Perms.PAIRED_READ, Perms.NOTIFY]
        expect((await read()).characteristics).toContainEqual({ aid: offendingAccessory.aid, iid: name.iid, value: 'Secret Name' })
      })

      it('answers a write or a subscription to an excluded accessory like one for an id which does not exist', async () => {
        const setHandler = vi.fn()
        offendingCharacteristic.onSet(setHandler)
        const subscribeHandler = vi.fn()
        offendingCharacteristic.on(CharacteristicEventTypes.SUBSCRIBE, subscribeHandler)
        const enableEventNotifications = vi.fn()
        const writer = {
          username: clientUsername0,
          hasEventNotifications: () => false,
          enableEventNotifications,
        } as unknown as HAPConnection

        const write = async (data: { value?: CharacteristicValue, ev?: boolean }): Promise<CharacteristicsWriteResponse> => {
          callback.mockReset()
          // @ts-expect-error: private access
          bridge.handleSetCharacteristics(writer, {
            characteristics: [
              { aid: offendingAccessory.aid!, iid: offendingCharacteristic.iid!, ...data },
            ],
          }, callback)
          await callbackPromise
          return callback.mock.calls[0][1]
        }

        await servedAids() // assigns the ids

        // the fault is on another characteristic, so this one is still well-formed and would take the write
        offendingService.getCharacteristic(Characteristic.Name).props.perms = [null as unknown as Perms]
        expect(await servedAids()).not.toContain(offendingAccessory.aid)

        const failed = { aid: offendingAccessory.aid, iid: offendingCharacteristic.iid, status: HAPStatus.INVALID_VALUE_IN_REQUEST }
        expect((await write({ value: true })).characteristics).toEqual([failed])
        expect(setHandler).not.toHaveBeenCalled()

        expect((await write({ ev: true })).characteristics).toEqual([failed])
        expect(enableEventNotifications).not.toHaveBeenCalled()
        expect(subscribeHandler).not.toHaveBeenCalled()
      })

      it('still ends the subscriptions to an excluded accessory when the connection closes', async () => {
        const unsubscribeHandler = vi.fn()
        offendingCharacteristic.on(CharacteristicEventTypes.UNSUBSCRIBE, unsubscribeHandler)

        await servedAids() // assigns the ids
        offendingCharacteristic.subscribe()
        corruptPermissions()
        expect(await servedAids()).not.toContain(offendingAccessory.aid)

        // @ts-expect-error: private access
        bridge.handleHAPConnectionClosed({
          getRegisteredEvents: () => new Set([`${offendingAccessory.aid}.${offendingCharacteristic.iid}`]),
          clearRegisteredEvents: vi.fn(),
        } as unknown as HAPConnection)

        expect(unsubscribeHandler).toHaveBeenCalledTimes(1)
      })

      it('excludes the same accessory from the configuration that determines the configuration number', async () => {
        corruptPermissions()

        const aids = await servedAids()
        // @ts-expect-error: private access
        const configuration = bridge.internalHAPRepresentation()

        expect(configuration.map(entry => entry.aid)).toEqual(aids)
      })
    })

    it.each`
      advertiser                 | republish
      ${MDNSAdvertiser.BONJOUR}  | ${false}
      ${MDNSAdvertiser.CIAO}     | ${false}
      ${MDNSAdvertiser.BONJOUR}  | ${true}
      ${MDNSAdvertiser.CIAO}     | ${true}
    `('clean Accessory publish and unpublish (advertiser: $advertiser; republish: $republish)', async ({ advertiser, republish }) => {
      const switchService = new Service.Switch('My Example Switch')
      accessory.addService(switchService)

      const publishInfo: PublishInfo = {
        username: serverUsername,
        pincode: '000-00-000',
        category: Categories.SWITCH,
        advertiser,
      }

      await accessory.publish(publishInfo)

      expect(accessory.displayName.startsWith(TEST_DISPLAY_NAME)).toBe(true)
      expect(accessory.displayName.length).toEqual(TEST_DISPLAY_NAME.length + 1 + 4) // added hash!

      await awaitEventOnce(accessory, AccessoryEventTypes.ADVERTISED)

      const displayNameWithIdentifyingMaterial = accessory.displayName

      await accessory.unpublish()

      if (!republish) {
        return
      }
      // This second round tests, that the Accessory is reusable after unpublished was called

      await PromiseTimeout(200)

      await accessory.publish(publishInfo)

      // ensure unification isn't done twice!
      expect(accessory.displayName).toEqual(displayNameWithIdentifyingMaterial)

      await awaitEventOnce(accessory, AccessoryEventTypes.ADVERTISED)
    })

    it('leaves the advertiser of the publish info of the caller as it was given', async () => {
      const warn = vi.spyOn(console, 'error').mockImplementation(() => {})
      const available = vi.spyOn(AvahiAdvertiser, 'isAvailable').mockResolvedValue(false)
      try {
        accessory.addService(new Service.Switch('My Example Switch'))

        const defaulted: PublishInfo = { username: serverUsername, pincode: '000-00-000', category: Categories.SWITCH }
        await accessory.publish(defaulted)
        expect(accessory._advertiser).toBeInstanceOf(CiaoAdvertiser)
        expect(defaulted).toEqual({ username: serverUsername, pincode: '000-00-000', category: Categories.SWITCH })
        await accessory.unpublish()

        // avahi is not available, so ciao is used instead: the caller still asked for avahi
        const fallback: PublishInfo = { ...defaulted, advertiser: MDNSAdvertiser.AVAHI }
        await accessory.publish(fallback)
        expect(accessory._advertiser).toBeInstanceOf(CiaoAdvertiser)
        expect(fallback.advertiser).toBe(MDNSAdvertiser.AVAHI)
      } finally {
        available.mockRestore()
        warn.mockRestore()
      }
    })

    describe('an unpublish or destroy while publish checks the advertiser', () => {
      let release: (available: boolean) => void
      let available: MockInstance

      beforeEach(() => {
        available = vi.spyOn(AvahiAdvertiser, 'isAvailable').mockImplementation(() => new Promise((resolve) => {
          release = resolve
        }))
        accessory.addService(new Service.Switch('My Example Switch'))
      })

      afterEach(() => {
        available.mockRestore()
      })

      const publishInfo = (): PublishInfo => ({
        username: serverUsername,
        pincode: '000-00-000',
        category: Categories.SWITCH,
        advertiser: MDNSAdvertiser.AVAHI,
      })

      it('stops the publish quietly after an unpublish', async () => {
        const publishing = accessory.publish(publishInfo())
        await accessory.unpublish()
        release(false) // unavailable: without the check, publish would go on with ciao

        await expect(publishing).resolves.toBeUndefined()
        expect(accessory._server).toBeUndefined()
        expect(accessory._advertiser).toBeUndefined()
      })

      it('rejects the publish with a clear message after a destroy', async () => {
        const publishing = accessory.publish(publishInfo())
        await accessory.destroy()
        release(false) // unavailable: without the check, publish would go on with ciao

        await expect(publishing).rejects.toThrow('The accessory was destroyed while it was being published')
        expect(accessory._server).toBeUndefined()
        expect(accessory._advertiser).toBeUndefined()
      })
    })

    it('clean Accessory publish and unpublish with default advertiser selection', async () => {
      const switchService = new Service.Switch('My Example Switch')
      accessory.addService(switchService)

      const publishInfo: PublishInfo = {
        username: serverUsername,
        pincode: '000-00-000',
        category: Categories.SWITCH,
        advertiser: undefined,
      }

      await accessory.publish(publishInfo)

      expect(accessory.displayName.startsWith(TEST_DISPLAY_NAME)).toBe(true)
      expect(accessory.displayName.length).toEqual(TEST_DISPLAY_NAME.length + 1 + 4) // added hash!

      await awaitEventOnce(accessory, AccessoryEventTypes.ADVERTISED)
    })
  })

  describe('accessory and Service naming checks', () => {
    let consoleWarnSpy: MockInstance

    beforeEach(() => {
      consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    })

    afterEach(() => {
      consoleWarnSpy.mockRestore()
    })

    it('accessory Name ending with !', async () => {
      const accessoryBadName = new Accessory('Bad Name!', uuid.generate('Bad Name'))

      const publishInfo: PublishInfo = {
        username: serverUsername,
        pincode: '000-00-000',
        category: Categories.SWITCH,
        advertiser: undefined,
      }

      await accessoryBadName.publish(publishInfo)
      expect(consoleWarnSpy).toHaveBeenCalledTimes(1)

      expect(consoleWarnSpy).toHaveBeenCalledWith('HAP-NodeJS WARNING: The accessory \'Bad Name!\' has an invalid \'Name\' characteristic (\'Bad Name!\'). Please ensure the name starts and ends with a letter or number. Only letters, numbers, spaces, apostrophes, and common punctuation are supported. Avoid emojis or unsupported symbols. This may prevent the accessory from being added in the Home App or cause unresponsiveness.')

      await awaitEventOnce(accessoryBadName, AccessoryEventTypes.ADVERTISED)
      await accessoryBadName?.unpublish()
      await accessoryBadName?.destroy()
    })

    it('accessory Name containing !', async () => {
      const accessoryBadName = new Accessory('Bad ! Name', uuid.generate('Bad Name'))

      const publishInfo: PublishInfo = {
        username: serverUsername,
        pincode: '000-00-000',
        category: Categories.SWITCH,
        advertiser: undefined,
      }

      await accessoryBadName.publish(publishInfo)
      expect(consoleWarnSpy).toHaveBeenCalledTimes(0)

      await awaitEventOnce(accessoryBadName, AccessoryEventTypes.ADVERTISED)
      await accessoryBadName?.unpublish()
      await accessoryBadName?.destroy()
    })

    it('accessory Name containing \'', async () => {
      const accessoryBadName = new Accessory('Bad \' Name', uuid.generate('Bad \' Name'))

      const publishInfo: PublishInfo = {
        username: serverUsername,
        pincode: '000-00-000',
        category: Categories.SWITCH,
        advertiser: undefined,
      }

      await accessoryBadName.publish(publishInfo)
      expect(consoleWarnSpy).toHaveBeenCalledTimes(0)

      await awaitEventOnce(accessoryBadName, AccessoryEventTypes.ADVERTISED)
      await accessoryBadName?.unpublish()
      await accessoryBadName?.destroy()
    })

    it('accessory Name starting with \'', async () => {
      const accessoryBadName = new Accessory('\'Bad Name', uuid.generate('Bad Name'))

      const publishInfo: PublishInfo = {
        username: serverUsername,
        pincode: '000-00-000',
        category: Categories.SWITCH,
        advertiser: undefined,
      }

      await accessoryBadName.publish(publishInfo)
      expect(consoleWarnSpy).toHaveBeenCalledTimes(2)

      expect(consoleWarnSpy).toHaveBeenCalledWith('HAP-NodeJS WARNING: The accessory \'\'Bad Name\' has an invalid \'Name\' characteristic (\'\'Bad Name\'). Please ensure the name starts and ends with a letter or number. Only letters, numbers, spaces, apostrophes, and common punctuation are supported. Avoid emojis or unsupported symbols. This may prevent the accessory from being added in the Home App or cause unresponsiveness.')

      await awaitEventOnce(accessoryBadName, AccessoryEventTypes.ADVERTISED)
      await accessoryBadName?.unpublish()
      await accessoryBadName?.destroy()
    })

    it('service Name containing !', async () => {
      const switchService = new Service.Switch('My Bad ! Switch')
      const accessoryBadName = new Accessory('Bad Name', uuid.generate('Bad Name'))
      accessoryBadName.addService(switchService)

      const publishInfo: PublishInfo = {
        username: serverUsername,
        pincode: '000-00-000',
        category: Categories.SWITCH,
        advertiser: undefined,
      }

      await accessoryBadName.publish(publishInfo)
      expect(consoleWarnSpy).toHaveBeenCalledTimes(0)

      await awaitEventOnce(accessoryBadName, AccessoryEventTypes.ADVERTISED)
      await accessoryBadName?.unpublish()
      await accessoryBadName?.destroy()
    })

    it('service Name ending with !', async () => {
      const switchService = new Service.Switch('My Bad Switch!')
      const accessoryBadName = new Accessory('Bad Name', uuid.generate('Bad Name'))
      accessoryBadName.addService(switchService)

      const publishInfo: PublishInfo = {
        username: serverUsername,
        pincode: '000-00-000',
        category: Categories.SWITCH,
        advertiser: undefined,
      }

      await accessoryBadName.publish(publishInfo)
      expect(consoleWarnSpy).toHaveBeenCalledTimes(1)

      expect(consoleWarnSpy).toHaveBeenCalledWith('HAP-NodeJS WARNING: The accessory \'My Bad Switch!\' has an invalid \'Name\' characteristic (\'My Bad Switch!\'). Please ensure the name starts and ends with a letter or number. Only letters, numbers, spaces, apostrophes, and common punctuation are supported. Avoid emojis or unsupported symbols. This may prevent the accessory from being added in the Home App or cause unresponsiveness.')

      await awaitEventOnce(accessoryBadName, AccessoryEventTypes.ADVERTISED)
      await accessoryBadName?.unpublish()
      await accessoryBadName?.destroy()
    })

    it('service Name containing \'', async () => {
      const switchService = new Service.Switch('My Bad \' Switch')
      const accessoryBadName = new Accessory('Bad Name', uuid.generate('Bad Name'))
      accessoryBadName.addService(switchService)

      const publishInfo: PublishInfo = {
        username: serverUsername,
        pincode: '000-00-000',
        category: Categories.SWITCH,
        advertiser: undefined,
      }

      await accessoryBadName.publish(publishInfo)
      expect(consoleWarnSpy).toHaveBeenCalledTimes(0)

      await awaitEventOnce(accessoryBadName, AccessoryEventTypes.ADVERTISED)
      await accessoryBadName?.unpublish()
      await accessoryBadName?.destroy()
    })

    it('service Name ending with \'', async () => {
      const switchService = new Service.Switch('My Bad Switch\'')
      const accessoryBadName = new Accessory('Bad Name', uuid.generate('Bad Name'))
      accessoryBadName.addService(switchService)

      const publishInfo: PublishInfo = {
        username: serverUsername,
        pincode: '000-00-000',
        category: Categories.SWITCH,
        advertiser: undefined,
      }

      await accessoryBadName.publish(publishInfo)
      expect(consoleWarnSpy).toHaveBeenCalledTimes(1)

      expect(consoleWarnSpy).toHaveBeenCalledWith('HAP-NodeJS WARNING: The accessory \'My Bad Switch\'\' has an invalid \'Name\' characteristic (\'My Bad Switch\'\'). Please ensure the name starts and ends with a letter or number. Only letters, numbers, spaces, apostrophes, and common punctuation are supported. Avoid emojis or unsupported symbols. This may prevent the accessory from being added in the Home App or cause unresponsiveness.')

      await awaitEventOnce(accessoryBadName, AccessoryEventTypes.ADVERTISED)
      await accessoryBadName?.unpublish()
      await accessoryBadName?.destroy()
    })

    it('service Name beginning with \'', async () => {
      const switchService = new Service.Switch('\'My Bad Switch')
      const accessoryBadName = new Accessory('Bad Name', uuid.generate('Bad Name'))
      accessoryBadName.addService(switchService)

      const publishInfo: PublishInfo = {
        username: serverUsername,
        pincode: '000-00-000',
        category: Categories.SWITCH,
        advertiser: undefined,
      }

      await accessoryBadName.publish(publishInfo)
      expect(consoleWarnSpy).toHaveBeenCalledTimes(1)

      expect(consoleWarnSpy).toHaveBeenCalledWith('HAP-NodeJS WARNING: The accessory \'\'My Bad Switch\' has an invalid \'Name\' characteristic (\'\'My Bad Switch\'). Please ensure the name starts and ends with a letter or number. Only letters, numbers, spaces, apostrophes, and common punctuation are supported. Avoid emojis or unsupported symbols. This may prevent the accessory from being added in the Home App or cause unresponsiveness.')

      await awaitEventOnce(accessoryBadName, AccessoryEventTypes.ADVERTISED)
      await accessoryBadName?.unpublish()
      await accessoryBadName?.destroy()
    })

    it('service ConfiguredName is not subject to Name character checks', async () => {
      // ConfiguredName is the user-editable label on services like InputSource,
      // Television and SmartSpeaker. Home accepts a wider character set there
      // than the HIG suggests for Name, so HAP-NodeJS must not warn on it.
      const switchService = new Service.Switch('Switch')
      const accessoryConfiguredName = new Accessory('Configured Name', uuid.generate('Configured Name'))
      switchService.addCharacteristic(Characteristic.ConfiguredName)
      accessoryConfiguredName.addService(switchService)

      const publishInfo: PublishInfo = {
        username: serverUsername,
        pincode: '000-00-000',
        category: Categories.SWITCH,
        advertiser: undefined,
      }

      await accessoryConfiguredName.publish(publishInfo)

      switchService.getCharacteristic(Characteristic.ConfiguredName).updateValue('Leave Home + 1')
      switchService.getCharacteristic(Characteristic.ConfiguredName).updateValue('\'Bad Name')

      expect(consoleWarnSpy).not.toHaveBeenCalled()

      await awaitEventOnce(accessoryConfiguredName, AccessoryEventTypes.ADVERTISED)
      await accessoryConfiguredName?.unpublish()
      await accessoryConfiguredName?.destroy()
    })
  })

  describe('pairing', () => {
    let defaultPairingInfo: PairingInformation

    beforeEach(() => {
      defaultPairingInfo = { username: clientUsername0, publicKey: clientPublicKey0, permission: PermissionTypes.ADMIN }
    })

    it('handleInitialPairSetupFinished', async () => {
      const advertiser = new BonjourHAPAdvertiser(accessoryInfoUnpaired)
      advertiser.updateAdvertisement = vi.fn()
      accessory._advertiser = advertiser

      accessoryInfoUnpaired.addPairedClient = vi.fn()
      accessory._accessoryInfo = accessoryInfoUnpaired

      const publicKey = crypto.randomBytes(32)
      const callback = vi.fn()
      // @ts-expect-error: private access
      accessory.handleInitialPairSetupFinished(clientUsername0, publicKey, callback)
      await settle()

      expect(accessoryInfoUnpaired.addPairedClient).toHaveBeenCalledTimes(1)
      expect(accessoryInfoUnpaired.addPairedClient).toHaveBeenCalledWith(clientUsername0, publicKey, PermissionTypes.ADMIN)

      expect(saveMock).toHaveBeenCalledTimes(1)

      expect(advertiser.updateAdvertisement).toHaveBeenCalledTimes(1)

      await advertiser.destroy()
    })

    describe('handleAddPairing', () => {
      it('unavailable', async () => {
        // @ts-expect-error: private access
        accessory.handleAddPairing(connection, clientUsername1, clientPublicKey1, PermissionTypes.USER, callback)
        await settle()
        expect(callback).toHaveBeenCalledWith(TLVErrorCode.UNAVAILABLE)
      })

      it('missing admin permissions', async () => {
        accessory._accessoryInfo = accessoryInfoUnpaired
        // @ts-expect-error: private access
        accessory.handleAddPairing(connection, clientUsername1, clientPublicKey1, PermissionTypes.USER, callback)
        await settle()
        expect(callback).toHaveBeenCalledWith(TLVErrorCode.AUTHENTICATION)
      })

      it.each([PermissionTypes.USER, PermissionTypes.ADMIN])(
        'adding pairing: %p', async (type) => {
          accessory._accessoryInfo = accessoryInfoPaired

          // @ts-expect-error: private access
          accessory.handleAddPairing(connection, clientUsername1, clientPublicKey1, type, callback)
          await settle()
          expect(callback).toHaveBeenCalledWith(0)

          const expectedPairings: PairingInformation[] = [
            defaultPairingInfo,
            { username: clientUsername1, publicKey: clientPublicKey1, permission: type },
          ]
          expect(accessoryInfoPaired.listPairings()).toEqual(expectedPairings)

          expect(accessoryInfoPaired.pairedAdminClients)
            .toEqual(type === PermissionTypes.ADMIN
              ? 2
              : 1)

          expect(saveMock).toHaveBeenCalledTimes(1)
        })

      it.each([
        { previous: PermissionTypes.USER, update: PermissionTypes.ADMIN },
        { previous: PermissionTypes.ADMIN, update: PermissionTypes.USER },
        { previous: PermissionTypes.USER, update: PermissionTypes.USER },
        { previous: PermissionTypes.ADMIN, update: PermissionTypes.ADMIN },
      ])(
        'update pairing: %p', async (type) => {
          accessory._accessoryInfo = accessoryInfoPaired
          accessoryInfoPaired.addPairedClient(clientUsername1, clientPublicKey1, type.previous)
          expect(accessoryInfoPaired.pairedAdminClients)
            .toEqual(type.previous === PermissionTypes.ADMIN
              ? 2
              : 1)

          // @ts-expect-error: private access
          accessory.handleAddPairing(connection, clientUsername1, clientPublicKey1, type.update, callback)
          await settle()
          expect(callback).toHaveBeenCalledWith(0)

          const expectedPairings: PairingInformation[] = [
            defaultPairingInfo,
            { username: clientUsername1, publicKey: clientPublicKey1, permission: type.update },
          ]
          expect(accessoryInfoPaired.listPairings()).toEqual(expectedPairings)

          expect(accessoryInfoPaired.pairedAdminClients)
            .toEqual(type.update === PermissionTypes.ADMIN
              ? 2
              : 1)

          expect(saveMock).toHaveBeenCalledTimes(1)
        })

      it('update permission with non-matching public key', async () => {
        accessory._accessoryInfo = accessoryInfoPaired
        accessoryInfoPaired.addPairedClient(clientUsername1, clientPublicKey1, PermissionTypes.USER)

        // @ts-expect-error: private access
        accessory.handleAddPairing(connection, clientUsername1, crypto.randomBytes(32), PermissionTypes.ADMIN, callback)
        await settle()
        expect(callback).toHaveBeenCalledWith(TLVErrorCode.UNKNOWN)
      })

      it('update permission with a public key which only differs in bytes that are not valid UTF-8', async () => {
        // 0x80 and 0x81 are both a lone UTF-8 continuation byte, so toString() turns both into the same U+FFFD
        const existingKey = Buffer.alloc(32, 0x80)
        accessory._accessoryInfo = accessoryInfoPaired
        accessoryInfoPaired.addPairedClient(clientUsername1, existingKey, PermissionTypes.USER)

        // @ts-expect-error: private access
        accessory.handleAddPairing(connection, clientUsername1, Buffer.alloc(32, 0x81), PermissionTypes.ADMIN, callback)
        await settle()
        expect(callback).toHaveBeenCalledWith(TLVErrorCode.UNKNOWN)
        expect(accessoryInfoPaired.pairedClients[clientUsername1].permission).toBe(PermissionTypes.USER)
      })
    })

    describe('handleRemovePairing', () => {
      let storage: typeof EventedHTTPServer.destroyExistingConnectionsAfterUnpair

      beforeEach(() => {
        storage = EventedHTTPServer.destroyExistingConnectionsAfterUnpair
        EventedHTTPServer.destroyExistingConnectionsAfterUnpair = vi.fn()
      })

      afterEach(() => {
        EventedHTTPServer.destroyExistingConnectionsAfterUnpair = storage
      })

      it('unavailable', async () => {
        // @ts-expect-error: private access
        accessory.handleRemovePairing(connection, clientUsername1, callback)
        await settle()
        expect(callback).toHaveBeenCalledWith(TLVErrorCode.UNAVAILABLE)
      })

      it('missing admin permissions', async () => {
        accessory._accessoryInfo = accessoryInfoUnpaired
        // @ts-expect-error: private access
        accessory.handleRemovePairing(connection, clientUsername1, callback)
        await settle()
        expect(callback).toHaveBeenCalledWith(TLVErrorCode.AUTHENTICATION)
      })

      it.each([PermissionTypes.ADMIN, PermissionTypes.USER])(
        'remove pairing: %s', async (type) => {
          const count = type === PermissionTypes.ADMIN
            ? 2
            : 1
          accessory._accessoryInfo = accessoryInfoPaired
          accessoryInfoPaired.addPairedClient(clientUsername1, clientPublicKey1, type)
          expect(accessoryInfoPaired.pairedAdminClients).toEqual(count)

          // @ts-expect-error: private access
          accessory.handleRemovePairing(connection, clientUsername1, callback)
          await settle()
          expect(callback).toHaveBeenCalledWith(0)

          expect(accessoryInfoPaired.listPairings())
            .toEqual([defaultPairingInfo])
          expect(accessoryInfoPaired.pairedAdminClients).toEqual(1)

          expect(EventedHTTPServer.destroyExistingConnectionsAfterUnpair).toHaveBeenCalledTimes(1)
          expect(EventedHTTPServer.destroyExistingConnectionsAfterUnpair)
            .toHaveBeenCalledWith(connection, clientUsername1)
        })

      it('remove last ADMIN pairing', async () => {
        accessory._accessoryInfo = accessoryInfoPaired
        accessoryInfoPaired.addPairedClient(clientUsername1, clientPublicKey1, PermissionTypes.USER)

        // a mock which just forwards to the normal function call, so that data integrity is ensured
        const _removePairedClient0Mock = vi.fn()
        // @ts-expect-error: private access
        _removePairedClient0Mock.mockImplementation(accessoryInfoPaired._removePairedClient0)
        // @ts-expect-error: private access
        accessoryInfoPaired._removePairedClient0 = _removePairedClient0Mock

        expect(accessoryInfoPaired.pairedAdminClients).toEqual(1)

        // after we removed pairing we also expect that the accessory is advertised as unpaired
        const advertiser = new BonjourHAPAdvertiser(accessoryInfoUnpaired)
        advertiser.updateAdvertisement = vi.fn()
        accessory._advertiser = advertiser
        const eventMock = vi.fn()
        accessory.on(AccessoryEventTypes.UNPAIRED, eventMock)

        // @ts-expect-error: private access
        accessory.handleRemovePairing(connection, clientUsername0, callback)
        await settle()
        expect(callback).toHaveBeenCalledWith(0)

        expect(accessoryInfoPaired.listPairings()).toEqual([])
        expect(accessoryInfoPaired.pairedAdminClients).toEqual(0)

        // verify calls to _removePairedClient0
        expect(_removePairedClient0Mock).toHaveBeenCalledTimes(2)
        expect(_removePairedClient0Mock)
          .toHaveBeenNthCalledWith(1, connection, clientUsername0)
        expect(_removePairedClient0Mock)
          .toHaveBeenNthCalledWith(2, connection, clientUsername1) // it shall also remove the user pairing

        expect(EventedHTTPServer.destroyExistingConnectionsAfterUnpair).toHaveBeenCalledTimes(2)

        // verify that accessory is marked as unpaired again
        expect(advertiser.updateAdvertisement).toHaveBeenCalledTimes(1)
        expect(eventMock).toHaveBeenCalledTimes(1)
      })
    })

    describe('handleListPairings', () => {
      it('unavailable', () => {
        // @ts-expect-error: private access
        accessory.handleListPairings(connection, callback)
        expect(callback).toHaveBeenCalledWith(TLVErrorCode.UNAVAILABLE)
      })

      it('missing admin permissions', () => {
        accessory._accessoryInfo = accessoryInfoUnpaired
        // @ts-expect-error: private access
        accessory.handleListPairings(connection, callback)
        expect(callback).toHaveBeenCalledWith(TLVErrorCode.AUTHENTICATION)

        accessory._accessoryInfo = accessoryInfoPaired
        accessoryInfoPaired.addPairedClient(clientUsername1, clientPublicKey1, PermissionTypes.USER)
        connection.username = clientUsername1
        // @ts-expect-error: private access
        accessory.handleListPairings(connection, callback)
        expect(callback).toHaveBeenCalledWith(TLVErrorCode.AUTHENTICATION)
      })

      it('list pairings', () => {
        accessory._accessoryInfo = accessoryInfoPaired
        // @ts-expect-error: private access
        accessory.handleListPairings(connection, callback)
        expect(callback).toHaveBeenCalledWith(0, [defaultPairingInfo])
      })
    })

    describe('answered once the pairing record is on disk', () => {
      const key = AccessoryInfo.persistKey(serverUsername)
      const thirdUsername = 'AB:CD:EF:00:11:25'
      let info: AccessoryInfo
      let advertiser: { destroy: Mock, updateAdvertisement: Mock }
      let paired: Mock
      let closed: MockInstance

      // An accessory serving a pairing record of its own, which holds the admin pairing of the controller the connection speaks for.
      beforeEach(async () => {
        info = AccessoryInfo.create(serverUsername)
        info.addPairedClient(clientUsername0, clientPublicKey0, PermissionTypes.ADMIN)
        await info.save()
        advertiser = {
          destroy: vi.fn(async () => undefined),
          updateAdvertisement: vi.fn(),
        }
        const internals = accessory as any
        internals._accessoryInfo = info
        internals._advertiser = advertiser
        paired = vi.fn()
        accessory.on(AccessoryEventTypes.PAIRED, paired)
        closed = vi.spyOn(EventedHTTPServer, 'destroyExistingConnectionsAfterUnpair').mockImplementation(() => undefined)
        vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      })

      afterEach(() => {
        vi.restoreAllMocks()
      })

      // Stores the record a change starts from, with the second controller's pairing beside the admin's where its permission is given, and answers the
      // record's text as the disk then holds it.
      async function stored(permission?: PermissionTypes): Promise<string> {
        if (permission !== undefined) {
          info.addPairedClient(clientUsername1, clientPublicKey1, permission)
        }

        await info.save()

        return storedText(key)!
      }

      // The record's pairings as each controller's username, public key and permission, which a later change to a pairing object leaves as read.
      function pairingsOf(record: AccessoryInfo): [string, string, PermissionTypes][] {
        return record.listPairings().map(({ permission, publicKey, username }) => [
          username,
          publicKey.toString('hex'),
          permission,
        ])
      }

      /* Has the advertiser behave as ciao's service does once an unpublish begins its destroy: the destroy marks the service destroyed at its start and
       * waits for its goodbye, and an update of a destroyed service throws. Answers the function that lets the goodbye go.
       */
      function goodbyeHeld(): () => void {
        const goodbye = deferred()
        let destroyed = false

        advertiser.destroy.mockImplementation(async () => {
          destroyed = true
          await goodbye.promise
        })
        advertiser.updateAdvertisement.mockImplementation(() => {
          if (destroyed) {
            throw new Error('Cannot update destroyed service!')
          }
        })

        return () => goodbye.resolve()
      }

      it.each([
        [
          'pair-setup\'s M6',
          // @ts-expect-error: private access
          (answer: Mock) => accessory.handleInitialPairSetupFinished(thirdUsername, clientPublicKey1, answer),
          [],
          1,
        ],
        [
          'an add\'s M2',
          // @ts-expect-error: private access
          (answer: Mock) => accessory.handleAddPairing(connection, clientUsername1, clientPublicKey1, PermissionTypes.USER, answer),
          [0],
          0,
        ],
        [
          'a removal\'s M2',
          // @ts-expect-error: private access
          (answer: Mock) => accessory.handleRemovePairing(connection, clientUsername0, answer),
          [0],
          0,
        ],
      ])('should write %s only once the pairing record\'s held write is released, pair-setup emitting PAIRED once after it', async (
        _,
        call,
        answered,
        pairedEvents,
      ) => {
        const held = holdWrites(key)
        const answer = vi.fn()

        try {
          call(answer)
          await held.reached
          await settle()

          expect(answer).not.toHaveBeenCalled()
          expect(paired).not.toHaveBeenCalled()

          held.release()
          await until(() => answer.mock.calls.length > 0)
        } finally {
          held.restore()
        }

        expect(answer.mock.calls).toEqual([answered])
        expect(paired).toHaveBeenCalledTimes(pairedEvents)
      })

      it.each([
        {
          change: 'pair-setup',
          pairing: undefined,
          // @ts-expect-error: private access
          call: (answer: Mock) => accessory.handleInitialPairSetupFinished(thirdUsername, clientPublicKey1, answer),
          refused: [
            expect.any(Error),
          ],
        },
        {
          change: 'an add',
          pairing: undefined,
          // @ts-expect-error: private access
          call: (answer: Mock) => accessory.handleAddPairing(connection, clientUsername1, clientPublicKey1, PermissionTypes.ADMIN, answer),
          refused: [TLVErrorCode.UNKNOWN],
        },
        {
          change: 'a permission update',
          pairing: PermissionTypes.USER,
          // @ts-expect-error: private access
          call: (answer: Mock) => accessory.handleAddPairing(connection, clientUsername1, clientPublicKey1, PermissionTypes.ADMIN, answer),
          refused: [TLVErrorCode.UNKNOWN],
        },
        {
          change: 'the last admin\'s removal',
          pairing: PermissionTypes.USER,
          // @ts-expect-error: private access
          call: (answer: Mock) => accessory.handleRemovePairing(connection, clientUsername0, answer),
          refused: [TLVErrorCode.UNKNOWN],
        },
      ] as { call: (answer: Mock) => void, change: string, pairing?: PermissionTypes, refused: unknown[] }[])(
        'should refuse $change whose save fails, memory, the store and the file reading as before it, with no event, advertisement, clear or reset',
        async ({ call, pairing, refused }) => {
          const before = await stored(pairing)
          const pairingsBefore = pairingsOf(info)
          const store = HAPStorage.storage()
          const emit = vi.spyOn(accessory, 'emit')
          const clear = vi.spyOn(RecordingProvisioning, 'clearProvisioning')
          const reset = vi.spyOn(accessory, 'handleAccessoryUnpairedForControllers')
          const failing = failWrites(key, 'ENOSPC')
          const answer = vi.fn()

          try {
            call(answer)
            await until(() => answer.mock.calls.length > 0)
            await store.idle()

            expect(answer.mock.calls).toEqual([refused])
            expect(pairingsOf(info)).toEqual(pairingsBefore)
            expect(store.getItem(key)).toEqual(JSON.parse(before))
            expect(storedText(key)).toBe(before)
          } finally {
            failing.restore()
            await store.settled(key)
          }

          expect(storedText(key)).toBe(before)
          expect(emit).not.toHaveBeenCalled()
          expect(advertiser.updateAdvertisement).not.toHaveBeenCalled()
          expect(clear).not.toHaveBeenCalled()
          expect(reset).not.toHaveBeenCalled()
        },
      )

      it('should leave the connections a failed removal closed closed', async () => {
        await stored(PermissionTypes.USER)
        const failing = failWrites(key, 'ENOSPC')
        const answer = vi.fn()

        try {
          // @ts-expect-error: private access
          accessory.handleRemovePairing(connection, clientUsername0, answer)
          await until(() => answer.mock.calls.length > 0)
        } finally {
          failing.restore()
          await HAPStorage.storage().settled(key)
        }

        // the removal of the last admin closed every controller's connections, and putting the pairings back opens none of them again
        expect(closed.mock.calls).toEqual([
          [connection, clientUsername0],
          [connection, clientUsername1],
        ])
        expect(info.isPaired(clientUsername0)).toBe(true)
        expect(info.isPaired(clientUsername1)).toBe(true)
      })

      it.each([
        [
          'lands',
          (held: HeldWrites) => held.release(),
          0,
        ],
        [
          'fails',
          (held: HeldWrites) => held.fail('EIO'),
          TLVErrorCode.UNKNOWN,
        ],
      ])('should only answer the hub of a removal whose accessory a destroy took while its save was held and then %s', async (_, settleWrite, refused) => {
        await stored(PermissionTypes.USER)
        const held = holdWrites(key)
        const save = vi.spyOn(info, 'save')
        const emit = vi.spyOn(accessory, 'emit')
        const clear = vi.spyOn(RecordingProvisioning, 'clearProvisioning')
        const reset = vi.spyOn(accessory, 'handleAccessoryUnpairedForControllers')
        const unhandled = vi.fn()
        const answer = vi.fn()
        process.on('unhandledRejection', unhandled)

        try {
          // @ts-expect-error: private access
          accessory.handleRemovePairing(connection, clientUsername0, answer)
          await held.reached
          const destroyed = accessory.destroy()
          settleWrite(held)
          await until(() => answer.mock.calls.length > 0)
          await destroyed
          await settle()
        } finally {
          process.off('unhandledRejection', unhandled)
          held.restore()
        }

        expect(answer.mock.calls).toEqual([
          [refused],
        ])
        expect(save).toHaveBeenCalledOnce()
        expect(info.listPairings()).toEqual([])
        expect(emit.mock.calls.filter(([event]) => String(event) === AccessoryEventTypes.UNPAIRED)).toEqual([])
        expect(advertiser.updateAdvertisement).not.toHaveBeenCalled()
        expect(clear).not.toHaveBeenCalled()
        expect(reset).not.toHaveBeenCalled()
        expect(unhandled).not.toHaveBeenCalled()
      })

      it('should refuse two adds from two admins whose shared write is held and then fails, the pairings as they stood before both', async () => {
        const before = await stored(PermissionTypes.ADMIN)
        const pairingsBefore = pairingsOf(info)
        const store = HAPStorage.storage()
        const held = holdWrites(key)
        const first = vi.fn()
        const second = vi.fn()

        try {
          // @ts-expect-error: private access
          accessory.handleAddPairing({ username: clientUsername0 } as HAPConnection, thirdUsername, crypto.randomBytes(32), PermissionTypes.USER, first)
          // @ts-expect-error: private access
          accessory.handleAddPairing({ username: clientUsername1 } as HAPConnection, 'AB:CD:EF:00:11:26', crypto.randomBytes(32), PermissionTypes.ADMIN, second)
          await held.reached
          held.fail('EIO')
          await until(() => first.mock.calls.length > 0 && second.mock.calls.length > 0)
          await store.idle()
        } finally {
          held.restore()
        }

        expect(first.mock.calls).toEqual([
          [TLVErrorCode.UNKNOWN],
        ])
        expect(second.mock.calls).toEqual([
          [TLVErrorCode.UNKNOWN],
        ])
        expect(pairingsOf(info)).toEqual(pairingsBefore)
        expect(store.getItem(key)).toEqual(JSON.parse(before))
        expect(storedText(key)).toBe(before)
      })

      it('should keep a pairing made again while a removal of it waited for its save, which then fails, its undo putting back nothing over it', async () => {
        await stored(PermissionTypes.ADMIN)
        const held = holdWrites(key)
        const publicKey = crypto.randomBytes(32)
        const removal = vi.fn()
        const add = vi.fn()

        // The removal's write is held, the pairing is added again with another key while it waits, and the held write then fails, the stand-in taken off
        // before the add's write reaches its rename.
        try {
          // @ts-expect-error: private access
          accessory.handleRemovePairing(connection, clientUsername1, removal)
          await held.reached
          // @ts-expect-error: private access
          accessory.handleAddPairing(connection, clientUsername1, publicKey, PermissionTypes.USER, add)
          held.fail('EIO')
          held.restore()
          await HAPStorage.storage().idle()
          await settle()
        } finally {
          held.restore()
        }

        expect({
          add: add.mock.calls,
          removal: removal.mock.calls,
        }).toEqual({
          add: [
            [0],
          ],
          removal: [
            [TLVErrorCode.UNKNOWN],
          ],
        })
        expect(pairingsOf(info)).toEqual([
          [
            clientUsername0,
            clientPublicKey0.toString('hex'),
            PermissionTypes.ADMIN,
          ],
          [
            clientUsername1,
            publicKey.toString('hex'),
            PermissionTypes.USER,
          ],
        ])
      })

      it('should answer a last removal whose save lands while an unpublish sends its goodbye, then tell UNPAIRED, clear the provisioning and reset the '
        + 'controllers once each', async () => {
        await stored(PermissionTypes.USER)
        const sendGoodbye = goodbyeHeld()
        const held = holdWrites(key)
        const emit = vi.spyOn(accessory, 'emit')
        const clear = vi.spyOn(RecordingProvisioning, 'clearProvisioning')
        const reset = vi.spyOn(accessory, 'handleAccessoryUnpairedForControllers')
        const answer = vi.fn()
        let unpublished: Promise<void> | undefined

        try {
          // @ts-expect-error: private access
          accessory.handleRemovePairing(connection, clientUsername0, answer)
          await held.reached
          unpublished = accessory.unpublish()
          held.release()
          await HAPStorage.storage().settled(key)
          await settle()
        } finally {
          sendGoodbye()
          held.restore()
          await unpublished
        }

        expect(answer.mock.calls).toEqual([
          [0],
        ])
        expect(info.listPairings()).toEqual([])
        expect({
          clears: clear.mock.calls.length,
          resets: reset.mock.calls.length,
          unpaired: emit.mock.calls.filter(([event]) => String(event) === AccessoryEventTypes.UNPAIRED).length,
        }).toEqual({ clears: 1, resets: 1, unpaired: 1 })
      })

      it('should answer pair-setup whose save lands while an unpublish sends its goodbye, then tell PAIRED once', async () => {
        const sendGoodbye = goodbyeHeld()
        const held = holdWrites(key)
        const answer = vi.fn()
        let unpublished: Promise<void> | undefined

        try {
          // @ts-expect-error: private access
          accessory.handleInitialPairSetupFinished(thirdUsername, clientPublicKey1, answer)
          await held.reached
          unpublished = accessory.unpublish()
          held.release()
          await HAPStorage.storage().settled(key)
          await settle()
        } finally {
          sendGoodbye()
          held.restore()
          await unpublished
        }

        expect(info.isPaired(thirdUsername)).toBe(true)
        expect(answer.mock.calls).toEqual([[]])
        expect(paired).toHaveBeenCalledOnce()
      })

      it('should answer two admins each removing its own pairing at once over one held write, telling UNPAIRED, clearing the provisioning and resetting '
        + 'the controllers once', async () => {
        await stored(PermissionTypes.ADMIN)
        const held = holdWrites(key)
        const emit = vi.spyOn(accessory, 'emit')
        const clear = vi.spyOn(RecordingProvisioning, 'clearProvisioning')
        const reset = vi.spyOn(accessory, 'handleAccessoryUnpairedForControllers')
        const first = vi.fn()
        const second = vi.fn()

        try {
          // @ts-expect-error: private access
          accessory.handleRemovePairing({ username: clientUsername0 } as HAPConnection, clientUsername0, first)
          // @ts-expect-error: private access
          accessory.handleRemovePairing({ username: clientUsername1 } as HAPConnection, clientUsername1, second)
          await held.reached
          held.release()
          await HAPStorage.storage().settled(key)
          await settle()
        } finally {
          held.restore()
        }

        expect({
          first: first.mock.calls,
          second: second.mock.calls,
        }).toEqual({
          first: [
            [0],
          ],
          second: [
            [0],
          ],
        })
        expect(info.listPairings()).toEqual([])
        expect({
          clears: clear.mock.calls.length,
          resets: reset.mock.calls.length,
          unpaired: emit.mock.calls.filter(([event]) => String(event) === AccessoryEventTypes.UNPAIRED).length,
        }).toEqual({ clears: 1, resets: 1, unpaired: 1 })
      })

      it('should answer pair-setup before it updates the advertisement', async () => {
        const answer = vi.fn()

        // @ts-expect-error: private access
        accessory.handleInitialPairSetupFinished(thirdUsername, clientPublicKey1, answer)
        await HAPStorage.storage().settled(key)
        await settle()

        expect(answer.mock.invocationCallOrder[0]).toBeLessThan(advertiser.updateAdvertisement.mock.invocationCallOrder[0])
      })

      it.each([
        [
          AccessoryEventTypes.PAIRED,
          (listener: () => void) => accessory.on(AccessoryEventTypes.PAIRED, listener),
          undefined,
          // @ts-expect-error: private access
          (answer: Mock) => accessory.handleInitialPairSetupFinished(thirdUsername, clientPublicKey1, answer),
          [],
          `the pairing of ${thirdUsername}`,
        ],
        [
          AccessoryEventTypes.UNPAIRED,
          (listener: () => void) => accessory.on(AccessoryEventTypes.UNPAIRED, listener),
          PermissionTypes.USER,
          // @ts-expect-error: private access
          (answer: Mock) => accessory.handleRemovePairing(connection, clientUsername0, answer),
          [0],
          `the removal of the pairing of ${clientUsername0}`,
        ],
      ])('should warn once of a listener of the %s event that throws, naming the accessory, the change and the failure, the hub answered first', async (
        _,
        listen,
        pairing,
        call,
        answered,
        change,
      ) => {
        await stored(pairing)
        const warn = vi.mocked(console.warn)
        const answer = vi.fn()

        listen(() => {
          throw new Error('The listener failed.')
        })
        call(answer)
        await HAPStorage.storage().settled(key)
        await settle()

        expect(answer.mock.calls).toEqual([answered])
        expect(warn).toHaveBeenCalledOnce()
        expect(String(warn.mock.calls[0][0])).toMatch(new RegExp(`^\\[${TEST_DISPLAY_NAME}\\] Answering ${change} threw an error: Error: The listener failed\\.`))
        expect(answer.mock.invocationCallOrder[0]).toBeLessThan(warn.mock.invocationCallOrder[0])
      })
    })
  })

  describe('published switch service', () => {
    let switchService: Service
    let onCharacteristic: Characteristic

    const aid = 1
    const iids = {
      accessoryInformation: 1,
      identify: 2,
      manufacturer: 3,
      model: 4,
      accessoryName: 5,
      serialNumber: 6,
      firmwareRevision: 7,

      switch: 8,
      switchName: 9,
      on: 10,

      protocolInformation: 11,
      version: 12,
    }

    beforeEach(() => {
      const loadBackup = AccessoryInfo.load
      AccessoryInfo.load = vi.fn(() => {
        // inject our mocked accessoryInfo object
        return accessoryInfoPaired
      })

      const publishInfo: PublishInfo = {
        username: serverUsername,
        pincode: '123-45-678',
        category: Categories.SWITCH,
        advertiser: MDNSAdvertiser.BONJOUR,
      }

      switchService = new Service.Switch('Switch')
      accessory.addService(switchService)

      onCharacteristic = switchService.getCharacteristic(Characteristic.On)

      accessory.publish(publishInfo)

      AccessoryInfo.load = loadBackup

      // saveMock may be called in `publish`
      saveMock.mockReset()

      // eslint-disable-next-line test/no-standalone-expect -- a sanity check on the shared setup
      expect(aid).toEqual(accessory.aid)
    })

    it('purgeUnusedIDs', () => {
      expect(accessory.shouldPurgeUnusedIDs).toBeTruthy()
      accessory.purgeUnusedIDs()
      expect(accessory.shouldPurgeUnusedIDs).toBeTruthy()

      accessory.disableUnusedIDPurge()

      expect(accessory.shouldPurgeUnusedIDs).toBeFalsy()
      accessory.purgeUnusedIDs()
      expect(accessory.shouldPurgeUnusedIDs).toBeFalsy()

      accessory.enableUnusedIDPurge()
      expect(accessory.shouldPurgeUnusedIDs).toBeTruthy()
    })

    it('setupURI', () => {
      let setupURI = accessory.setupURI()

      const originalSetupURI = setupURI

      expect(setupURI.startsWith('X-HM://')).toBeTruthy()
      setupURI = setupURI.substring(7)

      const encodedPayload = setupURI.substring(0, 9)
      const setupId = setupURI.substring(9)

      expect(setupId).toEqual(accessory._setupID)

      const payload = Number.parseInt(encodedPayload, 36)
      const low = payload & 0xFFFFFFFF
      const high = (payload - low) / 0x100000000

      const setupCode = low & 0x7FFFFFF
      const pairedWithController = (low >> 27) & 0x01
      const supportsIP = (low >> 28) & 0x01
      const supportsBLE = (low >> 29) & 0x01
      const supportsWAC = (low >> 30) & 0x01
      const category = ((low >> 31) & 0x01) + ((high & 0x7F) << 1)
      const reserved = (high >> 8) & 0xF
      const version = (high >> 12) & 0x7

      expect(setupCode).toEqual(parseInt(accessory._accessoryInfo!.pincode.replace(/-/g, ''), 10))
      expect(pairedWithController).toEqual(0)
      expect(supportsIP).toEqual(1)
      expect(supportsBLE).toEqual(0)
      expect(supportsWAC).toEqual(0)
      expect(category).toEqual(Categories.SWITCH)
      expect(reserved).toEqual(0)
      expect(version).toEqual(0)

      expect(accessory.setupURI()).toEqual(originalSetupURI)
    })

    describe('handleAccessories', () => {
      const characteristicHAPInfo = async (
        characteristicConstructor: new () => Characteristic,
        iid: number,
        value?: CharacteristicValue,
      ): Promise<CharacteristicJsonObject> => {
        const characteristic = new characteristicConstructor()
        if (value !== undefined) {
          characteristic.value = value
        }
        characteristic.iid = iid
        return characteristic.toHAP(connection)
      }

      it('accessories database retrieval', async () => {
        // @ts-expect-error: private access
        accessory.handleAccessories(connection, callback)

        await callbackPromise

        // TODO test Service.toHAP and Characteristic.toHAP separately!
        const expected: AccessoriesResponse = {
          accessories: [
            {
              aid,
              services: [
                {
                  iid: iids.accessoryInformation,
                  type: toShortForm(Service.AccessoryInformation.UUID),
                  hidden: undefined,
                  primary: undefined,
                  characteristics: [
                    await characteristicHAPInfo(Characteristic.Identify, iids.identify),
                    await characteristicHAPInfo(Characteristic.Manufacturer, iids.manufacturer),
                    await characteristicHAPInfo(Characteristic.Model, iids.model),
                    await characteristicHAPInfo(Characteristic.Name, iids.accessoryName, accessory.displayName),
                    await characteristicHAPInfo(Characteristic.SerialNumber, iids.serialNumber),
                    await characteristicHAPInfo(Characteristic.FirmwareRevision, iids.firmwareRevision),
                  ],
                },
                {
                  iid: iids.switch,
                  type: toShortForm(Service.Switch.UUID),
                  hidden: undefined,
                  primary: undefined,
                  characteristics: [
                    await characteristicHAPInfo(Characteristic.Name, iids.switchName, 'Switch'),
                    await characteristicHAPInfo(Characteristic.On, iids.on, false),
                  ],
                },
                {
                  iid: iids.protocolInformation,
                  type: toShortForm(Service.ProtocolInformation.UUID),
                  hidden: undefined,
                  primary: undefined,
                  characteristics: [
                    await characteristicHAPInfo(Characteristic.Version, iids.version, '1.1.0'),
                  ],
                },
              ],
            },
          ],
        }
        expect(callback).toHaveBeenCalledTimes(1)
        expect(callback).toHaveBeenCalledWith(undefined, expected)
      })
    })

    describe('handleGetCharacteristic', () => {
      const testRequestResponse = async (
        request: Partial<CharacteristicsReadRequest>,
        ...expectedReadData: CharacteristicReadData[]
      ): Promise<void> => {
        // @ts-expect-error: private access
        accessory.handleGetCharacteristics(connection, {
          ids: [],
          includeMeta: false,
          includeEvent: false,
          includeType: false,
          includePerms: false,
          ...request,
        }, callback)

        await callbackPromise

        const expectedResponse: CharacteristicsReadResponse = {
          characteristics: expectedReadData,
        }

        expect(callback).toHaveBeenCalledTimes(1)
        expect(callback).toHaveBeenCalledWith(undefined, expectedResponse)

        callback.mockReset()
      }

      it('read Switch.On characteristic', async () => {
        await testRequestResponse({
          ids: [
            { aid, iid: iids.on },
          ],
        }, {
          aid,
          iid: iids.on,
          value: 0,
        })

        // testing that errors are forwarded properly!
        onCharacteristic.onGet(() => {
          throw new HapStatusError(HAPStatus.OUT_OF_RESOURCE)
        })

        await testRequestResponse({
          ids: [
            { aid, iid: iids.on },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.OUT_OF_RESOURCE,
        })
      })

      it('read non-existent characteristic', async () => {
        await testRequestResponse({
          ids: [
            { aid: 2, iid: iids.on },
          ],
        }, {
          aid: 2,
          iid: iids.on,
          status: HAPStatus.INVALID_VALUE_IN_REQUEST,
        })

        await testRequestResponse({
          ids: [
            { aid, iid: 15 },
          ],
        }, {
          aid,
          iid: 15,
          status: HAPStatus.INVALID_VALUE_IN_REQUEST,
        })
      })

      it('reading write-only characteristic', async () => {
        await testRequestResponse({
          ids: [
            { aid, iid: iids.identify },
          ],
        }, {
          aid,
          iid: iids.identify,
          status: HAPStatus.WRITE_ONLY_CHARACTERISTIC,
        })
      })

      it('read includeMeta, includePerms, includeType, includeEvent', async () => {
        const ids = [
          { aid, iid: iids.on },
        ]
        const partialExpectedResponse = {
          aid,
          iid: iids.on,
          value: 0,
        }

        const customCharacteristic = new Characteristic('Custom', uuid.generate('custom'), {
          format: Formats.UINT64,
          perms: [Perms.PAIRED_READ],
          unit: Units.SECONDS,
          minValue: 10,
          maxValue: 100,
          minStep: 2,
        })
        customCharacteristic.value = 20
        switchService.addCharacteristic(customCharacteristic)
        accessory._assignIDs(accessory._identifierCache!)

        await testRequestResponse({
          ids,
          includeMeta: true,
        }, {
          ...partialExpectedResponse,
          format: Formats.BOOL,
        })

        await testRequestResponse({
          ids: [
            { aid, iid: customCharacteristic.iid! },
          ],
          includeMeta: true,
        }, {
          aid,
          iid: customCharacteristic.iid!,
          value: 20,
          format: Formats.UINT64,
          unit: Units.SECONDS,
          minValue: 10,
          maxValue: 100,
          minStep: 2,
        })

        await testRequestResponse({
          ids: [
            { aid, iid: iids.serialNumber },
          ],
          includeMeta: true,
        }, {
          aid,
          iid: 6,
          value: 'Default-SerialNumber',
          format: Formats.STRING,
          maxLen: 64,
        })

        await testRequestResponse({
          ids,
          includePerms: true,
        }, {
          ...partialExpectedResponse,
          perms: [Perms.NOTIFY, Perms.PAIRED_READ, Perms.PAIRED_WRITE],
        })

        await testRequestResponse({
          ids,
          includeType: true,
        }, {
          ...partialExpectedResponse,
          type: toShortForm(Characteristic.On.UUID),
        })

        const hasEventNotificationsMock: Mock<(aid: number, iid: number) => boolean> = vi.fn()
        connection.hasEventNotifications = hasEventNotificationsMock

        hasEventNotificationsMock.mockImplementationOnce(() => true)
        await testRequestResponse({
          ids,
          includeEvent: true,
        }, {
          ...partialExpectedResponse,
          ev: true,
        })
        expect(hasEventNotificationsMock).toHaveBeenCalledWith(aid, iids.on)
        hasEventNotificationsMock.mockReset()

        hasEventNotificationsMock.mockImplementationOnce(() => false)
        await testRequestResponse({
          ids,
          includeEvent: true,
        }, {
          ...partialExpectedResponse,
          ev: false,
        })
        expect(hasEventNotificationsMock).toHaveBeenCalledWith(aid, iids.on)
      })

      it('reading adminOnly', async () => {
        onCharacteristic.setProps({
          adminOnlyAccess: [Access.READ],
        })

        await testRequestResponse({
          ids: [
            { aid, iid: iids.on },
          ],
        }, {
          aid,
          iid: iids.on,
          value: 0,
        })

        connection.username = clientUsername1
        await testRequestResponse({
          ids: [
            { aid, iid: iids.on },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.INSUFFICIENT_PRIVILEGES,
        })

        connection.username = undefined
        accessory._accessoryInfo = undefined

        await testRequestResponse({
          ids: [
            { aid, iid: iids.on },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.INSUFFICIENT_PRIVILEGES,
        })
      })
    })

    describe('aid.iid format validation in handleHAPConnectionClosed', () => {
      it('should skip registered events without a dot separator', () => {
        const clearMock = vi.fn()
        const mockConnection = {
          getRegisteredEvents: vi.fn().mockReturnValue(new Set([
            'malformed', // no dot — without the fix this triggers parseInt(undefined)
            `${aid}.${iids.on}`, // valid
          ])),
          clearRegisteredEvents: clearMock,
        } as unknown as HAPConnection

        // @ts-expect-error: private access
        expect(() => accessory.handleHAPConnectionClosed(mockConnection)).not.toThrow()
        expect(clearMock).toHaveBeenCalled()
      })

      it('should skip empty registered event strings', () => {
        const mockConnection = {
          getRegisteredEvents: vi.fn().mockReturnValue(new Set(['', `${aid}.${iids.on}`])),
          clearRegisteredEvents: vi.fn(),
        } as unknown as HAPConnection

        // @ts-expect-error: private access
        expect(() => accessory.handleHAPConnectionClosed(mockConnection)).not.toThrow()
      })
    })

    describe('non-null assertions in accessory lookups', () => {
      it('slow read / timeout warning should not crash for unknown aid.iid in request', async () => {
        vi.useFakeTimers()

        try {
          // @ts-expect-error: private access
          accessory.handleGetCharacteristics(connection, {
            ids: [
              { aid: 999, iid: 999 }, // unknown accessory — exercises `!accessory`
              { aid, iid: 9999 }, // known accessory, unknown iid — exercises `!characteristic`
            ],
            includeMeta: false,
            includeEvent: false,
            includeType: false,
            includePerms: false,
          }, callback)

          // 3s slow read warning fires; without the fix this would throw on
          // `accessory!.getCharacteristicByIID(...)` or `characteristic!.displayName`.
          vi.advanceTimersByTime(3000)
          // 6s later the timeout warning fires and the response is emitted.
          vi.advanceTimersByTime(6000)

          await callbackPromise
          expect(callback).toHaveBeenCalledTimes(1)
          // unknown ids are skipped, so the response has no characteristics
          expect(callback.mock.calls[0][1].characteristics).toEqual([])
        } finally {
          vi.useRealTimers()
        }
      })

      it('slow write / timeout warning should not crash for unknown aid.iid in request', async () => {
        vi.useFakeTimers()

        try {
          // @ts-expect-error: private access
          accessory.handleSetCharacteristics(connection, {
            characteristics: [
              { aid: 999, iid: 999, value: true },
              { aid, iid: 9999, value: true },
            ],
          }, callback)

          vi.advanceTimersByTime(3000)
          vi.advanceTimersByTime(6000)

          await callbackPromise
          expect(callback).toHaveBeenCalledTimes(1)
        } finally {
          vi.useRealTimers()
        }
      })
    })

    describe('handleSetCharacteristic', () => {
      let consoleWarnSpy: MockInstance

      beforeEach(() => {
        // Mock console.warn before each test that needs it
        consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      })

      afterEach(() => {
        // Restore console.warn after each test
        consoleWarnSpy.mockRestore()
      })

      const testRequestResponse = async (
        request: Partial<CharacteristicsWriteRequest>,
        ...expectedReadData: CharacteristicWriteData[]
      ): Promise<void> => {
        // @ts-expect-error: private access
        accessory.handleSetCharacteristics(connection, {
          characteristics: [],
          ...request,
        }, callback)

        await callbackPromise

        const expectedResponse: CharacteristicsWriteResponse = {
          characteristics: expectedReadData,
        }

        expect(callback).toHaveBeenCalledTimes(1)
        expect(callback).toHaveBeenCalledWith(undefined, expectedResponse)

        callback.mockReset()
      }

      it('write Switch.On characteristic', async () => {
        await testRequestResponse({
          characteristics: [
            {
              aid,
              iid: iids.on,
              value: true,
            },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.SUCCESS,
        })

        expect(onCharacteristic.value).toEqual(true)

        // testing that errors are forwarder properly
        onCharacteristic.onSet(() => {
          throw new HapStatusError(HAPStatus.RESOURCE_BUSY)
        })

        await testRequestResponse({
          characteristics: [
            {
              aid,
              iid: iids.on,
              value: true,
            },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.RESOURCE_BUSY,
        })
      })

      it.each([true, false])(
        'write-response characteristic with requesting r: %s', async (rValue) => {
          onCharacteristic.props.perms.push(Perms.WRITE_RESPONSE)

          onCharacteristic.on(CharacteristicEventTypes.SET, (value, callback) => {
            expect(value).toEqual(false)
            callback(undefined, true)
          })

          await testRequestResponse({
            characteristics: [
              {
                aid,
                iid: iids.on,
                value: false,
                r: rValue,
              },
            ],
          }, {
            aid,
            iid: iids.on,
            status: HAPStatus.SUCCESS,
            value: rValue ? 1 : undefined,
          })
        })

      it('should return a write response of false', async () => {
        onCharacteristic.props.perms.push(Perms.WRITE_RESPONSE)
        onCharacteristic.onSet(() => false)

        await testRequestResponse({
          characteristics: [
            {
              aid,
              iid: iids.on,
              value: true,
              r: true,
            },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.SUCCESS,
          value: 0,
        })
      })

      it('requesting write-response on non-write-response characteristic', async () => {
        onCharacteristic.onSet(() => {
          return true // write response
        })

        await testRequestResponse({
          characteristics: [
            {
              aid,
              iid: iids.on,
              value: false,
              r: true,
            },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.SUCCESS,
        })
      })

      it('answers a transient write response to its write and to a read on the writing connection, and the default value to another connection', async () => {
        onCharacteristic.setProps({
          format: Formats.TLV8,
          perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
          transient: true,
        })
        onCharacteristic.onSet(() => 'AQEB')

        // The write and the reads run on emitter connections, because the hold reads the writer's connection and the shared one carries none of its methods.
        connection = buildEmitterConnection()
        const other = buildEmitterConnection()

        await testRequestResponse({
          characteristics: [
            {
              aid,
              iid: iids.on,
              value: 'AQEC',
              r: true,
            },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.SUCCESS,
          value: 'AQEB',
        })

        const readRequest = {
          ids: [
            { aid, iid: iids.on },
          ],
          includeMeta: false,
          includeEvent: false,
          includeType: false,
          includePerms: false,
        }

        // @ts-expect-error: private access
        accessory.handleGetCharacteristics(connection, readRequest, callback)

        await callbackPromise

        const writerResponse: CharacteristicsReadResponse = {
          characteristics: [
            { aid, iid: iids.on, value: 'AQEB' },
          ],
        }

        expect(callback).toHaveBeenCalledTimes(1)
        expect(callback).toHaveBeenCalledWith(undefined, writerResponse)

        callback.mockReset()

        // @ts-expect-error: private access
        accessory.handleGetCharacteristics(other, readRequest, callback)

        await callbackPromise

        const otherResponse: CharacteristicsReadResponse = {
          characteristics: [
            { aid, iid: iids.on, value: '' },
          ],
        }

        expect(callback).toHaveBeenCalledTimes(1)
        expect(callback).toHaveBeenCalledWith(undefined, otherResponse)
      })

      /* Captures each debug line the accessory prints during a row of the describe that calls it, rendered as it would reach the log, which lets a row read the
       * value each line carries. The hooks it registers put the debug module back after each row.
       */
      function captureAccessoryDebugLines(): (needle: string) => string[] {
        let originalEnable: string
        let originalLog: (...args: unknown[]) => unknown
        let captured: string[]

        beforeEach(() => {
          captured = []
          originalEnable = createDebug.disable()
          originalLog = createDebug.log
          createDebug.log = (...args: unknown[]) => {
            captured.push(format(...args))
          }
          createDebug.enable('HAP-NodeJS:Accessory')
        })

        afterEach(() => {
          createDebug.log = originalLog
          createDebug.disable()
          if (originalEnable) {
            createDebug.enable(originalEnable)
          }
        })

        return needle => captured.filter(line => line.includes(needle))
      }

      describe('write debug lines', () => {
        const SECRET = 'U0VDUkVU'

        // Each debug line the accessory prints during a row, which lets a row read the value each line carries.
        const linesWith = captureAccessoryDebugLines()

        // One successful write and one the handler refuses: the processing, setting and error lines each print the written value once or twice.
        const writeSuccessThenRefusal = async (): Promise<void> => {
          onCharacteristic.onSet(() => {})

          await testRequestResponse({
            characteristics: [
              { aid, iid: iids.on, value: SECRET },
            ],
          }, {
            aid,
            iid: iids.on,
            status: HAPStatus.SUCCESS,
          })

          onCharacteristic.onSet(() => {
            throw new HapStatusError(HAPStatus.RESOURCE_BUSY)
          })

          await testRequestResponse({
            characteristics: [
              { aid, iid: iids.on, value: SECRET },
            ],
          }, {
            aid,
            iid: iids.on,
            status: HAPStatus.RESOURCE_BUSY,
          })
        }

        it('print a marker in place of a value written to a sensitive characteristic', async () => {
          onCharacteristic.setProps({
            format: Formats.TLV8,
            perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
            transient: true,
            sensitive: true,
          })

          await writeSuccessThenRefusal()

          expect(linesWith('Processing characteristic set')).toEqual([
            expect.stringContaining('"value":"<value>"'),
            expect.stringContaining('"value":"<value>"'),
          ])
          expect(linesWith('Setting Characteristic')).toEqual([
            expect.stringContaining('to value <redacted>'),
          ])
          expect(linesWith('Error setting Characteristic')).toEqual([
            expect.stringContaining('to value <redacted>'),
          ])
          expect(linesWith(SECRET)).toEqual([])
        })

        it('print a TLV8 value written to a characteristic without the flag as its size, and the request with each value hidden', async () => {
          onCharacteristic.setProps({
            format: Formats.TLV8,
            perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
            transient: true,
          })

          await writeSuccessThenRefusal()

          expect(linesWith('Processing characteristic set')).toEqual([
            expect.stringContaining('"value":"<value>"'),
            expect.stringContaining('"value":"<value>"'),
          ])
          expect(linesWith('Setting Characteristic')).toEqual([
            expect.stringContaining('to value <TLV8 value of 6 bytes>'),
          ])
          expect(linesWith('Error setting Characteristic')).toEqual([
            expect.stringContaining('to value <TLV8 value of 6 bytes>'),
          ])
          expect(linesWith('<redacted>')).toEqual([])
          expect(linesWith(SECRET)).toEqual([])
        })
      })

      describe('read debug lines', () => {
        const SECRET = 'U0VDUkVU'

        // Each debug line the accessory prints during a row, which lets a row read the value each line carries.
        const linesWith = captureAccessoryDebugLines()

        // One read the read handler answers with the secret.
        const readSecret = async (): Promise<void> => {
          onCharacteristic.onGet(() => SECRET)

          // @ts-expect-error: private access
          accessory.handleGetCharacteristics(connection, {
            ids: [
              { aid, iid: iids.on },
            ],
            includeMeta: false,
            includeEvent: false,
            includeType: false,
            includePerms: false,
          }, callback)

          await callbackPromise
        }

        it('print a marker in place of a value read from a sensitive characteristic', async () => {
          onCharacteristic.setProps({
            format: Formats.TLV8,
            perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
            transient: true,
            sensitive: true,
          })

          await readSecret()

          expect(linesWith('Got Characteristic')).toEqual([
            expect.stringContaining('value: "<redacted>"'),
          ])
          expect(linesWith(SECRET)).toEqual([])
        })

        it('print a TLV8 value read from a characteristic without the flag as its size', async () => {
          onCharacteristic.setProps({
            format: Formats.TLV8,
            perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
            transient: true,
          })

          await readSecret()

          expect(linesWith('Got Characteristic')).toEqual([
            expect.stringContaining('value: "<TLV8 value of 6 bytes>"'),
          ])
          expect(linesWith('<redacted>')).toEqual([])
          expect(linesWith(SECRET)).toEqual([])
        })
      })

      it('write non-existent characteristic', async () => {
        await testRequestResponse({
          characteristics: [
            { aid: 2, iid: iids.on, value: true },
          ],
        }, {
          aid: 2,
          iid: iids.on,
          status: HAPStatus.INVALID_VALUE_IN_REQUEST,
        })

        await testRequestResponse({
          characteristics: [
            { aid, iid: 15, value: true },
          ],
        }, {
          aid,
          iid: 15,
          status: HAPStatus.INVALID_VALUE_IN_REQUEST,
        })
      })

      it('writing read-only characteristic', async () => {
        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.model, value: 'New Model' },
          ],
        }, {
          aid,
          iid: iids.model,
          status: HAPStatus.READ_ONLY_CHARACTERISTIC,
        })
      })

      it('writing adminOnly', async () => {
        onCharacteristic.setProps({
          adminOnlyAccess: [Access.WRITE],
        })

        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.on, value: true },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.SUCCESS,
        })

        connection.username = clientUsername1 // changing to non-adming username
        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.on, value: true },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.INSUFFICIENT_PRIVILEGES,
        })

        connection.username = undefined
        accessory._accessoryInfo = undefined

        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.on, value: true },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.INSUFFICIENT_PRIVILEGES,
        })
      })

      it('enabling and disabling event notifications', async () => {
        const hasEventNotificationsMock: Mock<(aid: number, iid: number) => boolean> = vi.fn()
        connection.hasEventNotifications = hasEventNotificationsMock
        connection.enableEventNotifications = vi.fn()
        connection.disableEventNotifications = vi.fn()

        hasEventNotificationsMock.mockImplementationOnce(() => false)
        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.on, ev: false },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.SUCCESS,
        })
        expect(connection.enableEventNotifications).not.toHaveBeenCalled()
        expect(connection.disableEventNotifications).not.toHaveBeenCalled()
        // @ts-expect-error: private access
        expect(onCharacteristic.subscriptions).toEqual(0)

        hasEventNotificationsMock.mockImplementationOnce(() => false)
        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.on, ev: true },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.SUCCESS,
        })
        expect(connection.enableEventNotifications).toHaveBeenCalledWith(aid, iids.on)
        // @ts-expect-error: private access
        expect(onCharacteristic.subscriptions).toEqual(1)

        hasEventNotificationsMock.mockImplementationOnce(() => true)
        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.on, ev: true },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.SUCCESS,
        })
        expect(connection.enableEventNotifications).toHaveBeenCalledTimes(1) // >stays< at 1 invocation
        expect(connection.disableEventNotifications).not.toHaveBeenCalled()
        // @ts-expect-error: private access
        expect(onCharacteristic.subscriptions).toEqual(1)

        hasEventNotificationsMock.mockImplementationOnce(() => true)
        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.on, ev: false },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.SUCCESS,
        })
        expect(connection.disableEventNotifications).toHaveBeenCalledWith(aid, iids.on)
        // @ts-expect-error: private access
        expect(onCharacteristic.subscriptions).toEqual(0)
      })

      it('unsupported event notifications', async () => {
        connection.hasEventNotifications = vi.fn(() => false)

        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.model, ev: true },
          ],
        }, {
          aid,
          iid: iids.model,
          status: HAPStatus.NOTIFICATION_NOT_SUPPORTED,
        })

        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.model, ev: false },
          ],
        }, {
          aid,
          iid: iids.model,
          status: HAPStatus.NOTIFICATION_NOT_SUPPORTED,
        })
      })

      it('clearing event notifications on disconnect', async () => {
        const hasEventNotificationsMock: Mock<(aid: number, iid: number) => boolean> = vi.fn()
        connection.hasEventNotifications = hasEventNotificationsMock
        connection.enableEventNotifications = vi.fn()

        hasEventNotificationsMock.mockImplementationOnce(() => false)
        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.on, ev: true },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.SUCCESS,
        })
        expect(connection.enableEventNotifications).toHaveBeenCalledTimes(1)
        // @ts-expect-error: private access
        expect(onCharacteristic.subscriptions).toEqual(1)

        connection.getRegisteredEvents = vi.fn(() => {
          return new Set([`${aid}.${iids.on}`])
        })
        connection.clearRegisteredEvents = vi.fn()

        // @ts-expect-error: private access
        const originalImplementation = accessory.findCharacteristic.bind(accessory)
        // @ts-expect-error: private access
        accessory.findCharacteristic = vi.fn((aid, iid) => {
          return originalImplementation(aid, iid)
        })

        // @ts-expect-error: private access
        accessory.handleHAPConnectionClosed(connection)

        expect(connection.clearRegisteredEvents).toHaveBeenCalledTimes(1)
        // @ts-expect-error: private access
        expect(accessory.findCharacteristic).toHaveBeenCalledWith(aid, iids.on)
        // @ts-expect-error: private access
        expect(onCharacteristic.subscriptions).toEqual(0)
      })

      it('adminOnly notifications', async () => {
        connection.hasEventNotifications = vi.fn(() => false)
        connection.enableEventNotifications = vi.fn()
        connection.disableEventNotifications = vi.fn()

        onCharacteristic.setProps({
          adminOnlyAccess: [Access.NOTIFY],
        })

        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.on, ev: true },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.SUCCESS,
        })
        expect(connection.enableEventNotifications).toHaveBeenCalledTimes(1)

        connection.username = clientUsername1 // changing to non-admin username
        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.on, ev: true },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.INSUFFICIENT_PRIVILEGES,
        })

        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.on, ev: false },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.INSUFFICIENT_PRIVILEGES,
        })

        connection.username = undefined
        accessory._accessoryInfo = undefined

        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.on, ev: true },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.INSUFFICIENT_PRIVILEGES,
        })
      })

      it('write with additional authorization', async () => {
        const handler: Mock<(...args: (string | undefined)[]) => boolean> = vi.fn()

        // write with no handler
        await testRequestResponse({
          characteristics: [
            {
              aid,
              iid: iids.on,
              value: true,
              authData: 'xyz',
            },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.SUCCESS,
        })

        onCharacteristic.setupAdditionalAuthorization(handler)

        // allowed to write
        handler.mockImplementationOnce(() => true)
        await testRequestResponse({
          characteristics: [
            {
              aid,
              iid: iids.on,
              value: true,
              authData: 'xyz',
            },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.SUCCESS,
        })
        expect(handler).toHaveBeenCalledWith('xyz')

        // rejected write
        handler.mockImplementationOnce(() => false)
        await testRequestResponse({
          characteristics: [
            {
              aid,
              iid: iids.on,
              value: true,
              authData: 'xyz',
            },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.INSUFFICIENT_AUTHORIZATION,
        })
        expect(handler).toHaveBeenCalledWith('xyz')

        // exception
        handler.mockImplementationOnce(() => {
          throw new Error('EXPECTED TEST ERROR')
        })
        await testRequestResponse({
          characteristics: [
            {
              aid,
              iid: iids.on,
              value: true,
              authData: 'xyz',
            },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.INSUFFICIENT_AUTHORIZATION,
        })
        expect(handler).toHaveBeenCalledWith('xyz')
      })

      it.each([false, true])(
        'timed write with timed write being required: %s', async (timedWriteRequired) => {
          if (timedWriteRequired) {
            onCharacteristic.props.perms.push(Perms.TIMED_WRITE)

            await testRequestResponse({
              characteristics: [
                { aid, iid: iids.on, value: true },
              ],
            }, {
              aid,
              iid: iids.on,
              status: HAPStatus.INVALID_VALUE_IN_REQUEST,
            })
          }

          await testRequestResponse({
            characteristics: [
              { aid, iid: iids.on, value: true },
            ],
            pid: 1337, // pid already expired
          }, {
            aid,
            iid: iids.on,
            status: HAPStatus.INVALID_VALUE_IN_REQUEST,
          })

          connection.timedWritePid = 1337
          connection.timedWriteTimeout = setTimeout(() => {
            expect.fail('timed-write timeout was never cleared')
          }, 1000)

          await testRequestResponse({
            characteristics: [
              { aid, iid: iids.on, value: true },
            ],
            pid: 1336, // invalid pid
          }, {
            aid,
            iid: iids.on,
            status: HAPStatus.INVALID_VALUE_IN_REQUEST,
          })

          await testRequestResponse({
            characteristics: [
              { aid, iid: iids.on, value: true },
            ],
            pid: 1337, // correct pid
          }, {
            aid,
            iid: iids.on,
            status: HAPStatus.SUCCESS,
          })

          await testRequestResponse({
            characteristics: [
              { aid, iid: iids.on, value: true },
            ],
            pid: 1337, // can't reuse pid
          }, {
            aid,
            iid: iids.on,
            status: HAPStatus.INVALID_VALUE_IN_REQUEST,
          })
        })

      it('empty write', async () => {
        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.on },
          ],
        }, {
          aid,
          iid: iids.on,
          status: HAPStatus.INVALID_VALUE_IN_REQUEST,
        })
      })

      it('identify Write', async () => {
        // PAIRED IDENTIFY
        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.identify, value: true },
          ],
        }, {
          aid,
          iid: iids.identify,
          status: HAPStatus.SUCCESS,
        })

        const eventPromise: Promise<[boolean, IdentifyCallback]> = awaitEventOnce(accessory, AccessoryEventTypes.IDENTIFY)
        const response = testRequestResponse({
          characteristics: [
            { aid, iid: iids.identify, value: true },
          ],
        }, {
          aid,
          iid: iids.identify,
          status: HAPStatus.SUCCESS,
        })

        const eventResult = await eventPromise
        expect(eventResult[0]).toEqual(true)
        eventResult[1]()

        await response
      })

      it('an empty write is answered straight away', async () => {
        // @ts-expect-error: private access
        accessory.handleSetCharacteristics(connection, { characteristics: [] }, callback)

        // there is nothing to wait for, so this must not take the 9s timeout
        await Promise.race([
          callbackPromise,
          PromiseTimeout(500),
        ])
        expect(callback).toHaveBeenCalledWith(undefined, { characteristics: [] })
      })

      it('identify Write with a plugin onSet handler calls it, identifies, and warns about nothing', async () => {
        const warnings: string[] = []
        accessory.on(AccessoryEventTypes.CHARACTERISTIC_WARNING, warning => warnings.push(warning.message))
        const onSet = vi.fn()
        accessory.getService(Service.AccessoryInformation)!.getCharacteristic(Characteristic.Identify).onSet(onSet)
        accessory.on(AccessoryEventTypes.IDENTIFY, (_paired: boolean, identified: IdentifyCallback) => identified())

        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.identify, value: true },
          ],
        }, {
          aid,
          iid: iids.identify,
          status: HAPStatus.SUCCESS,
        })

        expect(onSet).toHaveBeenCalledTimes(1)
        expect(warnings).toEqual([])
      })

      it('identify Write answers with the status the identify listener reports', async () => {
        accessory.on(AccessoryEventTypes.IDENTIFY, (_paired: boolean, identified: IdentifyCallback) => {
          identified(new HapStatusError(HAPStatus.RESOURCE_BUSY))
        })

        await testRequestResponse({
          characteristics: [
            { aid, iid: iids.identify, value: true },
          ],
        }, {
          aid,
          iid: iids.identify,
          status: HAPStatus.RESOURCE_BUSY,
        })
      })

      it('identify is not handled through a public set listener', () => {
        const restored = Accessory.deserialize(Accessory.serialize(accessory))

        for (const target of [accessory, restored]) {
          const identify = target.getService(Service.AccessoryInformation)!.getCharacteristic(Characteristic.Identify)
          expect(identify.listenerCount(CharacteristicEventTypes.SET)).toBe(0)
        }
      })

      it('identify Write of false is answered without identifying', async () => {
        const identify = vi.fn()
        accessory.on(AccessoryEventTypes.IDENTIFY, identify)

        // @ts-expect-error: private access
        accessory.handleSetCharacteristics(connection, {
          characteristics: [
            { aid, iid: iids.identify, value: false },
          ],
        }, callback)

        // without an answer the request would only complete after the 9s timeout
        await Promise.race([
          callbackPromise,
          PromiseTimeout(500),
        ])
        expect(callback).toHaveBeenCalledWith(undefined, {
          characteristics: [
            { aid, iid: iids.identify, status: HAPStatus.SUCCESS },
          ],
        })
        expect(identify).not.toHaveBeenCalled()
      })
    })

    describe('handleResource', () => {
      let cameraController: CameraController

      beforeEach(() => {
        cameraController = new CameraController(createCameraControllerOptions())
        accessory.configureController(cameraController)
      })

      const testRequestResponse = async (partial: Partial<ResourceRequest> = {}, requestConnection = buildEmitterConnection()) => {
        // @ts-expect-error: private access
        accessory.handleResource({
          'resource-type': ResourceRequestType.IMAGE,
          'image-width': 200,
          'image-height': 200,
          ...partial,
        }, callback, requestConnection)

        await callbackPromise
      }

      it('unknown resource type', () => {
        // @ts-expect-error: private access
        accessory.handleResource({ 'resource-type': 'unknown' }, callback, buildEmitterConnection())

        expect(callback).toHaveBeenCalledWith({
          httpCode: HAPHTTPCode.NOT_FOUND,
          status: HAPStatus.RESOURCE_DOES_NOT_EXIST,
        })
      })

      it('missing camera controller', () => {
        accessory.removeController(cameraController)

        // @ts-expect-error: private access
        accessory.handleResource({
          'resource-type': ResourceRequestType.IMAGE,
          'image-width': 200,
          'image-height': 200,
        }, callback, buildEmitterConnection())

        expect(callback).toHaveBeenCalledWith({
          httpCode: HAPHTTPCode.NOT_FOUND,
          status: HAPStatus.RESOURCE_DOES_NOT_EXIST,
        })
      })

      it('retrieve image resource', async () => {
        await testRequestResponse()
        expect(callback).toHaveBeenCalledWith(undefined, MOCK_IMAGE)

        await testRequestResponse({ aid: 1 })
        expect(callback).toHaveBeenCalledWith(undefined, MOCK_IMAGE)
      })

      it('retrieve image resource on bridge', async () => {
        accessory.addBridgedAccessory(new Accessory('Bridged accessory', uuid.generate('bridged')))
        accessory._assignIDs(accessory._identifierCache!)

        await testRequestResponse()
        expect(callback).toHaveBeenCalledWith(undefined, MOCK_IMAGE)

        await testRequestResponse({ aid: 1 })
        expect(callback).toHaveBeenCalledWith(undefined, MOCK_IMAGE)
      })

      it('retrieve image resource on bridged accessory', async () => {
        accessory.removeController(cameraController)

        const bridged = new Accessory('Bridged accessory', uuid.generate('bridged'))
        bridged.configureController(cameraController)

        accessory.addBridgedAccessory(bridged)
        accessory._assignIDs(accessory._identifierCache!)
        expect(bridged.aid).toBeDefined()

        await testRequestResponse()
        expect(callback).toHaveBeenCalledWith({
          httpCode: HAPHTTPCode.NOT_FOUND,
          status: HAPStatus.RESOURCE_DOES_NOT_EXIST,
        })

        await testRequestResponse({ aid: 1 })
        expect(callback).toHaveBeenCalledWith({
          httpCode: HAPHTTPCode.NOT_FOUND,
          status: HAPStatus.RESOURCE_DOES_NOT_EXIST,
        })

        await testRequestResponse({ aid: bridged.aid! })
        expect(callback).toHaveBeenCalledWith(undefined, MOCK_IMAGE)
      })

      it('properly forward erroneous conditions', async () => {
        cameraController.recordingManagement!.operatingModeService
          .getCharacteristic(Characteristic.HomeKitCameraActive)
          .value = false

        await testRequestResponse()
        expect(callback).toHaveBeenCalledWith({ httpCode: HAPHTTPCode.MULTI_STATUS, status: HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE })
      })

      it('takes back the close listener and the max-listener slot a snapshot adds to a connection that stays open once it settles, answered and refused',
        async () => {
          const open = buildEmitterConnection()
          const held = (): number[] => [
            open.listenerCount(HAPConnectionEvent.CLOSED),
            open.getMaxListeners(),
          ]
          const before = held()
          const pending = testRequestResponse({}, open)

          expect(held()).toEqual([before[0] + 1, before[1] + 1])

          await pending

          expect(callback).toHaveBeenCalledWith(undefined, MOCK_IMAGE)
          expect(held()).toEqual(before)

          callback.mockReset()
          cameraController.recordingManagement!.operatingModeService.updateCharacteristic(Characteristic.HomeKitCameraActive, false)

          const refused = testRequestResponse({}, open)

          expect(held()).toEqual([before[0] + 1, before[1] + 1])

          await refused

          expect(callback).toHaveBeenCalledWith({ httpCode: HAPHTTPCode.MULTI_STATUS, status: HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE })
          expect(held()).toEqual(before)
        })
    })

    describe('characteristic read/write characteristicWarning', () => {
      // @ts-expect-error: private access
      const originalWarning = Accessory.TIMEOUT_WARNING
      // @ts-expect-error: private access
      const originalTimeoutAfterWarning = Accessory.TIMEOUT_AFTER_WARNING

      let characteristicWarningHandler: Mock<(characteristic: Characteristic, type: CharacteristicWarningType, message: string) => void>

      const adjustTimeouts = (warning: number, timeout: number) => {
        // @ts-expect-error: private access
        Accessory.TIMEOUT_WARNING = warning
        // @ts-expect-error: private access
        Accessory.TIMEOUT_AFTER_WARNING = timeout
      }

      beforeEach(() => {
        characteristicWarningHandler = vi.fn()
        // @ts-expect-error: private access
        accessory.sendCharacteristicWarning = characteristicWarningHandler
      })

      afterEach(() => {
        adjustTimeouts(originalWarning, originalTimeoutAfterWarning)
      })

      it('slow read notification', async () => {
        adjustTimeouts(60, 10000)

        const getEvent: Promise<[CharacteristicGetCallback]> = awaitEventOnce(onCharacteristic, CharacteristicEventTypes.GET)

        // @ts-expect-error: private access
        accessory.handleGetCharacteristics(connection, {
          ids: [
            { aid, iid: iids.on },
          ],
          includeMeta: false,
          includeEvent: false,
          includeType: false,
          includePerms: false,
        }, callback)

        await PromiseTimeout(2)
        expect(callback).not.toHaveBeenCalled()

        await PromiseTimeout(70)
        expect(characteristicWarningHandler)
          .toHaveBeenCalledWith(onCharacteristic, CharacteristicWarningType.SLOW_READ, expect.anything())

        const eventResult = await getEvent
        eventResult[0](undefined, true)

        await callbackPromise
        expect(callback).toHaveBeenCalledWith(undefined, {
          characteristics: [
            {
              aid,
              iid: iids.on,
              value: 1,
            },
          ],
        })
      })

      it('timeout read notification', async () => {
        adjustTimeouts(10, 50)

        const getEvent: Promise<[CharacteristicGetCallback]> = awaitEventOnce(onCharacteristic, CharacteristicEventTypes.GET)

        // @ts-expect-error: private access
        accessory.handleGetCharacteristics(connection, {
          ids: [
            { aid, iid: iids.on },
          ],
          includeMeta: false,
          includeEvent: false,
          includeType: false,
          includePerms: false,
        }, callback)

        await PromiseTimeout(2)
        expect(callback).not.toHaveBeenCalled()

        await PromiseTimeout(70)
        expect(characteristicWarningHandler)
          .toHaveBeenCalledWith(onCharacteristic, CharacteristicWarningType.SLOW_READ, expect.anything())
        expect(characteristicWarningHandler)
          .toHaveBeenCalledWith(onCharacteristic, CharacteristicWarningType.TIMEOUT_READ, expect.anything())

        const eventResult = await getEvent
        eventResult[0](undefined, true)

        await callbackPromise
        expect(callback).toHaveBeenCalledWith(undefined, {
          characteristics: [
            {
              aid,
              iid: iids.on,
              status: HAPStatus.OPERATION_TIMED_OUT,
            },
          ],
        })
      })

      it('slow write notification', async () => {
        adjustTimeouts(60, 10000)

        const setEvent: Promise<[CharacteristicValue, CharacteristicSetCallback]> = awaitEventOnce(onCharacteristic, CharacteristicEventTypes.SET)

        // @ts-expect-error: private access
        accessory.handleSetCharacteristics(connection, {
          characteristics: [
            { aid, iid: iids.on, value: true },
          ],
        }, callback)

        await PromiseTimeout(2)
        expect(callback).not.toHaveBeenCalled()

        await PromiseTimeout(70)
        expect(characteristicWarningHandler)
          .toHaveBeenCalledWith(onCharacteristic, CharacteristicWarningType.SLOW_WRITE, expect.anything())

        const eventResult = await setEvent
        expect(eventResult[0]).toBe(true)
        eventResult[1]()

        await callbackPromise
        expect(callback).toHaveBeenCalledWith(undefined, {
          characteristics: [
            {
              aid,
              iid: iids.on,
              status: HAPStatus.SUCCESS,
            },
          ],
        })
      })

      it('timeout write notification', async () => {
        adjustTimeouts(10, 50)

        const setEvent: Promise<[CharacteristicValue, CharacteristicSetCallback]> = awaitEventOnce(onCharacteristic, CharacteristicEventTypes.SET)

        // @ts-expect-error: private access
        accessory.handleSetCharacteristics(connection, {
          characteristics: [
            { aid, iid: iids.on, value: true },
          ],
        }, callback)

        await PromiseTimeout(2)
        expect(callback).not.toHaveBeenCalled()

        await PromiseTimeout(70)
        expect(characteristicWarningHandler)
          .toHaveBeenCalledWith(onCharacteristic, CharacteristicWarningType.SLOW_WRITE, expect.anything())
        expect(characteristicWarningHandler)
          .toHaveBeenCalledWith(onCharacteristic, CharacteristicWarningType.TIMEOUT_WRITE, expect.anything())

        const eventResult = await setEvent
        expect(eventResult[0]).toBe(true)
        eventResult[1]()

        await callbackPromise
        expect(callback).toHaveBeenCalledWith(undefined, {
          characteristics: [
            {
              aid,
              iid: iids.on,
              status: HAPStatus.OPERATION_TIMED_OUT,
            },
          ],
        })
      })
    })
  })

  /* Publishes the accessory with a camera over a record that pairs each client given with its permission, the record the accessory loads in place of a
   * stored one, and connects each client and pair-verifies it, as a hub's connection to a paired camera stands. A bridge given holds the accessory bridged
   * and publishes in its place, over the same record.
   */
  async function pairedCameraClients(
    camera: CameraController,
    pairings: readonly { permission: PermissionTypes, username: string }[],
    bridge?: Bridge,
  ): Promise<HAPHTTPClient[]> {
    const clients = pairings.map(({ permission, username }) => {
      const keyPair = tweetnacl.sign.keyPair()

      return {
        info: {
          privateKey: Buffer.from(keyPair.secretKey),
          publicKey: Buffer.from(keyPair.publicKey),
          username,
        },
        permission,
      }
    })
    const paired = AccessoryInfo.create(serverUsername)

    // @ts-expect-error: private access
    paired.setupID = Accessory._generateSetupID()
    paired.displayName = 'Camera'
    paired.category = Categories.IP_CAMERA
    paired.pincode = '031-45-154'
    paired.save = saveMock
    for (const { info, permission } of clients) {
      paired.addPairedClient(info.username, info.publicKey, permission)
    }
    vi.spyOn(AccessoryInfo, 'load').mockReturnValue(paired)
    accessory.configureController(camera)
    bridge?.addBridgedAccessory(accessory)

    const published = bridge ?? accessory
    const listening: Promise<[port: number, hostname: string]> = awaitEventOnce(published, AccessoryEventTypes.LISTENING)

    await published.publish({
      advertiser: MDNSAdvertiser.BONJOUR,
      category: bridge ? Categories.BRIDGE : Categories.IP_CAMERA,
      pincode: paired.pincode,
      port: 0,
      username: serverUsername,
    })

    const [port] = await listening

    return Promise.all(clients.map(async ({ info }) => {
      const client = new HAPHTTPClient('127.0.0.1', port)

      await client.connect()
      client.enableEncryption(await new PairVerifyClient(client).sendPairVerify({
        publicKey: Buffer.from(paired.signPk),
        username: serverUsername,
      }, info))

      return client
    }))
  }

  // Publishes the accessory with a camera over a record that pairs one client as an admin, and connects that client and pair-verifies it.
  async function pairedCameraClient(camera: CameraController, clientUsername: string): Promise<HAPHTTPClient> {
    const [client] = await pairedCameraClients(camera, [
      { permission: PermissionTypes.ADMIN, username: clientUsername },
    ])

    return client
  }

  describe('the attribute database over paired connections', () => {
    const adminUsername = 'CA:FE:00:00:00:07'
    const userUsername = 'CA:FE:00:00:00:08'

    it.each(['alone', 'bridged'] as const)('answers the publishing point, the client certificate and Target Control List in /accessories to an admin pairing '
      + 'alone, a user pairing\'s fetch answered empty without their read handlers inside five seconds of another fetch and past them, and refuses a user '
      + 'pairing\'s read of them, the camera %s', async (topology) => {
      // A bridged camera is served by its bridge, whose pairing record decides who reads and whose clock times the stored values.
      const bridge = (topology === 'bridged')
        ? new Bridge('Test Bridge', uuid.generate('HAP-NODEJS-TEST-PAIRED-BRIDGE'))
        : undefined
      const published = bridge ?? accessory

      if (bridge) {
        onTestFinished(async () => {
          await bridge.unpublish()
          await bridge.destroy()
        })
      }

      const day = 24 * 60 * 60 * 1000
      const authority = new CertificateAuthority()
      const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })

      // The record a hub's provisioning left the camera, which its read handlers answer the publishing point and the certificate from.
      await RecordingProvisioning.save(serverUsername, accessory.UUID, {
        cameraKey: {
          key: Buffer.alloc(32, 0x5A),
          keyNumber: 7n,
        },
        clipMark: 9n,
        credential: {
          ca: authority.certificate,
          certificate: authority.issue(publicKey, new Date(Date.now() - day), new Date(Date.now() + 60 * day)),
          privateKey,
        },
        publishingPoint: {
          serverCACertificates: [
            {
              certificate: Buffer.from('3082a1', 'hex'),
            },
          ],
          url: 'https://ingest.example/v1/token/',
        },
        sequenceMark: 5n,
      })

      // Target Control List is read by an admin alone and holds its value, which is why the stored values a fetch inside five seconds is served carry it.
      const targetList = accessory.addService(Service.TargetControlManagement).getCharacteristic(Characteristic.TargetControlList)

      targetList.updateValue('AQEB')

      const [admin, user] = await pairedCameraClients(new CameraController(bufferCamera().options), [
        { permission: PermissionTypes.ADMIN, username: adminUsername },
        { permission: PermissionTypes.USER, username: userUsername },
      ], bridge)
      const point = accessory.getService(Service.CameraBufferManagement)!.getCharacteristic(Characteristic.CameraRecordingPublishingPoint)
      const certificate = accessory.getService(Service.CameraClientCertificateManagement)!.getCharacteristic(Characteristic.CameraClientCertificate)
      const handlerReads = [
        vi.spyOn(point, 'handleGetRequest'),
        vi.spyOn(certificate, 'handleGetRequest'),
        vi.spyOn(targetList, 'handleGetRequest'),
      ]
      const ids = [point, certificate, targetList].map(({ iid }) => ({ aid: accessory.aid!, iid: iid! }))
      const fetched = async (client: HAPHTTPClient): Promise<unknown[]> => {
        const { accessories } = await client.sendAccessoriesRequest()
        const characteristics = accessories.find(({ aid }) => aid === accessory.aid)!.services.flatMap(({ characteristics }) => characteristics)

        return ids.map(({ iid }) => characteristics.find(characteristic => characteristic.iid === iid)!.value)
      }

      // The admin's fetch contacts the read handlers, and the user's fetch inside five seconds of it is served the stored values.
      const adminFirst = await fetched(admin)
      const userInside = await fetched(user)

      // Five seconds on, as the accessory reads them, the user's fetch would contact the read handlers, and the admin's fetch inside five seconds of it is
      // served the stored values, a transient characteristic's being its default and Target Control List's its value.
      // @ts-expect-error: private access
      published.lastAccessoriesRequest -= 5001

      const userPast = await fetched(user)
      const adminInside = await fetched(admin)

      expect(adminFirst.every(value => (typeof value === 'string') && (value.length > 0))).toBe(true)
      expect(adminFirst[2]).toBe('AQEB')
      for (const values of [userInside, userPast]) {
        expect(values).toEqual(['', '', ''])
      }
      expect(adminInside).toEqual(['', '', 'AQEB'])
      expect(handlerReads.map(read => read.mock.calls.length)).toEqual([1, 1, 1])

      const userRead = await user.sendCharacteristicRead(ids)
      const adminRead = await admin.sendCharacteristicRead(ids)

      expect(userRead.body.characteristics.map(({ status }) => status)).toEqual(ids.map(() => HAPStatus.INSUFFICIENT_PRIVILEGES))
      // A read answers its characteristics in the order their reads settle, which is why each is looked for whatever its place.
      expect(adminRead.body.characteristics).toHaveLength(ids.length)
      expect(adminRead.body.characteristics).toEqual(expect.arrayContaining(ids.map(({ aid, iid }, index) => ({ aid, iid, value: adminFirst[index] }))))

      admin.destroy()
      user.destroy()
    })
  })

  describe('a snapshot over a paired connection', () => {
    const clientUsername = 'CA:FE:00:00:00:05'

    it('aborts the signal of a pending snapshot of a camera with the block as the connection its resource request arrived on is destroyed', async () => {
      const snapshot = snapshotFunction()

      snapshot.mockImplementation(async () => await deferred<Buffer>().promise)

      const client = await pairedCameraClient(new CameraController(capabilitiesCameraOptions({
        snapshot,
        streaming: idleStreaming(),
        videoSensors: [FIRST_VIDEO_SENSOR],
      })), clientUsername)

      // The request is never answered, since its asker is gone. The row waits on the function's signal and not on the request.
      void client.sendResourceRequest({
        'image-height': 360,
        'image-width': 640,
        'resource-type': ResourceRequestType.IMAGE,
      }).catch(() => undefined)

      await until(() => snapshot.mock.calls.length === 1)

      const [[, signal]] = snapshot.mock.calls

      expect(signal.aborted).toBe(false)

      client.destroy()
      await until(() => signal.aborted)

      expect(signal.aborted).toBe(true)
    })
  })

  describe('a data stream session over a paired connection', () => {
    const clientUsername = 'CA:FE:00:00:00:06'

    // The data stream server's own handles, which the server keeps to itself.
    interface DataStreamServerHandles {
      readonly connections: readonly unknown[]
      readonly preparedSessions: readonly unknown[]
      readonly tcpServer?: Server
    }

    it('closes the data stream server a prepared session started once an unpublish closes the session\'s HAP connection', async () => {
      // The servers, sockets and referenced timers the process holds before the row pairs: once the row's handles are gone, nothing it opened holds the
      // process. The worker holds handles of its own and of earlier rows, which is why each count is read against its reading here.
      const kinds = ['TCPServerWrap', 'TCPSocketWrap', 'Timeout']
      const handles = (): number[] => kinds.map(kind => process.getActiveResourcesInfo().filter(resource => resource === kind).length)
      const before = handles()
      const camera = new CameraController(createCameraControllerOptions())
      const client = await pairedCameraClient(camera, clientUsername)
      const management = camera.recordingManagement!.dataStreamManagement
      const server = (management as unknown as { dataStreamServer: DataStreamServerHandles }).dataStreamServer
      const setup = management.getService().getCharacteristic(Characteristic.SetupDataStreamTransport)

      // The hub's Setup Data Stream Transport write prepares a session, which starts the server's TCP server and is answered once it listens.
      const salt = crypto.randomBytes(32)
      const written = await client.sendCharacteristicWrite({
        characteristics: [
          {
            aid: accessory.aid!,
            iid: setup.iid!,
            r: true,
            value: setupWrite({ salt }),
          },
        ],
      })
      const tcpServer = server.tcpServer!

      expect(written.body!.characteristics[0].status).toBe(HAPStatus.SUCCESS)
      expect(server.preparedSessions).toHaveLength(1)
      expect(tcpServer.listening).toBe(true)

      await accessory.unpublish()
      await client.waitForClose()
      await until(() => !tcpServer.listening)

      expect(server.preparedSessions).toEqual([])
      expect(server.connections).toEqual([])
      expect(server.tcpServer).toBeUndefined()
      await until(() => handles().every((count, index) => count <= before[index]))
    })
  })

  describe('characteristicWarning', () => {
    let consoleWarnSpy: MockInstance

    beforeEach(() => {
      // Mock console.warn before each test that needs it
      consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    })

    afterEach(() => {
      // Restore console.warn after each test
      consoleWarnSpy.mockRestore()
    })

    it('emit characteristic warning', () => {
      accessory.on(AccessoryEventTypes.CHARACTERISTIC_WARNING, callback)

      const service = accessory.addService(Service.Lightbulb, 'Light')
      const on = service.getCharacteristic(Characteristic.On)

      on.updateValue({})
      expect(callback).toHaveBeenCalledTimes(1)
    })

    it('forward characteristic on bridged accessory', () => {
      const bridge = new Bridge('Test bridge', uuid.generate('bridge test'))

      bridge.addBridgedAccessory(accessory)

      bridge.on(AccessoryEventTypes.CHARACTERISTIC_WARNING, callback)
      accessory.on(AccessoryEventTypes.CHARACTERISTIC_WARNING, callback)

      const service = accessory.addService(Service.Lightbulb, 'Light')
      const on = service.getCharacteristic(Characteristic.On)

      on.updateValue({})
      expect(callback).toHaveBeenCalledTimes(2)
    })

    it('should run without characteristic warning handler', () => {
      const service = accessory.addService(Service.Lightbulb, 'Light')
      const on = service.getCharacteristic(Characteristic.On)

      expect(() => on.updateValue({})).not.toThrow()
    })
  })

  describe('a hub\'s write the library cannot read', () => {
    const HOUR = 60 * 60 * 1000
    // A password setting cut short: its required flag's type and declared length, and no value after them.
    const CUT_SHORT = Buffer.from([0x02, 0x01]).toString('base64')
    let warn: MockInstance

    beforeEach(() => {
      warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    })

    afterEach(() => {
      warn.mockRestore()
      vi.useRealTimers()
    })

    // A television of the name given, its access control's password setting on.
    function television(name: string): { accessory: Accessory, password: Characteristic } {
      const television = new Accessory(name, uuid.generate(`unreadable write ${name}`))
      const management = new AccessControlManagement(true)

      television.addService(management.getService())

      return {
        accessory: television,
        password: management.getService().getCharacteristic(Characteristic.PasswordSetting),
      }
    }

    it('prints nothing for a write the plugin\'s own handler refuses as an invalid value, answering that status', async () => {
      const on = accessory.addService(Service.Switch, 'Switch').getCharacteristic(Characteristic.On)

      on.onSet(() => {
        throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST)
      })

      expect(await hubWrite(accessory, on, true)).toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
      expect(warn).not.toHaveBeenCalled()
    })

    it('warns of a characteristic\'s unreadable writes at the first, and after it only once an hour has passed, counting every such write since', async () => {
      vi.useFakeTimers({
        toFake: ['Date'],
      })

      const { accessory: watched, password } = television('Television')
      const start = Date.now()
      const sentence = unreadableWriteSentence('Television', password.displayName)

      // At the first refusal, a millisecond on, a millisecond before the hour, at the hour, and with the clock set back to an hour before the first.
      for (const at of [0, 1, HOUR - 1, HOUR, -HOUR]) {
        vi.setSystemTime(start + at)

        expect(await hubWrite(watched, password, CUT_SHORT)).toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
      }

      expect(warn.mock.calls).toEqual([
        [sentence],
        [`${sentence} HAP-NodeJS has refused 3 such writes since the last warning.`],
        [`${sentence} HAP-NodeJS has refused 1 such write since the last warning.`],
      ])
    })

    it('warns at once of each characteristic\'s first unreadable write, counting each characteristic apart', async () => {
      const bridge = new Bridge('Bridge', uuid.generate('unreadable write two televisions'))
      const first = television('Television')
      const second = television('Second Television')

      bridge.addBridgedAccessories([first.accessory, second.accessory])

      for (const { password } of [first, second, first]) {
        expect(await hubWrite(bridge, password, CUT_SHORT)).toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
      }

      expect(warn.mock.calls).toEqual([
        [
          unreadableWriteSentence('Television', first.password.displayName),
        ],
        [
          unreadableWriteSentence('Second Television', second.password.displayName),
        ],
      ])
    })

    it('names the bridged accessory an unreadable write of its password setting names, written through its bridge, and not the bridge', async () => {
      const bridge = new Bridge('Bridge', uuid.generate('unreadable write bridge'))
      const { accessory: bridged, password } = television('Television')

      bridge.addBridgedAccessory(bridged)

      expect(await hubWrite(bridge, password, CUT_SHORT)).toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
      expect(warn.mock.calls).toEqual([
        [
          unreadableWriteSentence('Television', password.displayName),
        ],
      ])
    })
  })

  describe('serialize', () => {
    it('serialize accessory', () => {
      accessory.category = Categories.LIGHTBULB

      const lightService = new Service.Lightbulb('TestLight', 'subtype')
      const switchService = new Service.Switch('TestSwitch', 'subtype')
      lightService.addLinkedService(switchService)

      accessory.addService(lightService)
      accessory.addService(switchService)

      const json = Accessory.serialize(accessory)
      expect(json.displayName).toEqual(accessory.displayName)
      expect(json.UUID).toEqual(accessory.UUID)
      expect(json.category).toEqual(Categories.LIGHTBULB)

      expect(json.services).toBeDefined()
      expect(json.services.length).toEqual(3) // 2 above + accessory information service
      expect(json.linkedServices).toBeDefined()
      expect(Object.keys(json.linkedServices!)).toEqual([`${lightService.UUID}subtype`])
      expect(Object.values(json.linkedServices!)).toEqual([
        [`${switchService.UUID}subtype`],
      ])
    })
  })

  describe('deserialize', () => {
    let consoleWarnSpy: MockInstance

    beforeEach(() => {
      // Mock console.warn before each test that needs it
      consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    })

    afterEach(() => {
      // Restore console.warn after each test
      consoleWarnSpy.mockRestore()
    })

    it('deserialize legacy json from homebridge', () => {
      const json = JSON.parse('{"plugin":"homebridge-samplePlatform","platform":"SamplePlatform",'
        + '"displayName":"2020-01-17T18:45:41.049Z","UUID":"dc3951d8-662e-46f7-b6fe-d1b5b5e1a995","category":1,'
        + '"context":{},"linkedServices":{"0000003E-0000-1000-8000-0026BB765291":[],"00000043-0000-1000-8000-0026BB765291":[]},'
        + '"services":[{"UUID":"0000003E-0000-1000-8000-0026BB765291","characteristics":['
        + '{"displayName":"Identify","UUID":"00000014-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"bool","unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pw"]},'
        + '"value":false,"eventOnlyCharacteristic":false},{"displayName":"Manufacturer","UUID":"00000020-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"string","unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pr"]},'
        + '"value":"Default-Manufacturer","eventOnlyCharacteristic":false},{"displayName":"Model",'
        + '"UUID":"00000021-0000-1000-8000-0026BB765291","props":{"format":"string","unit":null,"minValue":null,'
        + '"maxValue":null,"minStep":null,"perms":["pr"]},"value":"Default-Model","eventOnlyCharacteristic":false},'
        + '{"displayName":"Name","UUID":"00000023-0000-1000-8000-0026BB765291","props":{"format":"string","unit":null,'
        + '"minValue":null,"maxValue":null,"minStep":null,"perms":["pr"]},"value":"2020-01-17T18:45:41.049Z",'
        + '"eventOnlyCharacteristic":false},{"displayName":"Serial Number","UUID":"00000030-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"string","unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pr"]},'
        + '"value":"Default-SerialNumber","eventOnlyCharacteristic":false},{"displayName":"Firmware Revision",'
        + '"UUID":"00000052-0000-1000-8000-0026BB765291","props":{"format":"string","unit":null,"minValue":null,'
        + '"maxValue":null,"minStep":null,"perms":["pr"]},"value":"","eventOnlyCharacteristic":false},'
        + '{"displayName":"Product Data","UUID":"00000220-0000-1000-8000-0026BB765291","props":{"format":"data",'
        + '"unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pr"]},"value":null,'
        + '"eventOnlyCharacteristic":false}]},{"displayName":"Test Light","UUID":"00000043-0000-1000-8000-0026BB765291",'
        + '"characteristics":[{"displayName":"Name","UUID":"00000023-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"string","unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pr"]},'
        + '"value":"Test Light","eventOnlyCharacteristic":false},{"displayName":"On",'
        + '"UUID":"00000025-0000-1000-8000-0026BB765291","props":{"format":"bool","unit":null,"minValue":null,'
        + '"maxValue":null,"minStep":null,"perms":["pr","pw","ev"]},"value":false,"eventOnlyCharacteristic":false}]}]}')

      const accessory = Accessory.deserialize(json)

      expect(accessory.displayName).toEqual(json.displayName)
      expect(accessory.UUID).toEqual(json.UUID)
      expect(accessory.category).toEqual(json.category)

      expect(accessory.services).toBeDefined()
      expect(accessory.services.length).toEqual(2)
    })

    it('a restored accessory keeps a single primary service', () => {
      const accessory = new Accessory('Primary', uuid.generate('deserialize-primary'))
      accessory.addService(Service.Switch, 'Alpha', 'a').setPrimaryService()
      accessory.addService(Service.Switch, 'Beta', 'b')

      const restored = Accessory.deserialize(Accessory.serialize(accessory))
      const alpha = restored.getServiceById(Service.Switch, 'a')!
      const beta = restored.getServiceById(Service.Switch, 'b')!
      // @ts-expect-error: private access
      expect(restored.primaryService).toBe(alpha)

      beta.setPrimaryService()
      expect(alpha.isPrimaryService).toBeFalsy()
      expect(beta.isPrimaryService).toBeTruthy()
    })

    it('a restored accessory with two primary services keeps only the first', () => {
      const accessory = new Accessory('Primary', uuid.generate('deserialize-two-primaries'))
      accessory.addService(Service.Switch, 'Alpha', 'a')
      accessory.addService(Service.Switch, 'Beta', 'b')
      const json = Accessory.serialize(accessory)
      for (const service of json.services.filter(service => service.subtype)) {
        service.primaryService = true
      }

      const restored = Accessory.deserialize(json)
      expect(restored.services.filter(service => service.isPrimaryService)).toEqual([
        restored.getServiceById(Service.Switch, 'a'),
      ])
    })

    it('deserialize complete json', () => {
      // json for a light accessory
      const json = JSON.parse('{"displayName":"TestAccessory","UUID":"0beec7b5-ea3f-40fd-bc95-d0dd47f3c5bc",'
        + '"category":5,"services":[{"UUID":"0000003E-0000-1000-8000-0026BB765291","hiddenService":false,'
        + '"primaryService":false,"characteristics":[{"displayName":"Identify","UUID":"00000014-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"bool","unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pw"]},'
        + '"value":false,"accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false},'
        + '{"displayName":"Manufacturer","UUID":"00000020-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"string","unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pr"]},'
        + '"value":"Default-Manufacturer","accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false},'
        + '{"displayName":"Model","UUID":"00000021-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"string","unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pr"]},'
        + '"value":"Default-Model","accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false},'
        + '{"displayName":"Name","UUID":"00000023-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"string","unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pr"]},'
        + '"value":"TestAccessory","accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false},'
        + '{"displayName":"Serial Number","UUID":"00000030-0000-1000-8000-0026BB765291","props":{"format":"string",'
        + '"unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pr"]},"value":"Default-SerialNumber",'
        + '"accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false},{"displayName":"Firmware Revision",'
        + '"UUID":"00000052-0000-1000-8000-0026BB765291","props":{"format":"string","unit":null,"minValue":null,'
        + '"maxValue":null,"minStep":null,"perms":["pr"]},"value":"1.0","accessRestrictedToAdmins":[],'
        + '"eventOnlyCharacteristic":false},{"displayName":"Product Data",'
        + '"UUID":"00000220-0000-1000-8000-0026BB765291","props":{"format":"data","unit":null,"minValue":null,'
        + '"maxValue":null,"minStep":null,"perms":["pr"]},"value":null,"accessRestrictedToAdmins":[],'
        + '"eventOnlyCharacteristic":false}],"optionalCharacteristics":[{"displayName":"Hardware Revision",'
        + '"UUID":"00000053-0000-1000-8000-0026BB765291","props":{"format":"string","unit":null,"minValue":null,'
        + '"maxValue":null,"minStep":null,"perms":["pr"]},"value":"","accessRestrictedToAdmins":[],'
        + '"eventOnlyCharacteristic":false},{"displayName":"Accessory Flags","UUID":"000000A6-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"uint32","unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pr","ev"]},'
        + '"value":0,"accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false}]},'
        + '{"displayName":"TestLight","UUID":"00000043-0000-1000-8000-0026BB765291",'
        + '"subtype":"subtype","hiddenService":false,"primaryService":false,'
        + '"characteristics":[{"displayName":"Name","UUID":"00000023-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"string","unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pr"]},'
        + '"value":"TestLight","accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false},'
        + '{"displayName":"On","UUID":"00000025-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"bool","unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pr","pw","ev"]},'
        + '"value":false,"accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false}],'
        + '"optionalCharacteristics":[{"displayName":"Brightness","UUID":"00000008-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"int","unit":"percentage","minValue":0,"maxValue":100,"minStep":1,'
        + '"perms":["pr","pw","ev"]},"value":0,"accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false},'
        + '{"displayName":"Hue","UUID":"00000013-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"float","unit":"arcdegrees","minValue":0,"maxValue":360,"minStep":1,"perms":["pr","pw","ev"]},'
        + '"value":0,"accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false},'
        + '{"displayName":"Saturation","UUID":"0000002F-0000-1000-8000-0026BB765291","props":{"format":"float",'
        + '"unit":"percentage","minValue":0,"maxValue":100,"minStep":1,"perms":["pr","pw","ev"]},"value":0,'
        + '"accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false},{"displayName":"Name",'
        + '"UUID":"00000023-0000-1000-8000-0026BB765291","props":{"format":"string","unit":null,'
        + '"minValue":null,"maxValue":null,"minStep":null,"perms":["pr"]},"value":"",'
        + '"accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false},'
        + '{"displayName":"Color Temperature","UUID":"000000CE-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"uint32","unit":null,"minValue":140,"maxValue":500,"minStep":1,"perms":["pr","pw","ev"]},'
        + '"value":140,"accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false}]},'
        + '{"displayName":"TestSwitch","UUID":"00000049-0000-1000-8000-0026BB765291","subtype":"subtype",'
        + '"hiddenService":false,"primaryService":false,"characteristics":[{"displayName":"Name",'
        + '"UUID":"00000023-0000-1000-8000-0026BB765291","props":{"format":"string","unit":null,"minValue":null,'
        + '"maxValue":null,"minStep":null,"perms":["pr"]},"value":"TestSwitch","accessRestrictedToAdmins":[],'
        + '"eventOnlyCharacteristic":false},{"displayName":"On","UUID":"00000025-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"bool","unit":null,"minValue":null,"maxValue":null,"minStep":null,'
        + '"perms":["pr","pw","ev"]},"value":false,"accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false}],'
        + '"optionalCharacteristics":[{"displayName":"Name","UUID":"00000023-0000-1000-8000-0026BB765291",'
        + '"props":{"format":"string","unit":null,"minValue":null,"maxValue":null,"minStep":null,"perms":["pr"]},'
        + '"value":"","accessRestrictedToAdmins":[],"eventOnlyCharacteristic":false}]}],'
        + '"linkedServices":{"00000043-0000-1000-8000-0026BB765291subtype":["00000049-0000-1000-8000-0026BB765291subtype"]}}')

      const accessory = Accessory.deserialize(json)

      expect(accessory.displayName).toEqual(json.displayName)
      expect(accessory.UUID).toEqual(json.UUID)
      expect(accessory.category).toEqual(json.category)

      expect(accessory.services).toBeDefined()
      expect(accessory.services.length).toEqual(3)
      expect(accessory.getService(Service.Lightbulb)).toBeDefined()
      expect(accessory.getService(Service.Lightbulb)!.linkedServices.length).toEqual(1)
      expect(accessory.getService(Service.Lightbulb)!.linkedServices[0].UUID).toEqual(Service.Switch.UUID)
    })
  })

  describe('parseBindOption', () => {
    const basePublishInfo: PublishInfo = {
      username: serverUsername,
      pincode: '000-00-000',
      category: Categories.SWITCH,
    }

    const callParseBindOption = (bind: (InterfaceName | IPAddress) | (InterfaceName | IPAddress)[]): {
      advertiserAddress?: string[]
      serviceRestrictedAddress?: string[]
      serviceDisableIpv6?: boolean
      serverAddress?: string
    } => {
      const info: PublishInfo = {
        ...basePublishInfo,
        bind,
      }

      // @ts-expect-error: private access
      return Accessory.parseBindOption(info)
    }

    it('parse unspecified ipv6 address', () => {
      expect(callParseBindOption('::')).toEqual({
        serverAddress: '::',
      })
    })

    it('parse unspecified ipv4 address', () => {
      expect(callParseBindOption('0.0.0.0')).toEqual({
        serverAddress: '0.0.0.0',
        serviceDisableIpv6: true,
      })
    })

    it('parse interface names', () => {
      expect(callParseBindOption(['en0', 'lo0'])).toEqual({
        serverAddress: '::',
        advertiserAddress: ['en0', 'lo0'],
        serviceRestrictedAddress: ['en0', 'lo0'],
      })
    })

    it('parse interface names with explicit ipv6 support', () => {
      expect(callParseBindOption(['en0', 'lo0', '::'])).toEqual({
        serverAddress: '::',
        advertiserAddress: ['en0', 'lo0'],
        serviceRestrictedAddress: ['en0', 'lo0'],
      })
    })

    it('parse interface names ipv4 only', () => {
      expect(callParseBindOption(['en0', 'lo0', '0.0.0.0'])).toEqual({
        serverAddress: '0.0.0.0',
        advertiserAddress: ['en0', 'lo0'],
        serviceRestrictedAddress: ['en0', 'lo0'],
        serviceDisableIpv6: true,
      })
    })

    it('parse ipv4 address', () => {
      expect(callParseBindOption('169.254.104.90')).toEqual({
        serverAddress: '0.0.0.0',
        advertiserAddress: ['169.254.104.90'],
        serviceRestrictedAddress: ['169.254.104.90'],
      })

      expect(callParseBindOption(['169.254.104.90', '192.168.1.4'])).toEqual({
        serverAddress: '0.0.0.0',
        advertiserAddress: ['169.254.104.90', '192.168.1.4'],
        serviceRestrictedAddress: ['169.254.104.90', '192.168.1.4'],
      })
    })

    it('parse ipv6 address', () => {
      expect(callParseBindOption('2001:db8::')).toEqual({
        serverAddress: '::',
        advertiserAddress: ['2001:db8::'],
        serviceRestrictedAddress: ['2001:db8::'],
      })

      expect(callParseBindOption(['2001:db8::', '2001:db8::1'])).toEqual({
        serverAddress: '::',
        advertiserAddress: ['2001:db8::', '2001:db8::1'],
        serviceRestrictedAddress: ['2001:db8::', '2001:db8::1'],
      })
    })
  })
})

class TestController implements Controller {
  controllerId(): ControllerIdentifier {
    return 'test-id'
  }

  constructServices(): ControllerServiceMap {
    const lightService = new Service.Lightbulb('', '')
    const switchService = new Service.Switch('', '')

    return {
      light: lightService,
      switch: switchService,
    }
  }

  initWithServices(serviceMap: ControllerServiceMap): void | ControllerServiceMap {
    // serviceMap will be altered here to test update procedure
    delete serviceMap.switch
    serviceMap.light = new Service.LightSensor('', '')
    serviceMap.outlet = new Service.Outlet('', '')

    return serviceMap
  }

  configureServices(): void {
    // do nothing
  }

  handleControllerRemoved(): void {
    // do nothing
  }
}

/**
 * Drops on restore the light sensor its light links to, and its switch, as a controller of a plugin's own may drop a service it built.
 */
class LinkedDropController implements Controller {
  controllerId(): ControllerIdentifier {
    return 'linked-drop-id'
  }

  constructServices(): ControllerServiceMap {
    const lightService = new Service.Lightbulb('', '')
    const sensorService = new Service.LightSensor('', '')
    lightService.addLinkedService(sensorService)

    return {
      light: lightService,
      sensor: sensorService,
      switch: new Service.Switch('', ''),
    }
  }

  initWithServices(serviceMap: ControllerServiceMap): void | ControllerServiceMap {
    delete serviceMap.sensor
    delete serviceMap.switch

    return serviceMap
  }

  configureServices(): void {
    // do nothing
  }

  handleControllerRemoved(): void {
    // do nothing
  }
}

// A serializable controller with no services, whose factory reset writes its id into the log it is given, and throws once written where it is made to.
class LoggedController implements SerializableController {
  private readonly id: string
  private readonly log: string[]
  private readonly throws: boolean

  constructor(id: string, log: string[], throws = false) {
    this.id = id
    this.log = log
    this.throws = throws
  }

  controllerId(): ControllerIdentifier {
    return this.id
  }

  constructServices(): ControllerServiceMap {
    return {}
  }

  initWithServices(): void | ControllerServiceMap {
    return undefined
  }

  configureServices(): void {
    // nothing to configure
  }

  handleControllerRemoved(): void {
    // nothing to clean up
  }

  handleFactoryReset(): void {
    this.log.push(`reset ${this.id}`)

    if (this.throws) {
      throw new Error('The plugin failed to take the reset.')
    }
  }

  serialize(): undefined {
    return undefined
  }

  deserialize(): void {
    // nothing to restore
  }

  setupStateChangeDelegate(): void {
    // nothing to report
  }
}
