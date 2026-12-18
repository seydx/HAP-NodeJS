import type { WithUUID } from '../../types.js'
import type { CharacteristicProps } from '../Characteristic.js'

import { describe, expect, it, vi } from 'vitest'

import { buildEmitterConnection } from '../../test-utils/connectionFixtures.js'
import { Access, Characteristic, CharacteristicEventTypes, Formats, Perms } from '../Characteristic.js'
import { Service } from '../Service.js'
import * as definitions from './index.js'

/*
 * The camera definitions held to Apple's HomeKit Secure Video open source compatibility guide and Apple's released HomeKit metadata. Each characteristic and
 * service row is transcribed from the specification's tables, and follows the released metadata where the metadata differs from them. The Camera Recording
 * Management row keeps the characteristics the corpus is committed with, and the R17 characteristics the services reuse are held to the UUIDs the corpus
 * already defines them with. Nothing is read from the generator or its configuration: a regeneration that drifts from the specification, the metadata or
 * the committed corpus fails here.
 */

interface CharacteristicRow {
  displayName: string
  type: WithUUID<new () => Characteristic>
  UUID: string
  format: Formats
  perms: Perms[]
  adminOnlyAccess?: Access[]
  transient?: boolean
  sensitive?: boolean
  minValue?: number
  maxValue?: number
  minStep?: number
}

interface ServiceRow {
  name: string
  type: WithUUID<new () => Service>
  UUID: string
  required: string[]
  optional: string[]
}

// Section 3: each characteristic the specification defines, its display name the title with every word capitalized.
const CAMERA_CHARACTERISTICS: CharacteristicRow[] = [
  {
    displayName: 'Sensor UUID',
    type: Characteristic.SensorUUID,
    UUID: '0000805B-0000-1000-8000-0026BB765291',
    format: Formats.DATA,
    perms: [Perms.PAIRED_READ],
  },
  {
    displayName: 'Motion Enabled',
    type: Characteristic.MotionEnabled,
    UUID: '00008087-0000-1000-8000-0026BB765291',
    format: Formats.BOOL,
    perms: [
      Perms.PAIRED_READ,
      Perms.PAIRED_WRITE,
      Perms.NOTIFY,
      Perms.TIMED_WRITE,
    ],
    adminOnlyAccess: [Access.WRITE],
  },
  {
    displayName: 'Supported Video Stream Tiers',
    type: Characteristic.SupportedVideoStreamTiers,
    UUID: '00008043-0000-1000-8000-0026BB765291',
    format: Formats.TLV8,
    perms: [Perms.PAIRED_READ, Perms.NOTIFY],
  },
  {
    displayName: 'Supported Audio Stream Tiers',
    type: Characteristic.SupportedAudioStreamTiers,
    UUID: '00008044-0000-1000-8000-0026BB765291',
    format: Formats.TLV8,
    perms: [Perms.PAIRED_READ, Perms.NOTIFY],
  },
  {
    displayName: 'Camera Capabilities',
    type: Characteristic.CameraCapabilitiesData,
    UUID: '00008011-0000-1000-8000-0026BB765291',
    format: Formats.TLV8,
    perms: [Perms.PAIRED_READ],
  },
  {
    displayName: 'Contributing Sensors',
    type: Characteristic.ContributingSensors,
    UUID: '00008086-0000-1000-8000-0026BB765291',
    format: Formats.TLV8,
    perms: [Perms.PAIRED_READ, Perms.NOTIFY],
  },
  {
    displayName: 'Camera Key',
    type: Characteristic.CameraKey,
    UUID: '00008051-0000-1000-8000-0026BB765291',
    format: Formats.TLV8,
    perms: [Perms.PAIRED_WRITE, Perms.TIMED_WRITE],
    adminOnlyAccess: [Access.WRITE],
    transient: true,
    sensitive: true,
  },
  {
    displayName: 'Camera Key ID',
    type: Characteristic.CameraKeyID,
    UUID: '00008052-0000-1000-8000-0026BB765291',
    format: Formats.TLV8,
    perms: [Perms.PAIRED_READ, Perms.NOTIFY],
  },
  {
    displayName: 'Buffer Upload Command',
    type: Characteristic.BufferUploadCommand,
    UUID: '00008013-0000-1000-8000-0026BB765291',
    format: Formats.TLV8,
    perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
    adminOnlyAccess: [Access.WRITE],
    transient: true,
  },
  {
    displayName: 'Buffer Activity Command',
    type: Characteristic.BufferActivityCommand,
    UUID: '00008017-0000-1000-8000-0026BB765291',
    format: Formats.TLV8,
    perms: [Perms.PAIRED_WRITE],
    adminOnlyAccess: [Access.WRITE],
    transient: true,
  },
  {
    displayName: 'Buffer Event Command',
    type: Characteristic.BufferEventCommand,
    UUID: '00008014-0000-1000-8000-0026BB765291',
    format: Formats.TLV8,
    perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
    adminOnlyAccess: [Access.WRITE],
    transient: true,
  },
  {
    displayName: 'Buffer Event Sequence Number',
    type: Characteristic.BufferEventSequenceNumber,
    UUID: '00008015-0000-1000-8000-0026BB765291',
    format: Formats.UINT32,
    perms: [Perms.PAIRED_READ, Perms.NOTIFY],
    minValue: 0,
    maxValue: 4294967295,
    minStep: 1,
  },
  {
    displayName: 'Camera Recording Publishing Point',
    type: Characteristic.CameraRecordingPublishingPoint,
    UUID: '00008016-0000-1000-8000-0026BB765291',
    format: Formats.TLV8,
    perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
    adminOnlyAccess: [Access.READ, Access.WRITE],
    transient: true,
    sensitive: true,
  },
  {
    displayName: 'Camera Zones',
    type: Characteristic.CameraZones,
    UUID: '00008022-0000-1000-8000-0026BB765291',
    format: Formats.TLV8,
    perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.NOTIFY],
    adminOnlyAccess: [Access.WRITE],
  },
  {
    displayName: 'Streaming Enabled',
    type: Characteristic.StreamingEnabled,
    UUID: '00008041-0000-1000-8000-0026BB765291',
    format: Formats.BOOL,
    perms: [
      Perms.PAIRED_READ,
      Perms.PAIRED_WRITE,
      Perms.NOTIFY,
      Perms.TIMED_WRITE,
    ],
    adminOnlyAccess: [Access.WRITE],
  },
  {
    displayName: 'RTP Streaming Control',
    type: Characteristic.RTPStreamingControl,
    UUID: '00008045-0000-1000-8000-0026BB765291',
    format: Formats.TLV8,
    perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
    transient: true,
  },
  {
    displayName: 'WebRTC Solicit Offer',
    type: Characteristic.WebRTCSolicitOffer,
    UUID: '00008053-0000-1000-8000-0026BB765291',
    format: Formats.TLV8,
    perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
    transient: true,
    sensitive: true,
  },
  {
    displayName: 'WebRTC Provide Answer',
    type: Characteristic.WebRTCProvideAnswer,
    UUID: '00008054-0000-1000-8000-0026BB765291',
    format: Formats.TLV8,
    perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
    transient: true,
  },
  {
    displayName: 'WebRTC Streaming Control',
    type: Characteristic.WebRTCStreamingControl,
    UUID: '00008056-0000-1000-8000-0026BB765291',
    format: Formats.TLV8,
    perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
    transient: true,
  },
  {
    displayName: 'WebRTC Number Of Active Sessions',
    type: Characteristic.WebRTCNumberOfActiveSessions,
    UUID: '00008057-0000-1000-8000-0026BB765291',
    format: Formats.UINT8,
    perms: [Perms.PAIRED_READ, Perms.NOTIFY],
    minValue: 0,
    maxValue: 255,
    minStep: 1,
  },
  {
    displayName: 'WebRTC Reoffer',
    type: Characteristic.WebRTCReoffer,
    UUID: '00008058-0000-1000-8000-0026BB765291',
    format: Formats.TLV8,
    perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
    transient: true,
    sensitive: true,
  },
  {
    displayName: 'WebRTC Update Session',
    type: Characteristic.WebRTCUpdateSession,
    UUID: '0000805C-0000-1000-8000-0026BB765291',
    format: Formats.TLV8,
    perms: [Perms.PAIRED_WRITE, Perms.PAIRED_READ, Perms.WRITE_RESPONSE],
    transient: true,
    sensitive: true,
  },
  {
    displayName: 'WebRTC Supported Video Stream Tiers',
    type: Characteristic.WebRTCSupportedVideoStreamTiers,
    UUID: '00008059-0000-1000-8000-0026BB765291',
    format: Formats.TLV8,
    perms: [Perms.PAIRED_READ, Perms.NOTIFY],
  },
  {
    displayName: 'WebRTC Supported Audio Stream Tiers',
    type: Characteristic.WebRTCSupportedAudioStreamTiers,
    UUID: '0000805A-0000-1000-8000-0026BB765291',
    format: Formats.TLV8,
    perms: [Perms.PAIRED_READ, Perms.NOTIFY],
  },
  {
    displayName: 'Camera Client CSR',
    type: Characteristic.CameraClientCSR,
    UUID: '00008081-0000-1000-8000-0026BB765291',
    format: Formats.TLV8,
    perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.WRITE_RESPONSE],
    adminOnlyAccess: [Access.WRITE],
    transient: true,
  },
  {
    displayName: 'Camera Client Certificate',
    type: Characteristic.CameraClientCertificate,
    UUID: '00008082-0000-1000-8000-0026BB765291',
    format: Formats.TLV8,
    perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.TIMED_WRITE],
    adminOnlyAccess: [Access.READ, Access.WRITE],
    transient: true,
    sensitive: true,
  },
  {
    displayName: 'Camera Client Certificate Status',
    type: Characteristic.CameraClientCertificateStatus,
    UUID: '00008083-0000-1000-8000-0026BB765291',
    format: Formats.TLV8,
    perms: [Perms.PAIRED_READ, Perms.NOTIFY],
  },
]

// Section 5: the R17 characteristics the services reuse, by the UUIDs the corpus already defines them with, beside the ones the committed Motion
// Sensor and Camera Recording Management services list.
const EXISTING_CHARACTERISTIC_UUIDS: Record<string, string> = {
  'Active': '000000B0-0000-1000-8000-0026BB765291',
  'Camera Operating Mode Indicator': '0000021D-0000-1000-8000-0026BB765291',
  'HomeKit Camera Active': '0000021B-0000-1000-8000-0026BB765291',
  'Manually Disabled': '00000227-0000-1000-8000-0026BB765291',
  'Motion Detected': '00000022-0000-1000-8000-0026BB765291',
  'Name': '00000023-0000-1000-8000-0026BB765291',
  'Night Vision': '0000011B-0000-1000-8000-0026BB765291',
  'Operating State Response': '00000232-0000-1000-8000-0026BB765291',
  'Recording Audio Active': '00000226-0000-1000-8000-0026BB765291',
  'Selected Camera Recording Configuration': '00000209-0000-1000-8000-0026BB765291',
  'Setup Endpoints': '00000118-0000-1000-8000-0026BB765291',
  'Status Active': '00000075-0000-1000-8000-0026BB765291',
  'Status Fault': '00000077-0000-1000-8000-0026BB765291',
  'Status Low Battery': '00000079-0000-1000-8000-0026BB765291',
  'Status Tampered': '0000007A-0000-1000-8000-0026BB765291',
  'Supported Audio Recording Configuration': '00000207-0000-1000-8000-0026BB765291',
  'Supported Camera Recording Configuration': '00000205-0000-1000-8000-0026BB765291',
  'Supported RTP Configuration': '00000116-0000-1000-8000-0026BB765291',
  'Supported Video Recording Configuration': '00000206-0000-1000-8000-0026BB765291',
  'Third Party Camera Active': '0000021C-0000-1000-8000-0026BB765291',
  'Third Party Camera In Use': '00000277-0000-1000-8000-0026BB765291',
  'Version': '00000037-0000-1000-8000-0026BB765291',
}

const CHARACTERISTIC_UUIDS: Record<string, string> = {
  ...EXISTING_CHARACTERISTIC_UUIDS,
  ...Object.fromEntries(CAMERA_CHARACTERISTICS.map(row => [row.displayName, row.UUID])),
}

// Section 2: each service the specification defines, and the Motion Sensor it extends, its characteristics listed by their titles.
const CAMERA_SERVICES: ServiceRow[] = [
  {
    name: 'Camera Capabilities',
    type: Service.CameraCapabilities,
    UUID: '00008010-0000-1000-8000-0026BB765291',
    required: ['Version', 'Camera Capabilities'],
    optional: ['Manually Disabled'],
  },
  {
    name: 'Camera Global Operating Mode',
    type: Service.CameraGlobalOperatingMode,
    UUID: '00008032-0000-1000-8000-0026BB765291',
    required: ['HomeKit Camera Active', 'Streaming Enabled', 'Camera Operating Mode Indicator'],
    optional: [
      'Manually Disabled',
      'Night Vision',
      'Operating State Response',
      'Third Party Camera Active',
      'Third Party Camera In Use',
    ],
  },
  {
    name: 'Motion Sensor',
    type: Service.MotionSensor,
    UUID: '00000085-0000-1000-8000-0026BB765291',
    required: ['Motion Detected'],
    optional: [
      'Name',
      'Status Active',
      'Status Fault',
      'Status Tampered',
      'Status Low Battery',
      'Contributing Sensors',
      'Motion Enabled',
    ],
  },
  {
    name: 'Camera Motion Zones',
    type: Service.CameraMotionZones,
    UUID: '00008021-0000-1000-8000-0026BB765291',
    required: [
      'Version',
      'Active',
      'Camera Zones',
      'Sensor UUID',
    ],
    optional: [],
  },
  {
    name: 'Camera Buffer Management',
    type: Service.CameraBufferManagement,
    UUID: '00008000-0000-1000-8000-0026BB765291',
    required: [
      'Buffer Upload Command',
      'Buffer Activity Command',
      'Buffer Event Command',
      'Buffer Event Sequence Number',
      'Camera Recording Publishing Point',
    ],
    optional: [],
  },
  {
    name: 'Camera Multi-Tier RTP Stream Management',
    type: Service.CameraMultiTierRTPStreamManagement,
    UUID: '00008031-0000-1000-8000-0026BB765291',
    required: [
      'Streaming Enabled',
      'Status Active',
      'Supported Video Stream Tiers',
      'Supported Audio Stream Tiers',
      'Supported RTP Configuration',
      'Setup Endpoints',
      'RTP Streaming Control',
      'Sensor UUID',
    ],
    optional: [],
  },
  {
    name: 'Camera WebRTC Stream Management',
    type: Service.CameraWebRTCStreamManagement,
    UUID: '00008033-0000-1000-8000-0026BB765291',
    required: [
      'WebRTC Solicit Offer',
      'WebRTC Provide Answer',
      'WebRTC Streaming Control',
      'WebRTC Number Of Active Sessions',
      'WebRTC Reoffer',
      'WebRTC Update Session',
      'WebRTC Supported Video Stream Tiers',
      'WebRTC Supported Audio Stream Tiers',
      'Streaming Enabled',
      'Sensor UUID',
    ],
    optional: [],
  },
  // Section 2.8 makes Recording Audio Active required; the service keeps the characteristics it is committed with, Recording Audio Active optional.
  {
    name: 'Camera Recording Management',
    type: Service.CameraRecordingManagement,
    UUID: '00000204-0000-1000-8000-0026BB765291',
    required: ['Active'],
    optional: [
      'Recording Audio Active',
      'Selected Camera Recording Configuration',
      'Supported Audio Recording Configuration',
      'Supported Camera Recording Configuration',
      'Supported Video Recording Configuration',
    ],
  },
  {
    name: 'Camera Key Management',
    type: Service.CameraKeyManagement,
    UUID: '00008050-0000-1000-8000-0026BB765291',
    required: ['Camera Key', 'Camera Key ID'],
    optional: [],
  },
  {
    name: 'Camera Client Certificate Management',
    type: Service.CameraClientCertificateManagement,
    UUID: '00008080-0000-1000-8000-0026BB765291',
    required: ['Camera Client CSR', 'Camera Client Certificate', 'Camera Client Certificate Status'],
    optional: [],
  },
]

// Every class-valued static a namespace carries under its own class name, as class name to UUID; a deprecated alias carries another class's name.
function definitionsOf(namespace: object, base: abstract new (...args: never[]) => unknown): Map<string, string> {
  const definitions = new Map<string, string>()
  for (const [key, value] of Object.entries(namespace)) {
    if (typeof value === 'function' && value.name === key && value.prototype instanceof base) {
      definitions.set(key, value.UUID)
    }
  }
  return definitions
}

// The class names that share a UUID, one sorted group per shared UUID.
function sharedUUIDs(definitions: Map<string, string>): string[][] {
  const namesByUUID = new Map<string, string[]>()
  for (const [name, uuid] of definitions) {
    const names = namesByUUID.get(uuid) ?? []
    names.push(name)
    namesByUUID.set(uuid, names)
  }
  return Array.from(namesByUUID.values()).filter(names => names.length > 1).map(names => names.sort())
}

describe('definitionsConformance', () => {
  describe('camera characteristics', () => {
    it.each(CAMERA_CHARACTERISTICS)('$displayName', (row) => {
      const characteristic = new row.type()

      expect(row.type.UUID).toBe(row.UUID)
      expect(characteristic.displayName).toBe(row.displayName)
      expect(characteristic.props.format).toBe(row.format)
      expect(new Set(characteristic.props.perms)).toEqual(new Set(row.perms))
      expect(characteristic.props.adminOnlyAccess).toEqual(row.adminOnlyAccess)
      expect(characteristic.props.transient).toBe(row.transient)
      expect(characteristic.props.sensitive).toBe(row.sensitive)
      expect(characteristic.props.minValue).toBe(row.minValue)
      expect(characteristic.props.maxValue).toBe(row.maxValue)
      expect(characteristic.props.minStep).toBe(row.minStep)
    })
  })

  describe('characteristic flags', () => {
    // The class name of each characteristic the definitions export whose props pass the test. The set is read across the whole corpus.
    function named(test: (props: CharacteristicProps) => boolean | undefined): string[] {
      return Object.entries(definitions)
        .filter(([, value]) => value.prototype instanceof Characteristic && test(new (value as new () => Characteristic)().props))
        .map(([name]) => name)
        .sort()
    }

    it('marks exactly the write response characteristics answered for the writer alone, Setup Endpoints, Buffer Activity Command, Camera Key, Camera Client '
      + 'Certificate and Camera Recording Publishing Point transient', () => {
      expect(named(props => props.transient)).toEqual([
        'AccessCodeControlPoint',
        'BufferActivityCommand',
        'BufferEventCommand',
        'BufferUploadCommand',
        'CameraClientCSR',
        'CameraClientCertificate',
        'CameraKey',
        'CameraRecordingPublishingPoint',
        'CryptoHash',
        'NFCAccessControlPoint',
        'NetworkAccessViolationControl',
        'NetworkClientProfileControl',
        'NetworkClientStatusControl',
        'RTPStreamingControl',
        'SetupDataStreamTransport',
        'SetupEndpoints',
        'SetupTransferTransport',
        'WebRTCProvideAnswer',
        'WebRTCReoffer',
        'WebRTCSolicitOffer',
        'WebRTCStreamingControl',
        'WebRTCUpdateSession',
      ])
    })

    it('marks exactly the types Apple\'s metadata marks admin-only, Button Event and Target Control List admin-only', () => {
      expect(named(props => props.adminOnlyAccess !== undefined)).toEqual([
        'BufferActivityCommand',
        'BufferEventCommand',
        'BufferUploadCommand',
        'ButtonEvent',
        'CameraClientCSR',
        'CameraClientCertificate',
        'CameraKey',
        'CameraOperatingModeIndicator',
        'CameraRecordingPublishingPoint',
        'CameraZones',
        'Dewarp',
        'EventSnapshotsActive',
        'FirmwareUpdateEnabled',
        'HomeKitCameraActive',
        'ManuallyDisabled',
        'MotionEnabled',
        'PeriodicSnapshotsActive',
        'ProximityControlEnabled',
        'RecordingAudioActive',
        'StreamingEnabled',
        'TargetControlList',
      ])
    })

    it('marks exactly the characteristics whose values carry keys or credentials sensitive', () => {
      expect(named(props => props.sensitive)).toEqual([
        'AccessCodeControlPoint',
        'CameraClientCertificate',
        'CameraKey',
        'CameraRecordingPublishingPoint',
        'NFCAccessControlPoint',
        'NetworkClientProfileControl',
        'SetupEndpoints',
        'WebRTCReoffer',
        'WebRTCSolicitOffer',
        'WebRTCUpdateSession',
      ])
    })

    // Characteristic Value Transition Control and Target Control List answer a read with the accessory's own state, and the rest have no published definition
    // of what a read answers, which is why each of them keeps its value for a read.
    it('leaves the transient flag off exactly the write response characteristics whose reads answer state or have no published definition', () => {
      expect(named(props => props.perms.includes(Perms.WRITE_RESPONSE) && !props.transient)).toEqual([
        'AVCStreamNegotiation',
        'AVCStreamingControl',
        'AVCViewerRegistration',
        'CharacteristicValueTransitionControl',
        'DataStreamHAPTransport',
        'SelectedSleepConfiguration',
        'TargetControlList',
        'WiFiConfigurationControl',
      ])
    })

    // A paired controller's write and the answer a set handler gives it reach that writer alone: neither becomes the value, a change event or the accessory
    // cache's entry, and a write no handler takes stores nothing. Where the class has a read, the writer's read answers its own answer and another connection's
    // read answers the default.
    it.each([
      {
        reads: [],
        type: Characteristic.CryptoHash,
      },
      {
        reads: ['AQEB', ''],
        type: Characteristic.NetworkAccessViolationControl,
      },
      {
        reads: ['AQEB', ''],
        type: Characteristic.NetworkClientProfileControl,
      },
      {
        reads: ['AQEB', ''],
        type: Characteristic.NetworkClientStatusControl,
      },
      {
        reads: [],
        type: Characteristic.SetupTransferTransport,
      },
    ])('keeps a write to $type.name and its answer for the writer alone', async ({ reads, type }) => {
      const characteristic = new type()
      const writer = buildEmitterConnection()
      const change = vi.fn()
      characteristic.on(CharacteristicEventTypes.CHANGE, change)

      await expect(characteristic.handleSetRequest('AQEC', writer)).resolves.toBeUndefined()
      expect(characteristic.value).toBe('')

      characteristic.onSet(() => 'AQEB')

      await expect(characteristic.handleSetRequest('AQEC', writer)).resolves.toBe('AQEB')
      expect(characteristic.value).toBe('')
      expect(Characteristic.serialize(characteristic).value).toBeNull()
      expect(change).not.toHaveBeenCalled()
      expect(characteristic.props.perms.includes(Perms.PAIRED_READ)
        ? [await characteristic.handleGetRequest(writer), await characteristic.handleGetRequest(buildEmitterConnection())]
        : []).toEqual(reads)
    })
  })

  describe('camera services', () => {
    it.each(CAMERA_SERVICES)('$name', (row) => {
      const service = new row.type()

      expect(row.type.UUID).toBe(row.UUID)
      expect(new Set(service.characteristics.map(characteristic => characteristic.UUID)))
        .toEqual(new Set(row.required.map(title => CHARACTERISTIC_UUIDS[title])))
      expect(new Set(service.optionalCharacteristics.map(characteristic => characteristic.UUID)))
        .toEqual(new Set(row.optional.map(title => CHARACTERISTIC_UUIDS[title])))
    })
  })

  describe('class namespaces', () => {
    it('gives the Camera Capabilities service and characteristic their own class names', () => {
      expect(Service.CameraCapabilities.UUID).toBe('00008010-0000-1000-8000-0026BB765291')
      expect(Characteristic.CameraCapabilitiesData.UUID).toBe('00008011-0000-1000-8000-0026BB765291')
      expect(new Characteristic.CameraCapabilitiesData().displayName).toBe('Camera Capabilities')
    })

    it('defines no characteristic UUID twice', () => {
      const characteristics = definitionsOf(Characteristic, Characteristic)

      expect(characteristics.get('CameraCapabilitiesData')).toBe('00008011-0000-1000-8000-0026BB765291')
      expect(sharedUUIDs(characteristics)).toEqual([])
    })

    it('shares a service UUID only between Speaker and TelevisionSpeaker', () => {
      expect(sharedUUIDs(definitionsOf(Service, Service))).toEqual([
        ['Speaker', 'TelevisionSpeaker'],
      ])
    })

    it('uses no class name in both namespaces', () => {
      const services = definitionsOf(Service, Service)
      const characteristics = definitionsOf(Characteristic, Characteristic)

      expect(services.get('CameraCapabilities')).toBe('00008010-0000-1000-8000-0026BB765291')
      expect(Array.from(characteristics.keys()).filter(name => services.has(name))).toEqual([])
    })

    it('walks every class the definitions export, and declares no static without one', () => {
      const exported = (base: abstract new (...args: never[]) => unknown): string[] => Object.entries(definitions)
        .filter(([, value]) => value.prototype instanceof base)
        .map(([name]) => name)
        .sort()

      expect(Array.from(definitionsOf(Characteristic, Characteristic).keys()).sort()).toEqual(exported(Characteristic))
      expect(Array.from(definitionsOf(Service, Service).keys()).sort()).toEqual(exported(Service))
      // A declared static compiles to a class field holding undefined until its definition assigns it, which means an undefined entry is a static with no class.
      expect(Object.entries(Characteristic).filter(([, value]) => value === undefined).map(([name]) => name)).toEqual([])
      expect(Object.entries(Service).filter(([, value]) => value === undefined).map(([name]) => name)).toEqual([])
    })
  })
})
