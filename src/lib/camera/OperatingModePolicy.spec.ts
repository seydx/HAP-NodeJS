import type { Mock } from 'vitest'

import type { WithUUID } from '../../types.js'
import type { SerializedCharacteristic } from '../Characteristic.js'
import type { CameraGlobalOperatingMode, CameraOperatingMode, CameraRecordingManagement } from '../definitions/index.js'
import type { HAPConnection } from '../util/eventedhttp.js'
import type { OperatingModeChange, OperatingModeField, OperatingModeState } from './OperatingModePolicy.js'

import { describe, expect, it, vi } from 'vitest'

import { Access, Characteristic, CharacteristicEventTypes, Formats, Perms } from '../Characteristic.js'
import { Service, ServiceEventTypes } from '../Service.js'
import { OperatingModePolicy } from './OperatingModePolicy.js'

import '../definitions/index.js'

// The policy's rows run over real services and no controller. Each one reads the policy's own bindings, refresh and derivations.
interface Camera {
  policy: OperatingModePolicy
  recordingManagement: CameraRecordingManagement
  operatingMode: CameraOperatingMode
  global: CameraGlobalOperatingMode
  changes: OperatingModeChange[]
  saves: Mock
}

const HUB = {} as HAPConnection

const PERSISTED_SLICE: OperatingModeState = {
  recordingActive: false,
  recordingAudioActive: false,
  eventSnapshotsActive: true,
  homeKitCameraActive: true,
  periodicSnapshotsActive: true,
}

// The services a recording camera and the global service start with, each characteristic at its field's default.
function services(): Pick<Camera, 'recordingManagement' | 'operatingMode' | 'global'> {
  const recordingManagement = new Service.CameraRecordingManagement('', '')
  recordingManagement.setCharacteristic(Characteristic.Active, false)
  recordingManagement.setCharacteristic(Characteristic.RecordingAudioActive, false)

  const operatingMode = new Service.CameraOperatingMode('', '')
  operatingMode.setCharacteristic(Characteristic.EventSnapshotsActive, true)
  operatingMode.setCharacteristic(Characteristic.HomeKitCameraActive, true)
  operatingMode.setCharacteristic(Characteristic.PeriodicSnapshotsActive, true)

  const global = new Service.CameraGlobalOperatingMode('', '')
  global.setCharacteristic(Characteristic.HomeKitCameraActive, true)
  global.setCharacteristic(Characteristic.StreamingEnabled, true)
  global.setCharacteristic(Characteristic.CameraOperatingModeIndicator, true)

  return { recordingManagement, operatingMode, global }
}

// A policy bound to the recording services and, unless a row leaves it out, the global service, its hook and its delegate recorded, the hook handing each
// change it records to the row's reaction with the camera: a row reads the policy or writes a characteristic as each change arrives.
function camera(
  withGlobal = true,
  prepare: (camera: Omit<Camera, 'policy' | 'changes' | 'saves'>) => void = () => undefined,
  react: (change: OperatingModeChange, camera: Camera) => void = () => undefined,
): Camera {
  const changes: OperatingModeChange[] = []
  const saves = vi.fn()
  const bound = services()
  const made: Camera = {
    policy: new OperatingModePolicy({
      fieldChanged: (change) => {
        changes.push(change)
        react(change, made)
      },
    }),
    changes,
    saves,
    ...bound,
  }

  prepare(bound)
  made.policy.setupStateChangeDelegate(saves)
  made.policy.bindRecording(bound.recordingManagement, bound.operatingMode)
  if (withGlobal) {
    made.policy.bindGlobalOperatingMode(bound.global)
  }

  return made
}

// Gives the legacy and the global operating-mode services every field characteristic each can carry before the policy binds them, getCharacteristic adding
// each one absent.
function addEveryOptional({ operatingMode, global }: Pick<Camera, 'operatingMode' | 'global'>): void {
  for (const optional of [
    Characteristic.CameraOperatingModeIndicator,
    Characteristic.ManuallyDisabled,
    Characteristic.NightVision,
    Characteristic.ThirdPartyCameraActive,
  ]) {
    operatingMode.getCharacteristic(optional)
    global.getCharacteristic(optional)
  }
}

// The listeners on each service and on each of its characteristics, the ones the services add for themselves among them, in a fixed order.
function listenerCounts(...services: Service[]): number[] {
  return services.flatMap(service => [
    service.listenerCount(ServiceEventTypes.SERVICE_CONFIGURATION_CHANGE),
    ...service.characteristics.map(characteristic => characteristic.listenerCount(CharacteristicEventTypes.CHANGE)),
  ])
}

describe('operating-mode policy', () => {
  it('reads an unprojected field as its default through a restore, and serializes nothing for a slice without a global field', () => {
    const changes: OperatingModeChange[] = []
    const saves = vi.fn()
    const policy = new OperatingModePolicy({
      fieldChanged: change => changes.push(change),
    })
    policy.setupStateChangeDelegate(saves)

    policy.restore({
      ...PERSISTED_SLICE,
      recordingActive: true,
      homeKitCameraActive: false,
    })

    expect(policy.homeKitCameraActive).toBe(true)
    expect(policy.recordingActive).toBe(false)
    expect(policy.serialize()).toBeUndefined()
    expect(changes).toEqual([])
    expect(saves).not.toHaveBeenCalled()
  })

  it('reads a field with one projection through it, a direct assignment included', () => {
    const { policy, operatingMode } = camera(false)

    operatingMode.getCharacteristic(Characteristic.HomeKitCameraActive).value = Characteristic.HomeKitCameraActive.OFF

    expect(policy.homeKitCameraActive).toBe(false)
  })

  it('seeds the stored value from the first projection at the second bind and refreshes a disagreeing second to it, telling no one', () => {
    const subscriber = vi.fn()
    const { policy, global, changes, saves } = camera(false, ({ operatingMode, global }) => {
      operatingMode.getCharacteristic(Characteristic.HomeKitCameraActive).value = Characteristic.HomeKitCameraActive.OFF
      global.getCharacteristic(Characteristic.HomeKitCameraActive).value = Characteristic.HomeKitCameraActive.ON
    })
    policy.subscribe('homeKitCameraActive', subscriber)

    policy.bindGlobalOperatingMode(global)

    expect(policy.homeKitCameraActive).toBe(false)
    expect(global.getCharacteristic(Characteristic.HomeKitCameraActive).value).toBe(Characteristic.HomeKitCameraActive.OFF)
    expect(subscriber).not.toHaveBeenCalled()
    expect(changes).toEqual([])
    expect(saves).not.toHaveBeenCalled()
  })

  it('refreshes the global projection at a write of the legacy one and tells each listener once', async () => {
    const subscriber = vi.fn()
    const { policy, operatingMode, global, changes, saves } = camera()
    policy.subscribe('homeKitCameraActive', subscriber)

    await operatingMode.getCharacteristic(Characteristic.HomeKitCameraActive).handleSetRequest(Characteristic.HomeKitCameraActive.OFF, HUB)

    expect(global.getCharacteristic(Characteristic.HomeKitCameraActive).value).toBe(Characteristic.HomeKitCameraActive.OFF)
    expect(policy.homeKitCameraActive).toBe(false)
    expect(subscriber.mock.calls).toEqual([
      [false],
    ])
    expect(changes).toHaveLength(1)
    expect(saves).toHaveBeenCalledTimes(1)
  })

  it('refreshes the legacy projection at a write of the global one and tells each listener once', async () => {
    const subscriber = vi.fn()
    const { policy, operatingMode, global, changes, saves } = camera()
    policy.subscribe('homeKitCameraActive', subscriber)

    await global.getCharacteristic(Characteristic.HomeKitCameraActive).handleSetRequest(Characteristic.HomeKitCameraActive.OFF, HUB)

    expect(operatingMode.getCharacteristic(Characteristic.HomeKitCameraActive).value).toBe(0)
    expect(policy.homeKitCameraActive).toBe(false)
    expect(subscriber.mock.calls).toEqual([
      [false],
    ])
    expect(changes).toHaveLength(1)
    expect(saves).toHaveBeenCalledTimes(1)
  })

  it('moves no gate at a direct assignment to one of two projections', () => {
    const { policy, global } = camera()

    global.getCharacteristic(Characteristic.HomeKitCameraActive).value = Characteristic.HomeKitCameraActive.OFF

    expect(policy.homeKitCameraActive).toBe(true)
    expect(policy.streamingAllowed()).toBe(true)
  })

  it('reads through the remaining projection when the second goes and reads the default when the last goes', () => {
    const allowed = vi.fn()
    const { policy, operatingMode, global } = camera(true, ({ operatingMode, global }) => {
      operatingMode.addCharacteristic(Characteristic.ManuallyDisabled)
      global.addCharacteristic(Characteristic.ManuallyDisabled)
    })
    policy.subscribeDerivation('streamingAllowed', allowed)
    const legacy = operatingMode.getCharacteristic(Characteristic.ManuallyDisabled)

    legacy.updateValue(1)
    legacy.value = 0
    global.removeCharacteristic(global.getCharacteristic(Characteristic.ManuallyDisabled))

    expect(legacy.value).toBe(1)
    expect(policy.manuallyDisabled).toBe(true)

    operatingMode.removeCharacteristic(legacy)

    expect(policy.manuallyDisabled).toBe(false)
    expect(allowed.mock.calls).toEqual([
      [false],
      [true],
    ])
  })

  it.each([
    { projections: 'one projection', withGlobal: false },
    { projections: 'two projections', withGlobal: true },
  ])('runs no subscriber, hook or delegate at a write that leaves the field as it stands, with $projections', async ({ withGlobal }) => {
    const subscriber = vi.fn()
    const { policy, operatingMode, changes, saves } = camera(withGlobal)
    const characteristic = operatingMode.getCharacteristic(Characteristic.HomeKitCameraActive)
    policy.subscribe('homeKitCameraActive', subscriber)

    operatingMode.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.ON)
    await characteristic.handleSetRequest(Characteristic.HomeKitCameraActive.ON, HUB)
    await characteristic.handleSetRequest(Characteristic.HomeKitCameraActive.OFF, HUB)
    operatingMode.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)

    expect(subscriber.mock.calls).toEqual([
      [false],
    ])
    expect(changes).toEqual([
      { field: 'homeKitCameraActive', reason: 'write', value: false },
    ])
    expect(saves).toHaveBeenCalledOnce()
  })

  it('moves the field at a hub\'s write of the value a direct assignment gave one of two projections, the stored value standing before it', async () => {
    const subscriber = vi.fn()
    const { policy, operatingMode, global, changes } = camera()
    const assigned = global.getCharacteristic(Characteristic.HomeKitCameraActive)
    policy.subscribe('homeKitCameraActive', subscriber)

    assigned.value = Characteristic.HomeKitCameraActive.OFF
    await assigned.handleSetRequest(Characteristic.HomeKitCameraActive.OFF, HUB)

    expect(policy.homeKitCameraActive).toBe(false)
    expect(operatingMode.getCharacteristic(Characteristic.HomeKitCameraActive).value).toBe(Characteristic.HomeKitCameraActive.OFF)
    expect(subscriber.mock.calls).toEqual([
      [false],
    ])
    expect(changes).toEqual([
      { field: 'homeKitCameraActive', reason: 'write', value: false },
    ])
  })

  it('refreshes a further projection to the stored value as it binds, telling no one', () => {
    const { policy, operatingMode, changes, saves } = camera()
    const further = services().global
    operatingMode.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)
    changes.length = 0
    saves.mockClear()

    // The policy treats every projection alike, which is why a second global service stands in for a third service that projects the camera state.
    policy.bindGlobalOperatingMode(further)

    expect(further.getCharacteristic(Characteristic.HomeKitCameraActive).value).toBe(Characteristic.HomeKitCameraActive.OFF)
    expect(policy.homeKitCameraActive).toBe(false)
    expect(changes).toEqual([])
    expect(saves).not.toHaveBeenCalled()
  })

  it('allows streaming only while the camera and streaming are on and the camera is not manually disabled', () => {
    const { policy, global } = camera(true, ({ global }) => {
      global.addCharacteristic(Characteristic.ManuallyDisabled)
    })

    for (const cameraActive of [false, true]) {
      for (const streamingEnabled of [false, true]) {
        for (const manuallyDisabled of [false, true]) {
          global.updateCharacteristic(Characteristic.HomeKitCameraActive, cameraActive ? 1 : 0)
          global.updateCharacteristic(Characteristic.StreamingEnabled, streamingEnabled)
          global.updateCharacteristic(Characteristic.ManuallyDisabled, manuallyDisabled ? 1 : 0)

          expect(policy.streamingAllowed()).toBe(cameraActive && streamingEnabled && !manuallyDisabled)
        }
      }
    }
  })

  it('derives a stream service\'s status active from its bound streaming enabled and reads an unbound key\'s as on', () => {
    const { policy } = camera()
    const streamingEnabled = new Characteristic.StreamingEnabled()
    streamingEnabled.updateValue(true)
    policy.bindStreamingEnabled('multiTierStream:a', streamingEnabled)

    expect(policy.statusActive('multiTierStream:a')).toBe(true)

    streamingEnabled.updateValue(false)

    expect(policy.statusActive('multiTierStream:a')).toBe(false)
    expect(policy.statusActive('multiTierStream:b')).toBe(true)
  })

  it('reads a stream service\'s status active on and its stream open off while the camera is out of service with its switches on, both off while it is '
    + 'switched off in service or not and both on in service and switched on, telling its stream open listener first and dropping both at disposal', () => {
    const state = { away: false, published: true }
    const policy = new OperatingModePolicy({
      published: () => state.published,
      sourceAway: () => state.away,
    })
    const { global, operatingMode, recordingManagement } = services()
    const heard: [string, boolean][] = []
    // The key's Status Active and whether it may stream, as the policy answers them.
    const reading = (): boolean[] => [
      policy.statusActive('multiTierStream:a'),
      policy.streamOpen('multiTierStream:a'),
    ]
    const read: boolean[][] = []

    policy.bindRecording(recordingManagement, operatingMode)
    policy.bindGlobalOperatingMode(global)
    policy.subscribeDerivation('statusActive', active => heard.push(['statusActive', active]), 'multiTierStream:a')
    policy.subscribeDerivation('streamOpen', open => heard.push(['streamOpen', open]), 'multiTierStream:a')
    read.push(reading())
    state.away = true
    policy.serviceChanged()
    read.push(reading())
    state.away = false
    policy.serviceChanged()

    const leftAndBack = heard.splice(0)

    global.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)
    read.push(reading())
    state.published = false
    policy.serviceChanged()
    read.push(reading())

    const switchedOff = heard.splice(0)

    policy[Symbol.dispose]()
    state.published = true
    global.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.ON)
    policy.serviceChanged()

    expect(read).toEqual([
      [true, true],
      [true, false],
      [false, false],
      [false, false],
    ])
    expect(leftAndBack).toEqual([
      ['streamOpen', false],
      ['streamOpen', true],
    ])
    expect(switchedOff).toEqual([
      ['streamOpen', false],
      ['statusActive', false],
    ])
    expect(heard).toEqual([])
  })

  it('tells every key\'s stream open listener before any key\'s status active listener at a recompute that moves both of two keys', () => {
    const { policy, global } = camera()
    const heard: string[] = []

    // The listeners are subscribed each key's status active first and the second key before the first. The order heard is the recompute's own.
    for (const key of ['multiTierStream:b', 'multiTierStream:a']) {
      policy.subscribeDerivation('statusActive', active => heard.push(`${key} statusActive ${active}`), key)
      policy.subscribeDerivation('streamOpen', open => heard.push(`${key} streamOpen ${open}`), key)
    }

    global.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)

    expect(heard).toEqual([
      'multiTierStream:b streamOpen false',
      'multiTierStream:a streamOpen false',
      'multiTierStream:b statusActive false',
      'multiTierStream:a statusActive false',
    ])
  })

  it('tells a key\'s stream open listener before its status active listener at a change of its own streaming enabled', () => {
    const { policy } = camera()
    const streamingEnabled = new Characteristic.StreamingEnabled()
    const heard: string[] = []

    streamingEnabled.updateValue(true)
    policy.bindStreamingEnabled('multiTierStream:a', streamingEnabled)
    policy.subscribeDerivation('statusActive', active => heard.push(`statusActive ${active}`), 'multiTierStream:a')
    policy.subscribeDerivation('streamOpen', open => heard.push(`streamOpen ${open}`), 'multiTierStream:a')
    streamingEnabled.updateValue(false)

    expect(heard).toEqual([
      'streamOpen false',
      'statusActive false',
    ])
  })

  it('moves recording published with the user\'s switches and the accessory\'s publication and never with the source, its listener hearing after '
    + 'recording in service\'s at a recompute', () => {
    const state = { away: false, published: true }
    const policy = new OperatingModePolicy({
      published: () => state.published,
      sourceAway: () => state.away,
    })
    const { global, operatingMode, recordingManagement } = services()
    const heard: string[] = []
    const read: boolean[] = []

    policy.bindRecording(recordingManagement, operatingMode)
    policy.bindGlobalOperatingMode(global)
    recordingManagement.updateCharacteristic(Characteristic.Active, true)

    // Recording published is subscribed first, which means the order heard is the recompute's own.
    policy.subscribeDerivation('recordingPublished', published => heard.push(`recordingPublished ${published}`))
    policy.subscribeDerivation('recordingInService', inService => heard.push(`recordingInService ${inService}`))
    read.push(policy.recordingPublished())

    // The source stated away and back moves recording in service alone.
    state.away = true
    policy.serviceChanged()
    read.push(policy.recordingPublished())
    state.away = false
    policy.serviceChanged()

    const sourced = heard.splice(0)

    // The accessory unpublished and published again, and recording switched off, each move recording in service and then recording published.
    state.published = false
    policy.serviceChanged()
    read.push(policy.recordingPublished())
    state.published = true
    policy.serviceChanged()
    read.push(policy.recordingPublished())
    recordingManagement.updateCharacteristic(Characteristic.Active, false)
    read.push(policy.recordingPublished())

    expect(read).toEqual([true, true, false, true, false])
    expect(sourced).toEqual([
      'recordingInService false',
      'recordingInService true',
    ])
    expect(heard).toEqual([
      'recordingInService false',
      'recordingPublished false',
      'recordingInService true',
      'recordingPublished true',
      'recordingInService false',
      'recordingPublished false',
    ])
  })

  it('tells a derivation\'s listener only when its value moves', () => {
    const allowed = vi.fn()
    const { policy, global } = camera()
    policy.subscribeDerivation('streamingAllowed', allowed)

    global.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)
    global.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)

    expect(allowed.mock.calls).toEqual([
      [false],
    ])
  })

  it('allows recording only while recording is active, the camera is on and it is not manually disabled', () => {
    const { policy, recordingManagement, global } = camera(true, ({ global }) => {
      global.addCharacteristic(Characteristic.ManuallyDisabled)
    })

    for (const recordingActive of [false, true]) {
      for (const cameraActive of [false, true]) {
        for (const manuallyDisabled of [false, true]) {
          recordingManagement.updateCharacteristic(Characteristic.Active, recordingActive ? 1 : 0)
          global.updateCharacteristic(Characteristic.HomeKitCameraActive, cameraActive ? 1 : 0)
          global.updateCharacteristic(Characteristic.ManuallyDisabled, manuallyDisabled ? 1 : 0)

          expect(policy.recordingAllowed()).toBe(recordingActive && cameraActive && !manuallyDisabled)
        }
      }
    }
  })

  it('tells a recording allowed listener each time a write of either input moves the value, and nothing at a write that leaves it as it stands', () => {
    const allowed = vi.fn()
    const { policy, recordingManagement, operatingMode } = camera()
    policy.subscribeDerivation('recordingAllowed', allowed)

    recordingManagement.updateCharacteristic(Characteristic.Active, true)
    recordingManagement.updateCharacteristic(Characteristic.Active, true)
    operatingMode.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)
    operatingMode.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)
    recordingManagement.updateCharacteristic(Characteristic.Active, false)
    operatingMode.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.ON)

    expect(allowed.mock.calls).toEqual([
      [true],
      [false],
    ])
  })

  it('drops a recording allowed listener at disposal, and a later reset tells it nothing', () => {
    const allowed = vi.fn()
    const { policy, recordingManagement } = camera()
    policy.subscribeDerivation('recordingAllowed', allowed)
    recordingManagement.updateCharacteristic(Characteristic.Active, true)

    policy[Symbol.dispose]()
    policy.reset()

    expect(policy.recordingAllowed()).toBe(false)
    expect(allowed.mock.calls).toEqual([
      [true],
    ])
  })

  it('tells a status active listener of its own key and of the camera-wide inputs, never of another key', () => {
    const statusActive = vi.fn()
    const { policy, global } = camera()
    const first = new Characteristic.StreamingEnabled()
    const second = new Characteristic.StreamingEnabled()
    first.updateValue(true)
    second.updateValue(true)
    policy.bindStreamingEnabled('multiTierStream:a', first)
    policy.bindStreamingEnabled('multiTierStream:b', second)
    policy.subscribeDerivation('statusActive', statusActive, 'multiTierStream:a')

    second.updateValue(false)
    first.updateValue(false)
    first.updateValue(true)
    global.updateCharacteristic(Characteristic.StreamingEnabled, false)

    expect(statusActive.mock.calls).toEqual([
      [false],
      [true],
      [false],
    ])
  })

  it('disables a legacy stream at each global input', () => {
    const { policy, global } = camera(true, ({ global }) => {
      global.addCharacteristic(Characteristic.ManuallyDisabled)
    })
    const stream = new Service.CameraRTPStreamManagement('', '0')
    stream.setCharacteristic(Characteristic.Active, true)
    policy.bindStream(0, stream)

    expect(policy.legacyStreamingDisabled(0)).toBe(false)

    global.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)
    expect(policy.legacyStreamingDisabled(0)).toBe(true)

    global.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.ON)
    global.updateCharacteristic(Characteristic.StreamingEnabled, false)
    expect(policy.legacyStreamingDisabled(0)).toBe(true)

    global.updateCharacteristic(Characteristic.StreamingEnabled, true)
    global.updateCharacteristic(Characteristic.ManuallyDisabled, 1)
    expect(policy.legacyStreamingDisabled(0)).toBe(true)

    global.updateCharacteristic(Characteristic.ManuallyDisabled, 0)
    expect(policy.legacyStreamingDisabled(0)).toBe(false)
  })

  it('serializes the persisted fields without the global service and every field with it', () => {
    expect(Object.keys(camera(false).policy.serialize()!)).toEqual([
      'recordingActive',
      'recordingAudioActive',
      'eventSnapshotsActive',
      'homeKitCameraActive',
      'periodicSnapshotsActive',
    ])
    expect(camera().policy.serialize()).toEqual({
      ...PERSISTED_SLICE,
      globalStreamingEnabled: true,
      operatingModeIndicator: true,
      manuallyDisabled: false,
      nightVision: false,
      thirdPartyCameraActive: false,
      motionEnabled: true,
    })
    expect(Object.keys(camera().policy.serialize()!)).toEqual([
      'recordingActive',
      'recordingAudioActive',
      'eventSnapshotsActive',
      'homeKitCameraActive',
      'periodicSnapshotsActive',
      'globalStreamingEnabled',
      'operatingModeIndicator',
      'manuallyDisabled',
      'nightVision',
      'thirdPartyCameraActive',
      'motionEnabled',
    ])
  })

  it('leaves a field the restored slice lacks as the policy holds it', () => {
    const { policy, global } = camera()
    global.getCharacteristic(Characteristic.NightVision).updateValue(true)

    policy.restore(PERSISTED_SLICE)

    expect(policy.nightVision).toBe(true)
    expect(global.getCharacteristic(Characteristic.NightVision).value).toBe(true)
  })

  it('writes every default through every projection at a reset', () => {
    const { policy, recordingManagement, operatingMode, global } = camera(true, addEveryOptional)
    policy.restore({
      recordingActive: true,
      recordingAudioActive: true,
      eventSnapshotsActive: false,
      homeKitCameraActive: false,
      periodicSnapshotsActive: false,
      globalStreamingEnabled: false,
      operatingModeIndicator: false,
      manuallyDisabled: true,
      nightVision: true,
      thirdPartyCameraActive: true,
    })

    policy.reset()

    expect(recordingManagement.getCharacteristic(Characteristic.Active).value).toBe(0)
    expect(recordingManagement.getCharacteristic(Characteristic.RecordingAudioActive).value).toBe(0)
    expect(operatingMode.getCharacteristic(Characteristic.EventSnapshotsActive).value).toBe(1)
    expect(operatingMode.getCharacteristic(Characteristic.PeriodicSnapshotsActive).value).toBe(1)
    expect(global.getCharacteristic(Characteristic.StreamingEnabled).value).toBe(true)
    for (const service of [operatingMode, global]) {
      expect(service.getCharacteristic(Characteristic.HomeKitCameraActive).value).toBe(1)
      expect(service.getCharacteristic(Characteristic.CameraOperatingModeIndicator).value).toBe(1)
      expect(service.getCharacteristic(Characteristic.ManuallyDisabled).value).toBe(0)
      expect(service.getCharacteristic(Characteristic.NightVision).value).toBe(false)
      expect(service.getCharacteristic(Characteristic.ThirdPartyCameraActive).value).toBe(0)
    }
  })

  it('reports a write from a controller with the write reason', async () => {
    const { global, changes } = camera()

    await global.getCharacteristic(Characteristic.StreamingEnabled).handleSetRequest(false, HUB)

    expect(changes).toEqual([
      { field: 'globalStreamingEnabled', value: false, reason: 'write' },
    ])
  })

  it('reports a plugin update with the update reason', () => {
    const { global, changes } = camera()

    global.updateCharacteristic(Characteristic.CameraOperatingModeIndicator, 0)

    expect(changes).toEqual([
      { field: 'operatingModeIndicator', value: false, reason: 'update' },
    ])
  })

  it('reports a restored field with the restore reason', () => {
    const { policy, changes } = camera(false)

    policy.restore({ homeKitCameraActive: false })

    expect(changes).toEqual([
      { field: 'homeKitCameraActive', value: false, reason: 'restore' },
    ])
  })

  it('reports each reset field with the reset reason', () => {
    const { policy, changes } = camera(false)

    policy.reset()

    expect(changes).toEqual([
      { field: 'recordingActive', value: false, reason: 'reset' },
      { field: 'recordingAudioActive', value: false, reason: 'reset' },
      { field: 'eventSnapshotsActive', value: true, reason: 'reset' },
      { field: 'periodicSnapshotsActive', value: true, reason: 'reset' },
      { field: 'homeKitCameraActive', value: true, reason: 'reset' },
    ])
  })

  it.each<[string, Partial<OperatingModeState>, OperatingModeField[]]>([
    [
      'HomeKit Camera Active off',
      { homeKitCameraActive: false },
      [
        'recordingActive',
        'recordingAudioActive',
        'eventSnapshotsActive',
        'periodicSnapshotsActive',
        'homeKitCameraActive',
      ],
    ],
    [
      'Manually Disabled on',
      { manuallyDisabled: true },
      [
        'recordingActive',
        'recordingAudioActive',
        'eventSnapshotsActive',
        'periodicSnapshotsActive',
        'homeKitCameraActive',
        'manuallyDisabled',
      ],
    ],
  ])('reads the whole restored state at every change of a restore of recording on with %s, the changes in the write order, each one saved, and tells '
    + 'a recording allowed listener nothing', (_, saved, order) => {
    const read: boolean[][] = []
    const allowed = vi.fn()
    const state: Partial<OperatingModeState> = {
      ...PERSISTED_SLICE,
      recordingActive: true,
      ...saved,
    }
    // The global service carries Manually Disabled: a restore that defines it writes it rather than holding it, and each reading takes it.
    const { policy, changes, saves } = camera(true, ({ global }) => {
      global.addCharacteristic(Characteristic.ManuallyDisabled)
    }, (_change, made) => {
      read.push([
        made.policy.streamingAllowed(),
        made.policy.recordingAllowed(),
      ])
    })
    policy.subscribeDerivation('recordingAllowed', allowed)

    policy.restore(state)

    expect(changes).toEqual(order.map(field => ({ field, value: state[field], reason: 'restore' })))
    expect(read).toEqual(order.map(() => [false, false]))
    expect(saves).toHaveBeenCalledTimes(order.length)
    expect(allowed).not.toHaveBeenCalled()
  })

  it('stores every field a restore writes before it tells of any, each characteristic\'s own change event arriving in the write order, and tells a '
    + 'derivation the restore moves once, ahead of the first change', () => {
    const heard: string[] = []
    const { policy, recordingManagement, operatingMode, global } = camera(true, undefined, ({ field }) => {
      heard.push(`told ${field}`)
    })

    // Each characteristic that projects a field the restore writes, in the write order, HomeKit Camera Active on the legacy service and on the global one.
    for (const [field, service, projection] of [
      ['recordingActive', recordingManagement, Characteristic.Active],
      ['recordingAudioActive', recordingManagement, Characteristic.RecordingAudioActive],
      ['eventSnapshotsActive', operatingMode, Characteristic.EventSnapshotsActive],
      ['periodicSnapshotsActive', operatingMode, Characteristic.PeriodicSnapshotsActive],
      ['homeKitCameraActive', operatingMode, Characteristic.HomeKitCameraActive],
      ['homeKitCameraActive', global, Characteristic.HomeKitCameraActive],
    ] as const) {
      service.getCharacteristic(projection).on(CharacteristicEventTypes.CHANGE, () => {
        heard.push(`stored ${field}`)
      })
    }

    policy.subscribeDerivation('recordingAllowed', () => {
      heard.push('recording allowed')
    })

    policy.restore({
      ...PERSISTED_SLICE,
      recordingActive: true,
    })

    expect(heard).toEqual([
      'stored recordingActive',
      'stored recordingAudioActive',
      'stored eventSnapshotsActive',
      'stored periodicSnapshotsActive',
      'stored homeKitCameraActive',
      'stored homeKitCameraActive',
      'recording allowed',
      'told recordingActive',
      'told recordingAudioActive',
      'told eventSnapshotsActive',
      'told periodicSnapshotsActive',
      'told homeKitCameraActive',
    ])
  })

  it('reads the whole reset state at every change of a reset of a camera with recording on and HomeKit Camera Active off, each one saved', () => {
    const read: boolean[][] = []
    const { policy, recordingManagement, global, changes, saves } = camera(true, undefined, (_change, made) => {
      read.push([
        made.policy.streamingAllowed(),
        made.policy.recordingAllowed(),
      ])
    })
    recordingManagement.updateCharacteristic(Characteristic.Active, true)
    global.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)
    changes.length = 0
    read.length = 0
    saves.mockClear()

    policy.reset()

    expect(changes.map(({ field }) => field)).toEqual([
      'recordingActive',
      'recordingAudioActive',
      'eventSnapshotsActive',
      'periodicSnapshotsActive',
      'homeKitCameraActive',
      'globalStreamingEnabled',
      'operatingModeIndicator',
    ])
    expect(read).toEqual(changes.map(() => [true, false]))
    expect(saves).toHaveBeenCalledTimes(changes.length)
  })

  it.each<{
    name: string
    run: (policy: OperatingModePolicy) => void
    write: number
    told: OperatingModeChange[]
  }>([
    {
      name: 'restore',
      run: policy => policy.restore({
        recordingActive: true,
        homeKitCameraActive: false,
      }),
      write: Characteristic.HomeKitCameraActive.ON,
      told: [
        { field: 'recordingActive', value: true, reason: 'restore' },
        { field: 'homeKitCameraActive', value: true, reason: 'update' },
      ],
    },
    {
      name: 'reset',
      run: policy => policy.reset(),
      write: Characteristic.HomeKitCameraActive.OFF,
      told: [
        { field: 'recordingActive', value: false, reason: 'reset' },
        { field: 'homeKitCameraActive', value: false, reason: 'update' },
        { field: 'recordingAudioActive', value: false, reason: 'reset' },
        { field: 'eventSnapshotsActive', value: true, reason: 'reset' },
        { field: 'periodicSnapshotsActive', value: true, reason: 'reset' },
        { field: 'globalStreamingEnabled', value: true, reason: 'reset' },
        { field: 'operatingModeIndicator', value: true, reason: 'reset' },
      ],
    },
  ])('lets a field the hook writes through its characteristic at a $name\'s first change stand, told by that write alone and never again by the '
    + '$name, each change saved', ({ run, write, told }) => {
    const { policy, changes, saves } = camera(true, undefined, (_change, made) => {
      if (made.changes.length === 1) {
        made.operatingMode.updateCharacteristic(Characteristic.HomeKitCameraActive, write)
      }
    })

    run(policy)

    expect(changes).toEqual(told)
    expect(policy.homeKitCameraActive).toBe(write === Characteristic.HomeKitCameraActive.ON)
    expect(saves).toHaveBeenCalledTimes(told.length)
  })

  it('binds a field characteristic a plugin adds and drops one it removes', async () => {
    const { policy, operatingMode, global } = camera()

    const legacy = operatingMode.getCharacteristic(Characteristic.NightVision)
    const current = global.getCharacteristic(Characteristic.NightVision)
    await current.handleSetRequest(true, HUB)

    expect(legacy.value).toBe(true)

    operatingMode.removeCharacteristic(legacy)
    current.value = false

    expect(policy.nightVision).toBe(false)
  })

  it('binds each projection once however often its service changes configuration', () => {
    const subscriber = vi.fn()
    const { policy, global, saves } = camera()
    policy.subscribe('homeKitCameraActive', subscriber)
    const characteristic = global.getCharacteristic(Characteristic.HomeKitCameraActive)

    characteristic.setProps({})
    characteristic.setProps({})
    characteristic.updateValue(Characteristic.HomeKitCameraActive.OFF)

    expect(subscriber).toHaveBeenCalledTimes(1)
    expect(saves).toHaveBeenCalledTimes(1)
  })

  // The policy marks the recording's Active, a generic type, and every other field type carries the mark its definition gives it, or none.
  it('marks the recording\'s Active admin-only, beside every projection its definition marks, and no other', () => {
    const { recordingManagement, operatingMode, global } = camera(true, addEveryOptional)
    const adminOnly = (service: Service, type: WithUUID<{ new (): Characteristic }>): unknown => service.getCharacteristic(type).props.adminOnlyAccess

    expect(adminOnly(recordingManagement, Characteristic.Active)).toEqual([Access.WRITE])
    expect(adminOnly(recordingManagement, Characteristic.RecordingAudioActive)).toEqual([Access.WRITE])
    expect(adminOnly(operatingMode, Characteristic.EventSnapshotsActive)).toEqual([Access.WRITE])
    expect(adminOnly(operatingMode, Characteristic.PeriodicSnapshotsActive)).toEqual([Access.WRITE])
    for (const service of [operatingMode, global]) {
      expect(adminOnly(service, Characteristic.HomeKitCameraActive)).toEqual([Access.WRITE])
      expect(adminOnly(service, Characteristic.CameraOperatingModeIndicator)).toEqual([Access.WRITE])
      expect(adminOnly(service, Characteristic.ManuallyDisabled)).toEqual([Access.WRITE])
      expect(adminOnly(service, Characteristic.NightVision)).toBeUndefined()
      expect(adminOnly(service, Characteristic.ThirdPartyCameraActive)).toBeUndefined()
    }
  })

  it('leaves a HomeKit Camera Active no definition built with the props its builder gave it, the admin-only mark among them', () => {
    // A plugin's own class of the type, which states its own access, and one restored from a save that names no definition's class, which builds a bare
    // characteristic with the props it was saved with, read back through the cache's JSON.
    class PluginCameraActive extends Characteristic {
      constructor() {
        super('HomeKit Camera Active', Characteristic.HomeKitCameraActive.UUID, {
          format: Formats.UINT8,
          perms: [
            Perms.NOTIFY,
            Perms.PAIRED_READ,
            Perms.PAIRED_WRITE,
            Perms.TIMED_WRITE,
          ],
          adminOnlyAccess: [Access.READ, Access.WRITE],
        })
        this.value = Characteristic.HomeKitCameraActive.ON
      }
    }

    const json: SerializedCharacteristic = {
      displayName: 'HomeKit Camera Active',
      UUID: Characteristic.HomeKitCameraActive.UUID,
      eventOnlyCharacteristic: false,
      constructorName: 'PluginCameraActive',
      value: Characteristic.HomeKitCameraActive.ON,
      props: {
        format: Formats.UINT8,
        perms: [
          Perms.NOTIFY,
          Perms.PAIRED_READ,
          Perms.PAIRED_WRITE,
          Perms.TIMED_WRITE,
        ],
      },
    }
    const own = new PluginCameraActive()
    const restored = Characteristic.deserialize(JSON.parse(JSON.stringify(json)))

    camera(true, ({ operatingMode, global }) => {
      operatingMode.removeCharacteristic(operatingMode.getCharacteristic(Characteristic.HomeKitCameraActive))
      operatingMode.addCharacteristic(own)
      global.removeCharacteristic(global.getCharacteristic(Characteristic.HomeKitCameraActive))
      global.addCharacteristic(restored)
    })

    expect(own.props.adminOnlyAccess).toEqual([Access.READ, Access.WRITE])
    expect(restored).not.toBeInstanceOf(Characteristic.HomeKitCameraActive)
    expect(restored.props.adminOnlyAccess).toBeUndefined()
  })

  it('removes every listener it added at disposal and tells no one afterward, disposed twice', () => {
    const subscriber = vi.fn()
    const derivationListener = vi.fn()
    let unbound: number[] = []
    const { policy, recordingManagement, operatingMode, global, changes, saves } = camera(true, (bound) => {
      unbound = listenerCounts(bound.recordingManagement, bound.operatingMode, bound.global)
    })
    const streamingEnabled = new Characteristic.StreamingEnabled()
    streamingEnabled.updateValue(true)
    policy.bindStreamingEnabled('multiTierStream:a', streamingEnabled)
    policy.subscribe('homeKitCameraActive', subscriber)
    policy.subscribeDerivation('streamingAllowed', derivationListener)
    policy.subscribeDerivation('statusActive', derivationListener, 'multiTierStream:a')

    policy[Symbol.dispose]()
    policy[Symbol.dispose]()

    expect(listenerCounts(recordingManagement, operatingMode, global)).toEqual(unbound)
    expect(streamingEnabled.listenerCount(CharacteristicEventTypes.CHANGE)).toBe(0)

    global.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)
    operatingMode.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)
    recordingManagement.updateCharacteristic(Characteristic.Active, true)
    streamingEnabled.updateValue(false)

    expect(subscriber).not.toHaveBeenCalled()
    expect(derivationListener).not.toHaveBeenCalled()
    expect(changes).toEqual([])
    expect(saves).not.toHaveBeenCalled()
  })

  it('removes its listener from a streaming enabled its key is bound away from, which means a write to that one tells the key\'s derivation nothing', () => {
    const statusActive = vi.fn()
    const { policy } = camera()
    const first = new Characteristic.StreamingEnabled()
    const second = new Characteristic.StreamingEnabled()
    first.updateValue(true)
    second.updateValue(true)
    policy.bindStreamingEnabled('multiTierStream:a', first)
    policy.subscribeDerivation('statusActive', statusActive, 'multiTierStream:a')

    policy.bindStreamingEnabled('multiTierStream:a', second)
    first.updateValue(false)

    expect(first.listenerCount(CharacteristicEventTypes.CHANGE)).toBe(0)
    expect(statusActive).not.toHaveBeenCalled()
    expect(policy.statusActive('multiTierStream:a')).toBe(true)

    second.updateValue(false)

    expect(statusActive.mock.calls).toEqual([
      [false],
    ])
  })

  it('holds a global field a restore writes before its characteristic exists for serialize and the first bind alone, and drops it at a reset', () => {
    const { policy, global, changes, saves } = camera()
    policy.restore({
      ...PERSISTED_SLICE,
      nightVision: true,
    })
    const heard = changes.length
    const saved = saves.mock.calls.length

    expect(policy.nightVision).toBe(false)
    expect(policy.serialize()!.nightVision).toBe(true)

    const nightVision = global.getCharacteristic(Characteristic.NightVision)

    expect(nightVision.value).toBe(true)
    expect(policy.nightVision).toBe(true)
    expect(changes).toHaveLength(heard)
    expect(saves).toHaveBeenCalledTimes(saved)

    const reset = camera()
    reset.policy.restore({
      ...PERSISTED_SLICE,
      nightVision: true,
    })
    reset.policy.reset()

    expect(reset.policy.serialize()!.nightVision).toBe(false)
    expect(reset.global.getCharacteristic(Characteristic.NightVision).value).toBe(false)

    const disabled = camera()
    const streamingEnabled = new Characteristic.StreamingEnabled()
    streamingEnabled.updateValue(true)
    disabled.policy.bindStreamingEnabled('multiTierStream:a', streamingEnabled)
    disabled.policy.restore({
      ...PERSISTED_SLICE,
      manuallyDisabled: true,
    })

    expect(disabled.policy.statusActive('multiTierStream:a')).toBe(true)

    disabled.global.getCharacteristic(Characteristic.ManuallyDisabled)

    expect(disabled.policy.statusActive('multiTierStream:a')).toBe(false)
  })

  describe('motion enabled', () => {
    it('reads motion enabled as on with the global service bound and no motion sensor, and serializes it last', () => {
      const { policy } = camera()

      expect(policy.motionEnabled).toBe(true)
      expect(Object.entries(policy.serialize()!).at(-1)).toEqual(['motionEnabled', true])
    })

    it('adds motion enabled reading on to a motion sensor that lacks it and reports a hub write through it once, saving once', async () => {
      const { policy, changes, saves } = camera()
      const motionSensor = new Service.MotionSensor('', '')

      expect(motionSensor.testCharacteristic(Characteristic.MotionEnabled)).toBe(false)

      policy.bindMotionSensor(motionSensor)
      const motionEnabled = motionSensor.getCharacteristic(Characteristic.MotionEnabled)

      expect(motionEnabled.value).toBe(true)
      expect(changes).toEqual([])
      expect(saves).not.toHaveBeenCalled()

      await motionEnabled.handleSetRequest(false, HUB)

      expect(changes).toEqual([
        { field: 'motionEnabled', value: false, reason: 'write' },
      ])
      expect(policy.motionEnabled).toBe(false)
      expect(saves).toHaveBeenCalledTimes(1)
    })

    it('keeps the value of a motion enabled the sensor already carries at the bind', () => {
      const { policy } = camera()
      const motionSensor = new Service.MotionSensor('', '')
      motionSensor.getCharacteristic(Characteristic.MotionEnabled).updateValue(false)

      policy.bindMotionSensor(motionSensor)

      expect(motionSensor.getCharacteristic(Characteristic.MotionEnabled).value).toBe(false)
      expect(policy.motionEnabled).toBe(false)
    })

    it('restores a motion enabled saved without the admin-only mark with its definition\'s mark, which the bind keeps', () => {
      const { policy } = camera()
      // A Motion Enabled as an accessory cache holds one saved without the admin-only mark, read back through the cache's JSON.
      const json: SerializedCharacteristic = {
        displayName: 'Motion Enabled',
        UUID: Characteristic.MotionEnabled.UUID,
        eventOnlyCharacteristic: false,
        constructorName: 'MotionEnabled',
        value: false,
        props: {
          format: Formats.BOOL,
          perms: [
            Perms.NOTIFY,
            Perms.PAIRED_READ,
            Perms.PAIRED_WRITE,
            Perms.TIMED_WRITE,
          ],
        },
      }
      const motionEnabled = Characteristic.deserialize(JSON.parse(JSON.stringify(json)))
      const motionSensor = new Service.MotionSensor('', '')

      motionSensor.addCharacteristic(motionEnabled)

      expect(motionEnabled.props.adminOnlyAccess).toEqual([Access.WRITE])

      policy.bindMotionSensor(motionSensor)

      expect(motionEnabled.props.adminOnlyAccess).toEqual([Access.WRITE])
      expect(motionEnabled.value).toBe(false)
    })

    it('holds a restored motion enabled for serialize and the motion sensor\'s bind alone, which seeds it, and drops it at a reset', () => {
      const { policy, changes, saves } = camera()
      policy.restore({
        ...PERSISTED_SLICE,
        motionEnabled: false,
      })
      const heard = changes.length
      const saved = saves.mock.calls.length

      expect(policy.motionEnabled).toBe(true)
      expect(policy.serialize()!.motionEnabled).toBe(false)

      const motionSensor = new Service.MotionSensor('', '')
      policy.bindMotionSensor(motionSensor)

      expect(motionSensor.getCharacteristic(Characteristic.MotionEnabled).value).toBe(false)
      expect(policy.motionEnabled).toBe(false)
      expect(changes).toHaveLength(heard)
      expect(saves).toHaveBeenCalledTimes(saved)

      const reset = camera()
      reset.policy.restore({
        ...PERSISTED_SLICE,
        motionEnabled: false,
      })
      reset.policy.reset()
      const later = new Service.MotionSensor('', '')
      reset.policy.bindMotionSensor(later)

      expect(later.getCharacteristic(Characteristic.MotionEnabled).value).toBe(true)
      expect(reset.policy.serialize()!.motionEnabled).toBe(true)
    })

    it('writes motion enabled after every other field at a restore and at a reset, each under its own reason', () => {
      const { policy, changes } = camera(true, addEveryOptional)
      policy.bindMotionSensor(new Service.MotionSensor('', ''))
      const order = [
        'recordingActive',
        'recordingAudioActive',
        'eventSnapshotsActive',
        'periodicSnapshotsActive',
        'homeKitCameraActive',
        'globalStreamingEnabled',
        'operatingModeIndicator',
        'manuallyDisabled',
        'nightVision',
        'thirdPartyCameraActive',
        'motionEnabled',
      ]

      policy.restore({
        ...PERSISTED_SLICE,
        globalStreamingEnabled: true,
        operatingModeIndicator: true,
        manuallyDisabled: false,
        nightVision: false,
        thirdPartyCameraActive: false,
        motionEnabled: false,
      })

      expect(changes.map(({ field }) => field)).toEqual(order)
      expect(changes.at(-1)).toEqual({ field: 'motionEnabled', value: false, reason: 'restore' })

      changes.length = 0
      policy.reset()

      expect(changes.map(({ field }) => field)).toEqual(order)
      expect(changes.at(-1)).toEqual({ field: 'motionEnabled', value: true, reason: 'reset' })
    })

    it('carries a restored motion enabled untouched without the global service, and serializes a slice without it as before', () => {
      const { policy } = camera(false)
      const slice: OperatingModeState = {
        ...PERSISTED_SLICE,
        motionEnabled: false,
      }

      policy.restore(slice)

      expect(policy.serialize()).toEqual(slice)

      policy.restore(PERSISTED_SLICE)

      expect(policy.serialize()).toEqual(PERSISTED_SLICE)
      expect(Object.keys(policy.serialize()!)).toEqual(Object.keys(PERSISTED_SLICE))
    })

    it('drops a motion enabled the plugin removes, reading the default, and binds one it adds again', async () => {
      const { policy, changes } = camera()
      const motionSensor = new Service.MotionSensor('', '')
      policy.bindMotionSensor(motionSensor)
      const removed = motionSensor.getCharacteristic(Characteristic.MotionEnabled)
      removed.updateValue(false)

      expect(policy.motionEnabled).toBe(false)

      motionSensor.removeCharacteristic(removed)

      expect(policy.motionEnabled).toBe(true)

      changes.length = 0
      const added = motionSensor.getCharacteristic(Characteristic.MotionEnabled)
      await added.handleSetRequest(true, HUB)

      expect(changes).toEqual([
        { field: 'motionEnabled', value: true, reason: 'write' },
      ])
      expect(policy.motionEnabled).toBe(true)
    })
  })
})
