import type { CameraVideoQuality } from './streamTiers.js'

import { Buffer } from 'node:buffer'

import { encode } from '../../util/tlv.js'
import { CAMERA_VIDEO_QUALITY_VALUES } from './streamTiers.js'
import {
  decodeBase64Fields,
  decodeFields,
  listField,
  readEnum,
  readUInt8,
  readUInt16,
  readUInt32,
  readUUID,
  requiredField,
  writeUInt8,
  writeUInt16,
  writeUInt32,
  writeUUID,
} from './tlvFields.js'

const CameraCapabilitiesTypes = {
  VERSION: 0x01,
  CAMERA_SENSORS: 0x02,
} as const

const CameraSensorsTypes = {
  CAMERA_SENSORS: 0x01,
} as const

const SensorConfigurationTypes = {
  SENSOR_DIMENSIONS: 0x01,
  SENSOR_UUID: 0x02,
  SENSOR_TYPE: 0x03,
  SENSOR_INTENT: 0x04,
  VIDEO_STREAM_CAPABILITIES: 0x05,
} as const

const SensorDimensionsTypes = {
  WIDTH: 0x01,
  HEIGHT: 0x02,
} as const

const CameraVideoStreamCapabilitiesTypes = {
  IDENTIFIER: 0x01,
  VIDEO_QUALITY: 0x02,
  WIDTH: 0x03,
  HEIGHT: 0x04,
  FRAMES_PER_SECOND: 0x05,
  AVERAGE_BIT_RATE: 0x06,
  PEAK_BIT_RATE: 0x07,
} as const

const ContributingSensorsTypes = {
  SENSOR_LIST: 0x01,
} as const

const ContributingSensorTypes = {
  SENSOR_UUID: 0x01,
} as const

/**
 * The specification version a camera's Version characteristics carry, beside Camera Capabilities and every other service that names it. A hub reads the
 * Camera Capabilities service with this version as the sign that the camera implements the specification, and a value that lists no video sensors
 * states that the camera has none to offer.
 */
export const CAMERA_SPECIFICATION_VERSION = '17.99'

/**
 * The version of the Camera Capabilities data, the Version field of its value, the one the hubs accept.
 */
export const CAMERA_CAPABILITIES_DATA_VERSION = 1

/**
 * The type of a camera sensor.
 */
export const CameraSensorType = {
  UNKNOWN: 0,
  PRIMARY: 1,
  GENERIC: 255,
} as const

export type CameraSensorType = (typeof CameraSensorType)[keyof typeof CameraSensorType]

const CAMERA_SENSOR_TYPE_VALUES: ReadonlySet<number> = new Set<number>(Object.values(CameraSensorType))

/**
 * What a camera sensor is meant to watch. A plugin reads it through `api.hap`, as in `hap.CameraSensorIntent.MAIN`.
 * @enum
 * @group Camera
 */
export const CameraSensorIntent = {
  UNKNOWN: 0,
  MAIN: 1,
  PACKAGE: 2,
  GENERIC: 255,
} as const

export type CameraSensorIntent = (typeof CameraSensorIntent)[keyof typeof CameraSensorIntent]

/**
 * The values of {@link CameraSensorIntent}, which the options boundary reads as well.
 */
export const CAMERA_SENSOR_INTENT_VALUES: ReadonlySet<number> = new Set<number>(Object.values(CameraSensorIntent))

/**
 * The dimensions of a camera sensor, in pixels of sensor space, whose top-left corner is pixel (0, 0).
 * @group Camera
 */
export interface SensorDimensions {
  /**
   * The width, in pixels.
   */
  width: number
  /**
   * The height, in pixels.
   */
  height: number
}

/**
 * One video configuration a camera sensor supports.
 */
export interface CameraVideoStreamCapabilities {
  /**
   * The UUID identifying this video configuration, an identifier space apart from the stream tiers' uint32 identifiers.
   */
  identifier: string
  /**
   * The configuration's quality class. The spec names no enumeration for this field, which is why it reads the stream tiers' quality classes.
   */
  videoQuality: CameraVideoQuality
  /**
   * The width, in pixels.
   */
  width: number
  /**
   * The height, in pixels.
   */
  height: number
  /**
   * The frame rate, in frames per second.
   */
  framesPerSecond: number
  /**
   * The average bit rate, in kbps.
   */
  averageBitRate: number
  /**
   * The peak bit rate, in kbps.
   */
  peakBitRate: number
}

/**
 * The configuration of one camera sensor.
 */
export interface SensorConfiguration {
  /**
   * The sensor's dimensions.
   */
  sensorDimensions: SensorDimensions
  /**
   * The sensor's UUID.
   */
  sensorUUID: string
  /**
   * The sensor's type. A sensor labelled Primary comes first in the order the camera controller's `cameraCapabilities.videoSensors` option documents.
   */
  sensorType: CameraSensorType
  /**
   * What the sensor is meant to watch.
   */
  sensorIntent: CameraSensorIntent
  /**
   * One entry per video configuration the sensor supports.
   */
  videoStreamCapabilities: CameraVideoStreamCapabilities[]
}

/**
 * The value of Camera Capabilities, which advertises what a camera can do. The spec's Camera Sensors TLV8 holds only its list, which is why the list is carried here
 * directly.
 */
export interface CameraCapabilitiesPayload {
  /**
   * The version of the capabilities data.
   */
  version: number
  /**
   * One entry per camera sensor.
   */
  cameraSensors: SensorConfiguration[]
}

/**
 * One sensor that contributed to the motion currently detected.
 */
export interface ContributingSensor {
  /**
   * The sensor's UUID.
   */
  sensorUUID: string
}

/**
 * The value of Contributing Sensors: the sensors that contributed to the motion currently detected.
 */
export interface ContributingSensorsPayload {
  /**
   * One entry per contributing sensor.
   */
  sensorList: ContributingSensor[]
}

function encodeCameraVideoStreamCapabilities(capabilities: CameraVideoStreamCapabilities): Buffer {
  return encode(
    CameraVideoStreamCapabilitiesTypes.IDENTIFIER, writeUUID(capabilities.identifier, 'Identifier'),
    CameraVideoStreamCapabilitiesTypes.VIDEO_QUALITY, writeUInt8(capabilities.videoQuality),
    CameraVideoStreamCapabilitiesTypes.WIDTH, writeUInt16(capabilities.width),
    CameraVideoStreamCapabilitiesTypes.HEIGHT, writeUInt16(capabilities.height),
    CameraVideoStreamCapabilitiesTypes.FRAMES_PER_SECOND, writeUInt8(capabilities.framesPerSecond),
    CameraVideoStreamCapabilitiesTypes.AVERAGE_BIT_RATE, writeUInt32(capabilities.averageBitRate),
    CameraVideoStreamCapabilitiesTypes.PEAK_BIT_RATE, writeUInt32(capabilities.peakBitRate),
  )
}

function decodeCameraVideoStreamCapabilities(buffer: Buffer): CameraVideoStreamCapabilities {
  const fields = decodeFields(buffer)

  return {
    identifier: readUUID(requiredField(fields, CameraVideoStreamCapabilitiesTypes.IDENTIFIER, 'Identifier')),
    videoQuality: readEnum<CameraVideoQuality>(requiredField(fields, CameraVideoStreamCapabilitiesTypes.VIDEO_QUALITY, 'Video Quality'),
      CAMERA_VIDEO_QUALITY_VALUES),
    width: readUInt16(requiredField(fields, CameraVideoStreamCapabilitiesTypes.WIDTH, 'Width')),
    height: readUInt16(requiredField(fields, CameraVideoStreamCapabilitiesTypes.HEIGHT, 'Height')),
    framesPerSecond: readUInt8(requiredField(fields, CameraVideoStreamCapabilitiesTypes.FRAMES_PER_SECOND, 'Frames Per Second')),
    averageBitRate: readUInt32(requiredField(fields, CameraVideoStreamCapabilitiesTypes.AVERAGE_BIT_RATE, 'Average Bit Rate')),
    peakBitRate: readUInt32(requiredField(fields, CameraVideoStreamCapabilitiesTypes.PEAK_BIT_RATE, 'Peak Bit Rate')),
  }
}

function encodeSensorDimensions(dimensions: SensorDimensions): Buffer {
  return encode(
    SensorDimensionsTypes.WIDTH, writeUInt16(dimensions.width),
    SensorDimensionsTypes.HEIGHT, writeUInt16(dimensions.height),
  )
}

function decodeSensorDimensions(buffer: Buffer): SensorDimensions {
  const fields = decodeFields(buffer)

  return {
    width: readUInt16(requiredField(fields, SensorDimensionsTypes.WIDTH, 'Width')),
    height: readUInt16(requiredField(fields, SensorDimensionsTypes.HEIGHT, 'Height')),
  }
}

/**
 * Encodes one Sensor Configuration TLV8, the entry a Camera Capabilities value lists per sensor.
 * @param sensor - The sensor's configuration.
 * @returns The encoded TLV8.
 */
export function encodeSensorConfiguration(sensor: SensorConfiguration): Buffer {
  return encode(
    SensorConfigurationTypes.SENSOR_DIMENSIONS, encodeSensorDimensions(sensor.sensorDimensions),
    SensorConfigurationTypes.SENSOR_UUID, writeUUID(sensor.sensorUUID, 'Sensor UUID'),
    SensorConfigurationTypes.SENSOR_TYPE, writeUInt8(sensor.sensorType),
    SensorConfigurationTypes.SENSOR_INTENT, writeUInt8(sensor.sensorIntent),
    SensorConfigurationTypes.VIDEO_STREAM_CAPABILITIES, sensor.videoStreamCapabilities.map(encodeCameraVideoStreamCapabilities),
  )
}

function decodeSensorConfiguration(buffer: Buffer): SensorConfiguration {
  const fields = decodeFields(buffer)

  return {
    sensorDimensions: decodeSensorDimensions(requiredField(fields, SensorConfigurationTypes.SENSOR_DIMENSIONS, 'Sensor Dimensions').value),
    sensorUUID: readUUID(requiredField(fields, SensorConfigurationTypes.SENSOR_UUID, 'Sensor UUID')),
    sensorType: readEnum<CameraSensorType>(requiredField(fields, SensorConfigurationTypes.SENSOR_TYPE, 'Sensor Type'), CAMERA_SENSOR_TYPE_VALUES),
    sensorIntent: readEnum<CameraSensorIntent>(requiredField(fields, SensorConfigurationTypes.SENSOR_INTENT, 'Sensor Intent'), CAMERA_SENSOR_INTENT_VALUES),
    videoStreamCapabilities: listField(fields, SensorConfigurationTypes.VIDEO_STREAM_CAPABILITIES).map(decodeCameraVideoStreamCapabilities),
  }
}

function encodeContributingSensor(sensor: ContributingSensor): Buffer {
  return encode(ContributingSensorTypes.SENSOR_UUID, writeUUID(sensor.sensorUUID, 'Sensor UUID'))
}

function decodeContributingSensor(buffer: Buffer): ContributingSensor {
  const fields = decodeFields(buffer)

  return {
    sensorUUID: readUUID(requiredField(fields, ContributingSensorTypes.SENSOR_UUID, 'Sensor UUID')),
  }
}

/**
 * Encodes a Camera Capabilities value.
 * @param payload - The value's model.
 * @returns The base64 characteristic value.
 */
export function encodeCameraCapabilities(payload: CameraCapabilitiesPayload): string {
  // A value that lists no sensors carries a Camera Sensors item of zero length. The TLV encoder writes an empty list as one empty Sensor Configuration
  // item, which states one sensor with none of its fields rather than no sensor at all.
  const cameraSensors = payload.cameraSensors.length > 0
    ? encode(CameraSensorsTypes.CAMERA_SENSORS, payload.cameraSensors.map(encodeSensorConfiguration))
    : Buffer.alloc(0)

  return encode(
    CameraCapabilitiesTypes.VERSION, writeUInt8(payload.version),
    CameraCapabilitiesTypes.CAMERA_SENSORS, cameraSensors,
  ).toString('base64')
}

/**
 * Decodes a Camera Capabilities value.
 * @param value - The base64 characteristic value.
 * @returns The value's model.
 */
export function decodeCameraCapabilities(value: string): CameraCapabilitiesPayload {
  const fields = decodeBase64Fields(value)
  const cameraSensors = decodeFields(requiredField(fields, CameraCapabilitiesTypes.CAMERA_SENSORS, 'Camera Sensors').value)

  return {
    version: readUInt8(requiredField(fields, CameraCapabilitiesTypes.VERSION, 'Version')),
    cameraSensors: listField(cameraSensors, CameraSensorsTypes.CAMERA_SENSORS).map(decodeSensorConfiguration),
  }
}

/**
 * Encodes a Sensor UUID value, the sixteen bytes of the UUID that names the sensor a stream service serves.
 * @param sensorUUID - The sensor's UUID, in upper or lower case.
 * @returns The base64 characteristic value.
 */
export function sensorUUIDValue(sensorUUID: string): string {
  return writeUUID(sensorUUID, 'Sensor UUID').toString('base64')
}

/**
 * Encodes a Contributing Sensors value.
 * @param payload - The value's model.
 * @returns The base64 characteristic value.
 */
export function encodeContributingSensors(payload: ContributingSensorsPayload): string {
  return encode(ContributingSensorsTypes.SENSOR_LIST, payload.sensorList.map(encodeContributingSensor)).toString('base64')
}

/**
 * Decodes a Contributing Sensors value.
 * @param value - The base64 characteristic value.
 * @returns The value's model.
 */
export function decodeContributingSensors(value: string): ContributingSensorsPayload {
  const fields = decodeBase64Fields(value)

  return {
    sensorList: listField(fields, ContributingSensorsTypes.SENSOR_LIST).map(decodeContributingSensor),
  }
}
