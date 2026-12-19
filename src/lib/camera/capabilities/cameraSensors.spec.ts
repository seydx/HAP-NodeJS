import type { CameraCapabilitiesPayload, ContributingSensorsPayload, SensorConfiguration } from './cameraSensors.js'

import { Buffer } from 'node:buffer'

import { describe, expect, it } from 'vitest'

import {
  CameraSensorIntent,
  CameraSensorType,
  decodeCameraCapabilities,
  decodeContributingSensors,
  encodeCameraCapabilities,
  encodeContributingSensors,
  sensorUUIDValue,
} from './cameraSensors.js'
import { CameraVideoQuality } from './streamTiers.js'

// The golden vectors are computed from the spec's tables by an independent TLV8 writer, every integer little-endian at its table width.
const SENSOR_1 = '0a1b2c3d-4e5f-4061-8293-a4b5c6d7e8f9'
const SENSOR_2 = 'f0e1d2c3-b4a5-4697-8879-6a5b4c3d2e1f'

function capabilityIdentifier(n: number): string {
  return `c000000${n}-0000-4000-8000-00000000000${n}`
}

const S1: SensorConfiguration = {
  sensorDimensions: { width: 3840, height: 2160 },
  sensorUUID: SENSOR_1,
  sensorType: CameraSensorType.PRIMARY,
  sensorIntent: CameraSensorIntent.MAIN,
  videoStreamCapabilities: [
    {
      identifier: capabilityIdentifier(1),
      videoQuality: CameraVideoQuality.HIGH,
      width: 3840,
      height: 2160,
      framesPerSecond: 30,
      averageBitRate: 4500,
      peakBitRate: 5000,
    },
    {
      identifier: capabilityIdentifier(2),
      videoQuality: CameraVideoQuality.MEDIUM,
      width: 1920,
      height: 1080,
      framesPerSecond: 30,
      averageBitRate: 1700,
      peakBitRate: 1800,
    },
    {
      identifier: capabilityIdentifier(3),
      videoQuality: CameraVideoQuality.LOW,
      width: 640,
      height: 360,
      framesPerSecond: 15,
      averageBitRate: 180,
      peakBitRate: 190,
    },
  ],
}

const S2: SensorConfiguration = {
  sensorDimensions: { width: 1600, height: 1200 },
  sensorUUID: SENSOR_2,
  sensorType: CameraSensorType.GENERIC,
  sensorIntent: CameraSensorIntent.PACKAGE,
  videoStreamCapabilities: [
    {
      identifier: capabilityIdentifier(4),
      videoQuality: CameraVideoQuality.HIGH,
      width: 1600,
      height: 1200,
      framesPerSecond: 30,
      averageBitRate: 1700,
      peakBitRate: 1800,
    },
    {
      identifier: capabilityIdentifier(5),
      videoQuality: CameraVideoQuality.MEDIUM,
      width: 1440,
      height: 1080,
      framesPerSecond: 30,
      averageBitRate: 768,
      peakBitRate: 800,
    },
    {
      identifier: capabilityIdentifier(6),
      videoQuality: CameraVideoQuality.LOW,
      width: 480,
      height: 360,
      framesPerSecond: 15,
      averageBitRate: 180,
      peakBitRate: 190,
    },
  ],
}

const CAMERA_CAPABILITIES_ONE_SENSOR: CameraCapabilitiesPayload = {
  version: 1,
  cameraSensors: [S1],
}
const CAMERA_CAPABILITIES_ONE_SENSOR_HEX = '01010102b201b001080102000f0202700802100a1b2c3d4e5f40618293a4b5c6d7e8f9030101040101052c0110c000000100004000800000'
  + '00000000010201020302000f0402700805011e0604941100000704881300000000052c0110c0000002000040008000000000000002020103'
  + '030280070402380405011e0604a40600000704080700000000052c0110c00000030000400080000000000000030201040302800204026801'
  + '05010f0604b40000000704be000000'

// The Camera Sensors item is longer than 255 bytes, and it fragments.
const CAMERA_CAPABILITIES_TWO_SENSORS: CameraCapabilitiesPayload = {
  version: 1,
  cameraSensors: [S1, S2],
}
const CAMERA_CAPABILITIES_TWO_SENSORS_HEX = '01010102ff01b001080102000f0202700802100a1b2c3d4e5f40618293a4b5c6d7e8f9030101040101052c0110c000000100004000800000'
  + '00000000010201020302000f0402700805011e0604941100000704881300000000052c0110c0000002000040008000000000000002020103'
  + '030280070402380405011e0604a40600000704080700000000052c0110c00000030000400080000000000000030201040302800204026801'
  + '05010f0604b40000000704be000000000001b00108010240060202b0040210f0e1d2c3b4a5469788796a5b4c3d2e1f0301ff040102052c01'
  + '10c0000004000040008000000000000004020102030240060402b00405011e0604a406000267000704080700000000052c0110c000000500'
  + '00400080000000000000050201030302a0050402380405011e0604000300000704200300000000052c0110c0000006000040008000000000'
  + '0000060201040302e0010402680105010f0604b40000000704be000000'

// A value listing no sensors, its Camera Sensors item of zero length.
const CAMERA_CAPABILITIES_NO_SENSORS: CameraCapabilitiesPayload = {
  version: 1,
  cameraSensors: [],
}
const CAMERA_CAPABILITIES_NO_SENSORS_HEX = '0101010200'

const CONTRIBUTING_SENSORS: ContributingSensorsPayload = {
  sensorList: [
    { sensorUUID: SENSOR_1 },
    { sensorUUID: SENSOR_2 },
  ],
}
const CONTRIBUTING_SENSORS_HEX = '011201100a1b2c3d4e5f40618293a4b5c6d7e8f9000001120110f0e1d2c3b4a5469788796a5b4c3d2e1f'

const CONTRIBUTING_SENSORS_EMPTY: ContributingSensorsPayload = { sensorList: [] }
const CONTRIBUTING_SENSORS_EMPTY_HEX = '0100'

// The one-sensor value with the sensor dimensions' Width one byte long, every enclosing length recomputed.
const ONE_BYTE_SENSOR_WIDTH_CAPABILITIES_HEX = '01010102b101af01070101000202700802100a1b2c3d4e5f40618293a4b5c6d7e8f9030101040101052c0110c00000010000400080000000'
  + '000000010201020302000f0402700805011e0604941100000704881300000000052c0110c000000200004000800000000000000202010303'
  + '0280070402380405011e0604a40600000704080700000000052c0110c0000003000040008000000000000003020104030280020402680105'
  + '010f0604b40000000704be000000'

describe('camera sensors', () => {
  it('encodes and decodes camera capabilities with one sensor', () => {
    const value = Buffer.from(CAMERA_CAPABILITIES_ONE_SENSOR_HEX, 'hex').toString('base64')

    expect(Buffer.from(encodeCameraCapabilities(CAMERA_CAPABILITIES_ONE_SENSOR), 'base64').toString('hex')).toBe(CAMERA_CAPABILITIES_ONE_SENSOR_HEX)
    expect(decodeCameraCapabilities(value)).toEqual(CAMERA_CAPABILITIES_ONE_SENSOR)
  })

  it('encodes and decodes camera capabilities with two sensors, their camera sensors item fragmenting', () => {
    const value = Buffer.from(CAMERA_CAPABILITIES_TWO_SENSORS_HEX, 'hex').toString('base64')

    expect(Buffer.from(encodeCameraCapabilities(CAMERA_CAPABILITIES_TWO_SENSORS), 'base64').toString('hex')).toBe(CAMERA_CAPABILITIES_TWO_SENSORS_HEX)
    expect(decodeCameraCapabilities(value)).toEqual(CAMERA_CAPABILITIES_TWO_SENSORS)
  })

  it('encodes and decodes camera capabilities listing no sensors, their camera sensors item of zero length', () => {
    const value = Buffer.from(CAMERA_CAPABILITIES_NO_SENSORS_HEX, 'hex').toString('base64')

    expect(Buffer.from(encodeCameraCapabilities(CAMERA_CAPABILITIES_NO_SENSORS), 'base64').toString('hex')).toBe(CAMERA_CAPABILITIES_NO_SENSORS_HEX)
    expect(decodeCameraCapabilities(value)).toEqual(CAMERA_CAPABILITIES_NO_SENSORS)
  })

  it('encodes and decodes contributing sensors', () => {
    const value = Buffer.from(CONTRIBUTING_SENSORS_HEX, 'hex').toString('base64')

    expect(Buffer.from(encodeContributingSensors(CONTRIBUTING_SENSORS), 'base64').toString('hex')).toBe(CONTRIBUTING_SENSORS_HEX)
    expect(decodeContributingSensors(value)).toEqual(CONTRIBUTING_SENSORS)
  })

  it('encodes and decodes an empty contributing sensors list', () => {
    const value = Buffer.from(CONTRIBUTING_SENSORS_EMPTY_HEX, 'hex').toString('base64')

    expect(Buffer.from(encodeContributingSensors(CONTRIBUTING_SENSORS_EMPTY), 'base64').toString('hex')).toBe(CONTRIBUTING_SENSORS_EMPTY_HEX)
    expect(decodeContributingSensors(value)).toEqual(CONTRIBUTING_SENSORS_EMPTY)
  })

  it('ignores an unknown tag', () => {
    const value = Buffer.from(`${CAMERA_CAPABILITIES_ONE_SENSOR_HEX}ff0100`, 'hex').toString('base64')

    expect(decodeCameraCapabilities(value)).toEqual(CAMERA_CAPABILITIES_ONE_SENSOR)
  })

  it('refuses a value without its version, naming the field', () => {
    const value = Buffer.from(CAMERA_CAPABILITIES_ONE_SENSOR_HEX.replace(/^010101/, ''), 'hex').toString('base64')

    expect(() => decodeCameraCapabilities(value)).toThrow('The Version field is missing.')
  })

  it('decodes a sensor whose width is one byte long', () => {
    const value = Buffer.from(ONE_BYTE_SENSOR_WIDTH_CAPABILITIES_HEX, 'hex').toString('base64')

    expect(decodeCameraCapabilities(value)).toEqual({
      version: 1,
      cameraSensors: [
        {
          ...S1,
          sensorDimensions: { width: 0, height: 2160 },
        },
      ],
    })
  })

  it('refuses a sensor width three bytes long, naming the field', () => {
    const value = Buffer.from(CAMERA_CAPABILITIES_ONE_SENSOR_HEX.replace('02b201b001080102000f', '02b301b101090103000f00'), 'hex').toString('base64')

    expect(() => decodeCameraCapabilities(value)).toThrow(RangeError)
    expect(() => decodeCameraCapabilities(value)).toThrow('The Width field is 3 bytes long, but its format takes at most 2 bytes.')
  })

  it('encodes a sensor uuid value from the uuid in either case', () => {
    expect(sensorUUIDValue('a1b2c3d4-0000-4000-8000-000000000001')).toBe('obLD1AAAQACAAAAAAAAAAQ==')
    expect(sensorUUIDValue('A1B2C3D4-0000-4000-8000-000000000001')).toBe('obLD1AAAQACAAAAAAAAAAQ==')
  })
})
