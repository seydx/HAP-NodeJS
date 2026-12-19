import type { CharacteristicValue, Nullable } from '../types.js'
import type { ControllerServiceMap } from './controller/index.js'
import type { HAPConnection } from './util/eventedhttp.js'

import { Buffer } from 'node:buffer'
import crypto from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import {
  buildEmitterConnection,
  capabilitiesCameraOptions,
  createCameraControllerOptions,
  FIRST_VIDEO_SENSOR,
  idleStreaming,
  numbersOf,
} from '../test-utils/cameraFixtures.js'
import { Accessory, AccessoryEventTypes, Categories, MDNSAdvertiser } from './Accessory.js'
import { Bridge } from './Bridge.js'
import { Characteristic, Perms } from './Characteristic.js'
import { CameraController, DoorbellController } from './controller/index.js'
import { HAPHTTPCode } from './HAPServer.js'
import { Service } from './Service.js'
import { HAPConnectionEvent } from './util/eventedhttp.js'
import * as uuid from './util/uuid.js'

// The wait from the last answered read to the removal, the accessory's debounce of a configuration pass with a margin past it, a read handler's delay
// short of its slow-read warning, and a wait far past any removal's time.
const WITHDRAWAL_WAIT = 10000
const PASS_WAIT = 1100
const SLOW_READ = 2000
const HOUR = 60 * 60 * 1000

// The Camera Capabilities service's key, and the value it carries on a camera without the block: the version and a Camera Sensors item of zero length.
const CAMERA_CAPABILITIES = 'cameraCapabilities:cameraCapabilities'
const NO_SENSORS = Buffer.from('0101010200', 'hex').toString('base64')

// The most services an accessory holds.
const SERVICE_LIMIT = 100

const TOPOLOGIES = ['alone', 'bridged'] as const

type Topology = (typeof TOPOLOGIES)[number]

// How each start after the first builds an accessory: restored from the one the last run saved, as Homebridge restores the accessory it caches, or anew
// over the records the last run stored under the username, as Homebridge builds an external accessory at each start.
type Start = 'anew' | 'restored'

// The cameras every row builds, each torn down as the row ends, after its last host's destroy.
const cameras: CameraController[] = []

beforeEach(() => {
  // A faked clock runs each wait and each configuration pass, which is why it is set before any accessory of the row is built.
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'Date'],
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

// A camera of the row's, torn down as the row ends.
function made<C extends CameraController>(camera: C): C {
  cameras.push(camera)

  return camera
}

// A camera with the camera capabilities block over one video sensor, its streams idle.
function modern(): CameraController {
  return made(new CameraController(capabilitiesCameraOptions({
    streaming: idleStreaming(),
    videoSensors: [FIRST_VIDEO_SENSOR],
  })))
}

// A camera without the block, streaming and recording through the mock delegate.
function legacy(): CameraController {
  return made(new CameraController(createCameraControllerOptions()))
}

// A run of the rig: each camera's accessory in the rig's order, and the accessory the run published, the camera's own or its bridge.
interface Run {
  readonly accessories: Accessory[]
  readonly host: Accessory
}

// The cameras a start hands, one for each accessory in the rig's order, or none for an accessory not yet configured, a cached one where it is restored.
type Configured = (CameraController | undefined)[]

/* The rig's next start, handed a camera for each accessory in the rig's order, which runs the start's build, unpublishing the last run's host and building
 * and configuring each accessory, and then the publish of the host under the rig's username with the configuration pass it asks for. A row that changes an
 * accessory before its publish, or publishes a host again, calls the build and the publish itself.
 */
interface Rig {
  (...configured: Configured): Promise<Run>
  readonly build: (...configured: Configured) => Promise<Run>
  readonly publish: (host: Accessory) => Promise<void>
}

/* The accessories of a count of cameras over restarts under one username of the row's own, a camera alone or every camera on a bridge of one identity
 * that bridges them before it publishes, as Homebridge runs them: the last run's host unpublished, which keeps the username's records, each accessory
 * taken through Accessory.serialize and Accessory.deserialize or built anew over those records as the rig's start says, and fresh at the first run, each
 * camera the run hands configured on its accessory and one the run leaves out not yet configured, the host published through the suite's mocked
 * advertiser, and the configuration pass the publish and the configures ask for run on the faked clock. The row's end destroys the last host, which
 * deletes the username's records, and then removes each camera.
 */
function restarts(topology: Topology, count = 1, start: Start = 'restored'): Rig {
  const name = Array.from(crypto.randomBytes(6), octet => octet.toString(16).padStart(2, '0').toUpperCase()).join(':')
  const identities = Array.from({ length: count }, () => uuid.generate(crypto.randomUUID()))
  const bridgeUUID = uuid.generate(crypto.randomUUID())
  let last: Run | undefined

  onTestFinished(async () => {
    vi.useRealTimers()
    await last?.host.destroy()

    for (const camera of cameras.splice(0)) {
      camera.handleControllerRemoved()
    }
  })

  const build = async (...configured: Configured): Promise<Run> => {
    const saved = (start === 'restored')
      ? last?.accessories.map(accessory => Accessory.serialize(accessory))
      : undefined

    await last?.host.unpublish()

    const accessories = identities.map((identity, index) => saved
      ? Accessory.deserialize(saved[index])
      : new Accessory('Camera', identity))

    for (const [index, camera] of configured.entries()) {
      if (camera) {
        accessories[index].configureController(camera)
      }
    }

    const host = (topology === 'alone')
      ? accessories[0]
      : new Bridge('Bridge', bridgeUUID)

    if (host !== accessories[0]) {
      host.addBridgedAccessories(accessories)
    }

    last = { accessories, host }

    return last
  }

  const publish = async (host: Accessory): Promise<void> => {
    await host.publish({
      advertiser: MDNSAdvertiser.BONJOUR,
      category: Categories.CAMERA,
      pincode: '031-45-154',
      username: name,
    })
    await vi.advanceTimersByTimeAsync(PASS_WAIT)
  }

  return Object.assign(async (...configured: Configured): Promise<Run> => {
    const run = await build(...configured)

    await publish(run.host)

    return run
  }, { build, publish })
}

// A camera with the block run once, and returned to the legacy form at the next start: the rig, the legacy camera, its accessory and the host.
async function returned(topology: Topology): Promise<{ accessory: Accessory, camera: CameraController, host: Accessory, run: Rig }> {
  const run = restarts(topology)

  await run(modern())

  const camera = legacy()
  const { accessories: [accessory], host } = await run(camera)

  return { accessory, camera, host, run }
}

// A camera with the block run once, and built anew in the legacy form at the next start: the rig, the legacy camera, its accessory and the host.
async function builtAnew(topology: Topology): Promise<{ accessory: Accessory, camera: CameraController, host: Accessory, run: Rig }> {
  const run = restarts(topology, 1, 'anew')

  await run(modern())

  const camera = legacy()
  const { accessories: [accessory], host } = await run(camera)

  return { accessory, camera, host, run }
}

// Fills the camera's accessory with switches to the most services an accessory holds, counting the Protocol Information service the publish adds to a
// camera alone.
function fill({ accessories: [accessory], host }: Run): void {
  const limit = (accessory === host)
    ? SERVICE_LIMIT - 1
    : SERVICE_LIMIT

  while (accessory.services.length < limit) {
    const index = accessory.services.length

    accessory.addService(Service.Switch, `Switch ${index}`, `switch-${index}`)
  }
}

// Reads the host's accessory database as a controller does, on a paired connection unless the row hands another, and settles once the host has answered
// with the error it answered, or with nothing where it answered the database.
async function errorOf(host: Accessory, connection: HAPConnection = buildEmitterConnection()): Promise<unknown> {
  return new Promise<unknown>((resolve) => {
    // @ts-expect-error: private access
    host.handleAccessories(connection, resolve)
  })
}

// Reads the host's accessory database as a controller does, on a paired connection unless the row hands another, and settles once the host has answered.
async function read(host: Accessory, connection: HAPConnection = buildEmitterConnection()): Promise<void> {
  expect(await errorOf(host, connection)).toBeUndefined()
}

// Whether the host's wait for a removal runs.
function waiting(host: Accessory): boolean {
  // @ts-expect-error: private access
  return host.capabilityWithdrawalTimeout !== undefined
}

// How many cameras the host holds for its wait.
function heldOf(host: Accessory): number {
  // @ts-expect-error: private access
  return host.statedCameras.size
}

// Whether the accessory holds a Camera Capabilities service, and whether a camera's map holds its key, each as a serialize saves the accessory.
function keptOf(accessory: Accessory): [boolean, boolean] {
  const saved = Accessory.serialize(accessory)

  return [
    saved.services.some(service => service.UUID === Service.CameraCapabilities.UUID),
    (saved.controllers ?? []).some(({ services }) => CAMERA_CAPABILITIES in services),
  ]
}

// The service map the accessory's camera context holds, the one the removal reads and changes.
function mapOf(accessory: Accessory): ControllerServiceMap {
  // @ts-expect-error: private access
  return accessory.controllers.camera.serviceMap
}

// The instance IDs of the accessory's Camera Capabilities service and of each of its characteristics, by the ids numbersOf gives them.
function capabilityNumbersOf(accessory: Accessory): Record<string, number> {
  return Object.fromEntries(Object.entries(numbersOf(accessory)).filter(([id]) => id.startsWith(Service.CameraCapabilities.UUID)))
}

// The Camera Capabilities value the accessory states, where it holds the service.
function capabilitiesOf(accessory: Accessory): Nullable<CharacteristicValue> | undefined {
  return accessory.getService(Service.CameraCapabilities)?.getCharacteristic(Characteristic.CameraCapabilitiesData).value
}

// A read handler on the accessory's Manufacturer that answers once the given time has passed, which holds the database's answer back that long.
function slowRead(accessory: Accessory, delay: number): void {
  const manufacturer = accessory.getService(Service.AccessoryInformation)!.getCharacteristic(Characteristic.Manufacturer)

  manufacturer.onGet(async () => new Promise(resolve => setTimeout(resolve, delay, 'Manufacturer')))
}

describe('Accessory\'s removal of the Camera Capabilities service a camera returned to the legacy form keeps', () => {
  describe('the wait', () => {
    it.each(TOPOLOGIES)('keeps the service of a camera %s restored into the legacy form, listing no video sensors at the specification version, through '
      + 'any wait with no read', async (topology) => {
      const { accessory, host } = await returned(topology)

      await vi.advanceTimersByTimeAsync(HOUR)

      expect(keptOf(accessory)).toEqual([true, true])
      expect(capabilitiesOf(accessory)).toBe(NO_SENSORS)
      expect(accessory.getService(Service.CameraCapabilities)!.getCharacteristic(Characteristic.Version).value).toBe('17.99')
      expect(waiting(host)).toBe(false)
    })

    it.each(TOPOLOGIES)('removes the service of a camera %s ten seconds after the second of two answered reads, from the accessory and its saved map, the '
      + 'configuration number rising once at the return and once at the removal', async (topology) => {
      const run = restarts(topology)
      const first = await run(modern())
      const before = first.host._accessoryInfo!.getConfigVersion()
      const { accessories: [accessory], host } = await run(legacy())
      const number = host._accessoryInfo!.getConfigVersion()
      const others = Object.fromEntries(Object.entries(numbersOf(accessory)).filter(([id]) => !id.startsWith(Service.CameraCapabilities.UUID)))

      await read(host)
      await vi.advanceTimersByTimeAsync(WITHDRAWAL_WAIT - 1000)
      await read(host)
      await vi.advanceTimersByTimeAsync(WITHDRAWAL_WAIT - 1000)

      expect(keptOf(accessory)).toEqual([true, true])

      await vi.advanceTimersByTimeAsync(1000)

      expect(keptOf(accessory)).toEqual([false, false])
      expect(numbersOf(accessory)).toEqual(others)
      expect(waiting(host)).toBe(false)
      expect(heldOf(host)).toBe(0)

      await vi.advanceTimersByTimeAsync(PASS_WAIT)

      expect([number - before, host._accessoryInfo!.getConfigVersion() - number]).toEqual([1, 1])
    })

    it('removes the service of every returned camera on a bridge in one configuration pass', async () => {
      const run = restarts('bridged', 2)

      await run(modern(), modern())

      const { accessories, host } = await run(legacy(), legacy())
      const number = host._accessoryInfo!.getConfigVersion()
      const passes = vi.spyOn(host._accessoryInfo!, 'checkForCurrentConfigurationNumberIncrement')

      await read(host)
      await vi.advanceTimersByTimeAsync(WITHDRAWAL_WAIT + PASS_WAIT)

      expect(accessories.map(accessory => keptOf(accessory))).toEqual([
        [false, false],
        [false, false],
      ])
      expect(passes).toHaveBeenCalledOnce()
      expect(host._accessoryInfo!.getConfigVersion() - number).toBe(1)
    })

    it('takes the key from the camera\'s map before the service leaves its accessory, which leaves a camera with the block that a listener of the removal '
      + 'puts in the legacy camera\'s place holding its own Camera Capabilities service on the accessory', async () => {
      const { accessory, camera, host } = await returned('bridged')
      let replacement: CameraController | undefined

      accessory.once(AccessoryEventTypes.SERVICE_CONFIGURATION_CHANGE, () => {
        replacement = modern()
        accessory.replaceController(camera, replacement)
      })

      await read(host)
      await vi.advanceTimersByTimeAsync(WITHDRAWAL_WAIT + PASS_WAIT)

      expect(replacement).toBeDefined()
      expect(keptOf(accessory)).toEqual([true, true])
      expect(mapOf(accessory)[CAMERA_CAPABILITIES]).toBe(accessory.getService(Service.CameraCapabilities))
    })

    it('logs a throw from a listener the removal reaches, and its timer ends with no error', async () => {
      const { accessory, host } = await returned('bridged')
      const failures = vi.spyOn(console, 'error').mockImplementation(() => undefined)

      accessory.on(AccessoryEventTypes.SERVICE_CONFIGURATION_CHANGE, () => {
        throw new Error('A listener failed.')
      })

      await read(host)
      await vi.advanceTimersByTimeAsync(WITHDRAWAL_WAIT + PASS_WAIT)

      expect(failures).toHaveBeenCalledWith(expect.stringContaining('The removal of the kept Camera Capabilities service failed: Error: A listener failed.'))
      expect(keptOf(accessory)).toEqual([false, false])
    })

    it('counts the wait from the answer, which a slow read handler holds back', async () => {
      const { accessory, host } = await returned('alone')

      slowRead(accessory, SLOW_READ)

      const answered = read(host)

      await vi.advanceTimersByTimeAsync(SLOW_READ)
      await answered
      await vi.advanceTimersByTimeAsync(WITHDRAWAL_WAIT - 1)

      expect(keptOf(accessory)).toEqual([true, true])

      await vi.advanceTimersByTimeAsync(1)

      expect(keptOf(accessory)).toEqual([false, false])
    })

    it.each(TOPOLOGIES)('starts no wait at a read of a camera %s on a connection that never paired, which insecure mode lets through', async (topology) => {
      const { accessory, host } = await returned(topology)

      await read(host, buildEmitterConnection('IPv6', { paired: false }))

      expect(waiting(host)).toBe(false)

      await vi.advanceTimersByTimeAsync(HOUR)

      expect(keptOf(accessory)).toEqual([true, true])
    })

    it('starts no wait at a read whose connection closes before the answer', async () => {
      const { accessory, host } = await returned('alone')
      const connection = buildEmitterConnection()

      slowRead(accessory, SLOW_READ)

      const answered = read(host, connection)

      connection.emit(HAPConnectionEvent.CLOSED)
      await vi.advanceTimersByTimeAsync(SLOW_READ)
      await answered

      expect(waiting(host)).toBe(false)

      await vi.advanceTimersByTimeAsync(HOUR)

      expect(keptOf(accessory)).toEqual([true, true])
    })

    it('starts no wait at a read whose answer fails to build', async () => {
      const { accessory, host } = await returned('alone')

      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      vi.spyOn(Service.prototype, 'toHAP').mockRejectedValueOnce(new Error('The answer failed to build.'))

      expect(await errorOf(host)).toMatchObject({ httpCode: HAPHTTPCode.INTERNAL_SERVER_ERROR })
      expect(waiting(host)).toBe(false)

      await vi.advanceTimersByTimeAsync(HOUR)

      expect(keptOf(accessory)).toEqual([true, true])
    })
  })

  describe('a camera the removal passes over', () => {
    it('keeps at the wait\'s end the service of a camera that begins to keep one during the wait, and removes it after a read that states it', async () => {
      const run = restarts('bridged', 2)

      await run(modern(), modern())

      const staying = modern()
      const { accessories: [first, second], host } = await run(legacy(), staying)

      await read(host)
      await vi.advanceTimersByTimeAsync(WITHDRAWAL_WAIT / 2)
      second.replaceController(staying, legacy())
      await vi.advanceTimersByTimeAsync(WITHDRAWAL_WAIT / 2)

      expect([
        keptOf(first),
        keptOf(second),
      ]).toEqual([
        [false, false],
        [true, true],
      ])
      expect(capabilitiesOf(second)).toBe(NO_SENSORS)

      await read(host)
      await vi.advanceTimersByTimeAsync(WITHDRAWAL_WAIT)

      expect(keptOf(second)).toEqual([false, false])
    })

    it('keeps the service of a quarantined bridged camera, which an answer leaves out, through the wait another camera\'s statement starts', async () => {
      const run = restarts('bridged', 2)

      await run(modern(), modern())

      const { accessories: [first, second], host } = await run(legacy(), legacy())
      const offending = second.addService(Service.Switch, 'Offending', 'offending').getCharacteristic(Characteristic.On)

      await vi.advanceTimersByTimeAsync(PASS_WAIT)
      offending.props.perms = [null as unknown as Perms, Perms.NOTIFY]
      vi.spyOn(console, 'error').mockImplementation(() => undefined)

      await read(host)
      await vi.advanceTimersByTimeAsync(WITHDRAWAL_WAIT + PASS_WAIT)

      expect([
        keptOf(first),
        keptOf(second),
      ]).toEqual([
        [false, false],
        [true, true],
      ])
    })

    it.each([
      [
        'an unpublish of its host',
        'alone',
        async ({ host }: Run) => host.unpublish(),
      ],
      [
        'an unpublish of its host',
        'bridged',
        async ({ host }: Run) => host.unpublish(),
      ],
      [
        'a removal of its camera',
        'alone',
        async ({ accessories: [accessory] }: Run, camera: CameraController) => accessory.removeController(camera),
      ],
      [
        'a removal of its camera',
        'bridged',
        async ({ accessories: [accessory] }: Run, camera: CameraController) => accessory.removeController(camera),
      ],
      [
        'its removal from its bridge',
        'bridged',
        async ({ accessories: [accessory], host }: Run) => host.removeBridgedAccessory(accessory),
      ],
      [
        'a destroy of its accessory',
        'alone',
        async ({ accessories: [accessory] }: Run) => accessory.destroy(),
      ],
      [
        'a destroy of its accessory',
        'bridged',
        async ({ accessories: [accessory] }: Run) => accessory.destroy(),
      ],
    ] as const)('throws nothing and removes nothing at %s during the wait, the camera %s', async (_, topology, act) => {
      const { accessory, camera, host } = await returned(topology)
      const failures = vi.spyOn(console, 'error')

      await read(host)
      await vi.advanceTimersByTimeAsync(WITHDRAWAL_WAIT / 2)
      await act({
        accessories: [accessory],
        host,
      }, camera)

      const numbers = numbersOf(accessory)

      await vi.advanceTimersByTimeAsync(WITHDRAWAL_WAIT + PASS_WAIT)

      expect(numbersOf(accessory)).toEqual(numbers)
      expect(failures).not.toHaveBeenCalled()
    })

    it.each(TOPOLOGIES)('keeps the service of a camera %s replaced with the block before the wait ends, listing its video sensors again', async (topology) => {
      const run = restarts(topology)
      const { accessories: [saved] } = await run(modern())
      const advertised = capabilitiesOf(saved)
      const camera = legacy()
      const { accessories: [accessory], host } = await run(camera)
      const kept = accessory.getService(Service.CameraCapabilities)

      await read(host)
      await vi.advanceTimersByTimeAsync(WITHDRAWAL_WAIT / 2)
      accessory.replaceController(camera, modern())
      await vi.advanceTimersByTimeAsync(WITHDRAWAL_WAIT)

      expect(accessory.getService(Service.CameraCapabilities)).toBe(kept)
      expect(keptOf(accessory)).toEqual([true, true])
      expect(capabilitiesOf(accessory)).toBe(advertised)
      expect(advertised).not.toBe(NO_SENSORS)
    })

    // A cached camera its plugin has not configured yet, which ran with the block before, a camera with the block, and a legacy camera never run with it.
    const cached = async (run: Rig): Promise<Run> => {
      await run(modern())

      return run(undefined)
    }
    const withBlock = async (run: Rig): Promise<Run> => run(modern())
    const neverModern = async (run: Rig): Promise<Run> => run(legacy())

    it.each([
      [
        'a cached camera not yet configured',
        'alone',
        cached,
        true,
      ],
      [
        'a cached camera not yet configured',
        'bridged',
        cached,
        true,
      ],
      [
        'a camera with the block',
        'alone',
        withBlock,
        true,
      ],
      [
        'a camera with the block',
        'bridged',
        withBlock,
        true,
      ],
      [
        'a legacy camera never run with the block',
        'alone',
        neverModern,
        false,
      ],
      [
        'a legacy camera never run with the block',
        'bridged',
        neverModern,
        false,
      ],
    ] as const)('starts no wait for %s %s, every service standing', async (_, topology, standing, holds) => {
      const { accessories: [accessory], host } = await standing(restarts(topology))
      const numbers = numbersOf(accessory)

      await read(host)

      expect(waiting(host)).toBe(false)

      await vi.advanceTimersByTimeAsync(HOUR)

      expect(numbersOf(accessory)).toEqual(numbers)
      expect(keptOf(accessory)).toEqual([holds, holds])
    })
  })

  describe('after the removal', () => {
    it.each(TOPOLOGIES)('leaves the Doorbell the primary service of a doorbell %s', async (topology) => {
      const run = restarts(topology)

      await run(made(new DoorbellController(capabilitiesCameraOptions({
        streaming: idleStreaming(),
        videoSensors: [FIRST_VIDEO_SENSOR],
      }))))

      const { accessories: [accessory], host } = await run(made(new DoorbellController(createCameraControllerOptions())))

      await read(host)
      await vi.advanceTimersByTimeAsync(WITHDRAWAL_WAIT)

      expect(keptOf(accessory)).toEqual([false, false])
      expect(Accessory.serialize(accessory).services.filter(service => service.primaryService).map(service => service.UUID)).toEqual([Service.Doorbell.UUID])
    })

    it.each(TOPOLOGIES)('changes nothing at a later restore of a camera %s without the block, and builds a new Camera Capabilities service above every '
      + 'instance ID held at a restore with it', async (topology) => {
      const { accessory, host, run } = await returned(topology)
      const kept = accessory.getService(Service.CameraCapabilities)!.iid!

      await read(host)
      await vi.advanceTimersByTimeAsync(WITHDRAWAL_WAIT + PASS_WAIT)

      const held = numbersOf(accessory)
      const number = host._accessoryInfo!.getConfigVersion()
      const again = await run(legacy())

      expect(numbersOf(again.accessories[0])).toEqual(held)
      expect(keptOf(again.accessories[0])).toEqual([false, false])
      expect(again.host._accessoryInfo!.getConfigVersion()).toBe(number)

      const back = await run(modern())

      expect(back.accessories[0].getService(Service.CameraCapabilities)!.iid).toBeGreaterThan(Math.max(...Object.values(held), kept))
    })
  })

  describe('a camera built anew at each start', () => {
    it.each(TOPOLOGIES)('gives a camera %s built anew without the block the service its last run served, listing no video sensors at the specification '
      + 'version on the definition\'s characteristics alone, at the instance IDs that run\'s had and under its key in the camera\'s map, which leads with '
      + 'it, and removes it ten seconds after an answered read', async (topology) => {
      const run = restarts(topology, 1, 'anew')
      const { accessories: [served] } = await run(modern())
      const { accessories: [accessory], host } = await run(legacy())
      const service = accessory.getService(Service.CameraCapabilities)

      expect(service).toBeInstanceOf(Service.CameraCapabilities)
      expect(keptOf(accessory)).toEqual([true, true])
      expect(capabilitiesOf(accessory)).toBe(NO_SENSORS)
      expect(service!.getCharacteristic(Characteristic.Version).value).toBe('17.99')
      expect(service!.characteristics.map(characteristic => characteristic.UUID))
        .toEqual(new Service.CameraCapabilities('', '').characteristics.map(characteristic => characteristic.UUID))
      expect(capabilityNumbersOf(served)).toMatchObject(capabilityNumbersOf(accessory))
      expect(Object.keys(mapOf(accessory))[0]).toBe(CAMERA_CAPABILITIES)
      expect(mapOf(accessory)[CAMERA_CAPABILITIES]).toBe(service)

      await read(host)
      await vi.advanceTimersByTimeAsync(WITHDRAWAL_WAIT - 1)

      expect(keptOf(accessory)).toEqual([true, true])

      await vi.advanceTimersByTimeAsync(1)

      expect(keptOf(accessory)).toEqual([false, false])
    })

    it.each(TOPOLOGIES)('gives a camera %s built anew the service again at a restart before the removal, at the same instance IDs, and none at the start '
      + 'after the removal', async (topology) => {
      const run = restarts(topology, 1, 'anew')

      await run(modern())

      const { accessories: [given] } = await run(legacy())
      const numbers = capabilityNumbersOf(given)
      const again = await run(legacy())

      expect(keptOf(again.accessories[0])).toEqual([true, true])
      expect(capabilityNumbersOf(again.accessories[0])).toEqual(numbers)

      await read(again.host)
      await vi.advanceTimersByTimeAsync(WITHDRAWAL_WAIT + PASS_WAIT)

      const after = await run(legacy())

      expect(keptOf(after.accessories[0])).toEqual([false, false])
    })

    it.each(TOPOLOGIES)('raises the configuration number of a camera %s built anew once at the start that gives it the service and once at the removal',
      async (topology) => {
        const run = restarts(topology, 1, 'anew')
        const first = await run(modern())
        const before = first.host._accessoryInfo!.getConfigVersion()
        const { host } = await run(legacy())
        const number = host._accessoryInfo!.getConfigVersion()

        await read(host)
        await vi.advanceTimersByTimeAsync(WITHDRAWAL_WAIT + PASS_WAIT)

        expect([number - before, host._accessoryInfo!.getConfigVersion() - number]).toEqual([1, 1])
      })

    it.each(TOPOLOGIES)('raises the configuration number of a camera %s built anew at the removal alone after a restart before it', async (topology) => {
      const run = restarts(topology, 1, 'anew')
      const first = await run(modern())
      const before = first.host._accessoryInfo!.getConfigVersion()
      const given = await run(legacy())
      const number = given.host._accessoryInfo!.getConfigVersion()
      const { host } = await run(legacy())
      const restarted = host._accessoryInfo!.getConfigVersion()

      await read(host)
      await vi.advanceTimersByTimeAsync(WITHDRAWAL_WAIT + PASS_WAIT)

      expect([number - before, restarted - number, host._accessoryInfo!.getConfigVersion() - restarted]).toEqual([1, 0, 1])
    })

    it.each(TOPOLOGIES)('adds nothing at an unpublish and a publish of a camera %s that still keeps the service', async (topology) => {
      const { accessory, host, run } = await builtAnew(topology)
      const given = accessory.getService(Service.CameraCapabilities)

      await host.unpublish()
      await run.publish(host)

      expect(given).toBeInstanceOf(Service.CameraCapabilities)
      expect(accessory.services.filter(service => service.UUID === Service.CameraCapabilities.UUID)).toEqual([given])
      expect(keptOf(accessory)).toEqual([true, true])
    })

    it.each(TOPOLOGIES)('adds nothing at an unpublish and a publish of a camera %s whose service the removal took, its configuration pass run',
      async (topology) => {
        const { accessory, host, run } = await builtAnew(topology)

        await read(host)
        await vi.advanceTimersByTimeAsync(WITHDRAWAL_WAIT + PASS_WAIT)
        await host.unpublish()
        await run.publish(host)

        expect(keptOf(accessory)).toEqual([false, false])
      })

    it.each(TOPOLOGIES)('adds the service again and removes it again at an unpublish and a publish of a camera %s whose service the removal took '
      + 'before its configuration pass ran', async (topology) => {
      const { accessory, host, run } = await builtAnew(topology)

      await read(host)
      await vi.advanceTimersByTimeAsync(WITHDRAWAL_WAIT)

      expect(keptOf(accessory)).toEqual([false, false])

      await host.unpublish()
      await run.publish(host)

      expect(keptOf(accessory)).toEqual([true, true])
      expect(capabilitiesOf(accessory)).toBe(NO_SENSORS)

      await read(host)
      await vi.advanceTimersByTimeAsync(WITHDRAWAL_WAIT)

      expect(keptOf(accessory)).toEqual([false, false])
    })

    it.each(TOPOLOGIES)('adds the service once over a publish an unpublish cancels and the publish after it, the camera %s', async (topology) => {
      const run = restarts(topology, 1, 'anew')

      await run(modern())

      const { accessories: [accessory], host } = await run.build(legacy())
      const publishing = run.publish(host)

      await host.unpublish()
      await publishing

      const given = accessory.getService(Service.CameraCapabilities)

      await run.publish(host)

      expect(given).toBeInstanceOf(Service.CameraCapabilities)
      expect(accessory.services.filter(service => service.UUID === Service.CameraCapabilities.UUID)).toEqual([given])
      expect(keptOf(accessory)).toEqual([true, true])

      await read(host)
      await vi.advanceTimersByTimeAsync(WITHDRAWAL_WAIT)

      expect(keptOf(accessory)).toEqual([false, false])
    })

    // A legacy start after a run with the block, changed as the row says between its build and its publish.
    const changed = (change: (run: Run) => void) => async (rig: Rig): Promise<Run> => {
      await rig(modern())

      const run = await rig.build(legacy())

      change(run)
      await rig.publish(run.host)

      return run
    }
    const withBlock = async (rig: Rig): Promise<Run> => {
      await rig(modern())

      return rig(modern())
    }
    const neverServed = async (rig: Rig): Promise<Run> => {
      await rig(legacy())

      return rig(legacy())
    }
    const purgeOff = changed(({ host }) => host.disableUnusedIDPurge())
    const ownService = changed(({ accessories: [accessory] }) => accessory.addService(Service.CameraCapabilities, 'Own'))

    it.each([
      [
        'a camera with the block',
        'alone',
        withBlock,
        [true, true],
      ],
      [
        'a camera with the block',
        'bridged',
        withBlock,
        [true, true],
      ],
      [
        'an accessory whose last run served none',
        'alone',
        neverServed,
        [false, false],
      ],
      [
        'an accessory whose last run served none',
        'bridged',
        neverServed,
        [false, false],
      ],
      [
        'a publisher that keeps unused IDs',
        'alone',
        purgeOff,
        [false, false],
      ],
      [
        'a publisher that keeps unused IDs',
        'bridged',
        purgeOff,
        [false, false],
      ],
      [
        'an accessory holding a Camera Capabilities service of its own',
        'alone',
        ownService,
        [true, false],
      ],
      [
        'an accessory holding a Camera Capabilities service of its own',
        'bridged',
        ownService,
        [true, false],
      ],
      [
        'an accessory at its limit of services',
        'alone',
        changed(fill),
        [false, false],
      ],
      [
        'an accessory at its limit of services',
        'bridged',
        changed(fill),
        [false, false],
      ],
    ] as const)('gives nothing to %s, the camera %s, and its publish throws nothing', async (_, topology, start, kept) => {
      const { accessories: [accessory] } = await start(restarts(topology, 1, 'anew'))

      expect(keptOf(accessory)).toEqual(kept)
      expect(accessory.services.filter(service => service.UUID === Service.CameraCapabilities.UUID).length).toBeLessThanOrEqual(1)
      expect(capabilitiesOf(accessory)).not.toBe(NO_SENSORS)
    })

    it.each(TOPOLOGIES)('gives the service to a camera %s built anew whose last run served a Camera Capabilities service of the plugin\'s own',
      async (topology) => {
        const run = restarts(topology, 1, 'anew')
        const built = await run.build(legacy())

        built.accessories[0].addService(Service.CameraCapabilities, 'Own')
        await run.publish(built.host)

        const { accessories: [accessory] } = await run(legacy())

        expect(keptOf(accessory)).toEqual([true, true])
        expect(capabilitiesOf(accessory)).toBe(NO_SENSORS)
      })

    it.each(TOPOLOGIES)('gives nothing to a camera %s configured after its accessory published', async (topology) => {
      const run = restarts(topology, 1, 'anew')

      await run(modern())

      const { accessories: [accessory] } = await run(undefined)

      accessory.configureController(legacy())
      await vi.advanceTimersByTimeAsync(PASS_WAIT)

      expect(keptOf(accessory)).toEqual([false, false])
    })

    it('gives nothing to a camera whose accessory is bridged after its bridge published', async () => {
      const run = restarts('bridged', 2, 'anew')

      await run(modern(), undefined)

      const { accessories: [accessory], host } = await run.build(legacy(), undefined)

      // The camera's accessory leaves the bridge the start built, and joins it again once the bridge has published with the other accessory.
      host.removeBridgedAccessory(accessory)
      await run.publish(host)
      host.addBridgedAccessory(accessory)
      await vi.advanceTimersByTimeAsync(PASS_WAIT)

      expect(keptOf(accessory)).toEqual([false, false])
    })

    it.each(TOPOLOGIES)('keeps the service of a camera %s built anew through any wait with no read, a read on a connection that never paired among it',
      async (topology) => {
        const { accessory, host } = await builtAnew(topology)

        await read(host, buildEmitterConnection('IPv6', { paired: false }))
        await vi.advanceTimersByTimeAsync(HOUR)

        expect(waiting(host)).toBe(false)
        expect(keptOf(accessory)).toEqual([true, true])
      })

    it('gives the service to a quarantined bridged camera built anew, which keeps it through the wait another camera\'s statement starts', async () => {
      const run = restarts('bridged', 2, 'anew')

      await run(modern(), modern())

      const { accessories: [first, second], host } = await run.build(legacy(), legacy())

      second.addService(Service.Switch, 'Offending', 'offending').getCharacteristic(Characteristic.On).props.perms = [null as unknown as Perms, Perms.NOTIFY]
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      await run.publish(host)

      expect(capabilitiesOf(second)).toBe(NO_SENSORS)

      await read(host)
      await vi.advanceTimersByTimeAsync(WITHDRAWAL_WAIT + PASS_WAIT)

      expect([
        keptOf(first),
        keptOf(second),
      ]).toEqual([
        [false, false],
        [true, true],
      ])
    })

    it('logs a throw from a listener the handover reaches on a bridged camera built anew, whose bridge publishes with the service given and removes it '
      + 'after an answered read', async () => {
      const run = restarts('bridged', 1, 'anew')

      await run(modern())

      const { accessories: [accessory], host } = await run.build(legacy())
      const failures = vi.spyOn(console, 'error').mockImplementation(() => undefined)

      accessory.on(AccessoryEventTypes.SERVICE_CONFIGURATION_CHANGE, () => {
        throw new Error('A listener failed.')
      })
      await run.publish(host)

      expect(failures).toHaveBeenCalledWith(expect.stringContaining('The handover of the kept Camera Capabilities service failed: Error: A listener failed.'))
      expect(keptOf(accessory)).toEqual([true, true])
      expect(capabilitiesOf(accessory)).toBe(NO_SENSORS)

      await read(host)
      await vi.advanceTimersByTimeAsync(WITHDRAWAL_WAIT + PASS_WAIT)

      expect(keptOf(accessory)).toEqual([false, false])
    })

    it.each(TOPOLOGIES)('lets a camera with the block that replaces a camera %s built anew adopt the service while it stands, listing its video sensors',
      async (topology) => {
        const { accessory, camera, host } = await builtAnew(topology)
        const given = accessory.getService(Service.CameraCapabilities)

        accessory.replaceController(camera, modern())

        expect(given).toBeInstanceOf(Service.CameraCapabilities)
        expect(accessory.getService(Service.CameraCapabilities)).toBe(given)
        expect(mapOf(accessory)[CAMERA_CAPABILITIES]).toBe(given)
        expect(capabilitiesOf(accessory)).not.toBe(NO_SENSORS)

        await read(host)
        await vi.advanceTimersByTimeAsync(WITHDRAWAL_WAIT + PASS_WAIT)

        expect(accessory.getService(Service.CameraCapabilities)).toBe(given)
      })

    it.each(TOPOLOGIES)('gives the service to a doorbell %s built anew, and leaves the Doorbell its primary service', async (topology) => {
      const run = restarts(topology, 1, 'anew')

      await run(made(new DoorbellController(capabilitiesCameraOptions({
        streaming: idleStreaming(),
        videoSensors: [FIRST_VIDEO_SENSOR],
      }))))

      const { accessories: [accessory], host } = await run(made(new DoorbellController(createCameraControllerOptions())))
      const primary = (): string[] => Accessory.serialize(accessory).services.filter(service => service.primaryService).map(service => service.UUID)

      expect(keptOf(accessory)).toEqual([true, true])
      expect(primary()).toEqual([Service.Doorbell.UUID])

      await read(host)
      await vi.advanceTimersByTimeAsync(WITHDRAWAL_WAIT)

      expect(keptOf(accessory)).toEqual([false, false])
      expect(primary()).toEqual([Service.Doorbell.UUID])
    })
  })
})
