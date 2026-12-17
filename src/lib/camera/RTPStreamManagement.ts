import type { CharacteristicValue } from '../../types.js'
import type { CharacteristicSetCallback } from '../Characteristic.js'
import type { CameraStreamingDelegate } from '../controller/CameraController.js'
import type { ControllerServiceMap, StateChangeDelegate } from '../controller/Controller.js'
import type { CameraRTPStreamManagement } from '../definitions/index.js'
import type { HAPConnection } from '../util/eventedhttp.js'
import type { SetupEndpointsRequest } from './capabilities/setupEndpoints.js'
import type { ResourceRequestReason } from './StreamingOptions.js'

import assert from 'node:assert'
import { Buffer } from 'node:buffer'
import crypto from 'node:crypto'
import net from 'node:net'

import createDebug from 'debug'

import { Access, Characteristic, CharacteristicEventTypes } from '../Characteristic.js'
import { CameraController } from '../controller/CameraController.js'
import { HAPStatus } from '../HAPServer.js'
import { Service } from '../Service.js'
import { DisposableStack } from '../util/disposableStack.js'
import { errorMessage } from '../util/errors.js'
import { HAPConnectionEvent } from '../util/eventedhttp.js'
import { guardedUpdate } from '../util/guardedUpdate.js'
import { HapStatusError } from '../util/hapStatusError.js'
import { once } from '../util/once.js'
import { onCharacteristic } from '../util/onCharacteristic.js'
import { callDelegate, logDelegateFailure } from '../util/promise-utils.js'
import { CHARACTERISTIC_TIMEOUT_AFTER_WARNING, CHARACTERISTIC_TIMEOUT_WARNING } from '../util/request-util.js'
import * as tlv from '../util/tlv.js'
import { UnreadableWriteError } from '../util/unreadableWriteError.js'
import * as uuid from '../util/uuid.js'
import {
  decodeSetupEndpointsRequest,
  encodeSetupEndpointsResponse,
  SETUP_ENDPOINTS_ERROR,
  SetupEndpointsStatus,
  SRTPCryptoSuites,
} from './capabilities/setupEndpoints.js'
import { encodeSupportedRTPConfiguration } from './capabilities/supportedRtpConfiguration.js'
import RTPProxy from './RTPProxy.js'
import {
  encodeVideoCodecConfiguration,
  readableOrder,
  VIDEO_CODEC_CONFIGURATION_READ_LENGTH,
  VideoAttributesTypes,
} from './videoCodecConfiguration.js'

const debug = createDebug('HAP-NodeJS:Camera:RTPStreamManagement')

// The start of every stream's key in the camera's service map, which the stream's index ends.
const SERVICE_KEY_PREFIX = 'streamManagement'
// ---------------------------------- TLV DEFINITIONS START ----------------------------------

enum StreamingStatusTypes {
  STATUS = 0x01,
}

enum StreamingStatus {
  AVAILABLE = 0x00,
  IN_USE = 0x01, // Session is marked IN_USE after the first setup request
  UNAVAILABLE = 0x02, // other reasons
}

// ----------

enum SupportedVideoStreamConfigurationTypes {
  VIDEO_CODEC_CONFIGURATION = 0x01,
}

enum VideoCodecParametersTypes {
  PROFILE_ID = 0x01,
  LEVEL = 0x02,
  PACKETIZATION_MODE = 0x03,
  CVO_ENABLED = 0x04,
  CVO_ID = 0x05, // ID for CVO RTP extension, value in range from 1 to 14
}

/**
 * @group Camera
 */
export enum VideoCodecType {
  H264 = 0x00,
  // while the namespace is already reserved for H265 it isn't currently supported.
  // H265 = 0x01,
}

/**
 * @group Camera
 */
export enum H264Profile {
  BASELINE = 0x00,
  MAIN = 0x01,
  HIGH = 0x02,
}

/**
 * @group Camera
 */
export enum H264Level {
  LEVEL3_1 = 0x00,
  LEVEL3_2 = 0x01,
  LEVEL4_0 = 0x02,
}

/**
 * @group Camera
 */
export enum VideoCodecPacketizationMode {
  NON_INTERLEAVED = 0x00,
}

enum VideoCodecCVO { // Coordination of Video Orientation
  UNSUPPORTED = 0x00,
  SUPPORTED = 0x01,
}

// ----------

enum SupportedAudioStreamConfigurationTypes {
  AUDIO_CODEC_CONFIGURATION = 0x01,
  COMFORT_NOISE_SUPPORT = 0x02,
}

enum AudioCodecConfigurationTypes {
  CODEC_TYPE = 0x01,
  CODEC_PARAMETERS = 0x02,
}

enum AudioCodecTypes { // the only codecs really supported by HAP are AAC-ELD and OPUS
  PCMU = 0x00,
  PCMA = 0x01,
  AAC_ELD = 0x02,
  OPUS = 0x03,
  MSBC = 0x04, // mSBC is a bluetooth codec (lol)
  AMR = 0x05,
  AMR_WB = 0x06,
}

enum AudioCodecParametersTypes {
  CHANNEL = 0x01,
  BIT_RATE = 0x02,
  SAMPLE_RATE = 0x03,
  PACKET_TIME = 0x04, // only present in selected audio codec parameters tlv
}

/**
 * @group Camera
 */
export enum AudioBitrate {
  VARIABLE = 0x00,
  CONSTANT = 0x01,
}

/**
 * @group Camera
 */
export enum AudioSamplerate {
  KHZ_8 = 0x00,
  KHZ_16 = 0x01,
  KHZ_24 = 0x02,
  // 3, 4, 5 are theoretically defined, but no idea what kHz value they correspond to
  // probably KHZ_32, KHZ_44_1, KHZ_48 (as supported by Secure Video recordings)
}

// ----------

export { SRTPCryptoSuites } from './capabilities/setupEndpoints.js'

// ----------

enum SelectedRTPStreamConfigurationTypes {
  SESSION_CONTROL = 0x01,
  SELECTED_VIDEO_PARAMETERS = 0x02,
  SELECTED_AUDIO_PARAMETERS = 0x03,
}

enum SessionControlTypes {
  SESSION_IDENTIFIER = 0x01, // uuid, 16 bytes
  COMMAND = 0x02,
}

enum SessionControlCommand {
  END_SESSION = 0x00,
  START_SESSION = 0x01,
  SUSPEND_SESSION = 0x02,
  RESUME_SESSION = 0x03,
  RECONFIGURE_SESSION = 0x04,
}

enum SelectedVideoParametersTypes {
  CODEC_TYPE = 0x01,
  CODEC_PARAMETERS = 0x02,
  ATTRIBUTES = 0x03,
  RTP_PARAMETERS = 0x04,
}

enum VideoRTPParametersTypes {
  PAYLOAD_TYPE = 0x01,
  SYNCHRONIZATION_SOURCE = 0x02,
  MAX_BIT_RATE = 0x03,
  MIN_RTCP_INTERVAL = 0x04, // minimum RTCP interval in seconds
  MAX_MTU = 0x05, // only there if value is not default value; default values: ipv4 1378; ipv6 1228 bytes
}

enum SelectedAudioParametersTypes {
  CODEC_TYPE = 0x01,
  CODEC_PARAMETERS = 0x02,
  RTP_PARAMETERS = 0x03,
  COMFORT_NOISE = 0x04,
}

enum AudioRTPParametersTypes {
  PAYLOAD_TYPE = 0x01,
  SYNCHRONIZATION_SOURCE = 0x02,
  MAX_BIT_RATE = 0x03,
  MIN_RTCP_INTERVAL = 0x04, // minimum RTCP interval in seconds
  COMFORT_NOISE_PAYLOAD_TYPE = 0x06,
}

// ---------------------------------- TLV DEFINITIONS END ------------------------------------

/**
 * @group Camera
 */
export type CameraStreamingOptions = CameraStreamingOptionsBase & (CameraStreamingOptionsLegacySRTP | CameraStreamingOptionsSupportedCryptoSuites)
/**
 * @group Camera
 */
export interface CameraStreamingOptionsBase {
  proxy?: boolean // default false
  disable_audio_proxy?: boolean // default false; If proxy = true, you can opt out of the audio proxy via this

  video: VideoStreamingOptions
  /**
   * "audio" is optional and only needs to be declared if audio streaming is supported.
   * If defined the Microphone service will be added and Microphone volume control will be made available.
   * If not defined hap-nodejs will expose a default codec in order for the video stream to work
   */
  audio?: AudioStreamingOptions
}

/**
 * @group Camera
 */
export interface CameraStreamingOptionsLegacySRTP {
  srtp: boolean // a value of true indicates support of AES_CM_128_HMAC_SHA1_80
}

/**
 * @group Camera
 */
export interface CameraStreamingOptionsSupportedCryptoSuites {
  supportedCryptoSuites: SRTPCryptoSuites[] // Suite NONE should only be used for testing and will probably never be selected by iOS!
}

function isLegacySRTPOptions(options: CameraStreamingOptions): options is CameraStreamingOptionsBase & CameraStreamingOptionsLegacySRTP {
  return 'srtp' in options
}

/**
 * @group Camera
 */
export interface VideoStreamingOptions {
  codec: H264CodecParameters
  /**
   * Each size the camera streams, as its width, height and frame rate. Apple's devices read only the first 255 bytes of the list as HAP-NodeJS encodes it,
   * which hold 14 to 16 sizes as the profiles, the levels and a CVO ID take more or less of them. HAP-NodeJS sends a list that fits as it is given, and a
   * longer one in this order: each size R15 requires that the list offers, once at its highest frame rate, then 320x240 at 15 fps, which an Apple Watch
   * selects, then every other size in the list's order. The camera warns of every size no device reads.
   */
  resolutions: Resolution[]
  cvoId?: number
}

/**
 * @group Camera
 */
export interface H264CodecParameters {
  levels: H264Level[]
  profiles: H264Profile[]
}

/**
 * @group Camera
 */
export type Resolution = [number, number, number] // width, height, framerate

/**
 * @group Camera
 */
export interface AudioStreamingOptions {
  codecs: AudioStreamingCodec[]
  twoWayAudio?: boolean // default false, indicates support of 2way audio (will add the Speaker service and Speaker volume control)
  comfort_noise?: boolean // default false
}

/**
 * @group Camera
 */
export interface AudioStreamingCodec {
  type: AudioStreamingCodecType | string // string type for backwards compatibility
  audioChannels?: number // default 1
  bitrate?: AudioBitrate // default VARIABLE, AAC-ELD or OPUS MUST support VARIABLE bitrate
  samplerate: AudioStreamingSamplerate[] | AudioStreamingSamplerate // OPUS or AAC-ELD must support samplerate at 16k and 24k
}

/**
 * @group Camera
 */
export enum AudioStreamingCodecType { // codecs as defined by the HAP spec; only AAC-ELD and OPUS seem to work
  PCMU = 'PCMU',
  PCMA = 'PCMA',
  AAC_ELD = 'AAC-eld',
  OPUS = 'OPUS',
  MSBC = 'mSBC',
  AMR = 'AMR',
  AMR_WB = 'AMR-WB',
}

/**
 * @group Camera
 */
export enum AudioStreamingSamplerate {
  KHZ_8 = 8,
  KHZ_16 = 16,
  KHZ_24 = 24,
}

/**
 * @group Camera
 */
export type StreamSessionIdentifier = string // uuid provided by HAP to identify a streaming session

/**
 * @group Camera
 */
export interface SnapshotRequest {
  height: number
  width: number
  /**
   * An optional {@link ResourceRequestReason}. The client decides if it wants to send this value. It is typically
   * only sent in the context of HomeKit Secure Video Cameras.
   * This value might be used by a `CameraStreamingDelegate` for informational purposes.
   * When `handleSnapshotRequest` is called, it is already checked if the respective reason is allowed in the current camera configuration.
   */
  reason?: ResourceRequestReason
}

/**
 * @group Camera
 */
export interface PrepareStreamRequest {
  sessionID: StreamSessionIdentifier
  sourceAddress: string
  targetAddress: string
  addressVersion: 'ipv4' | 'ipv6'
  audio: Source
  video: Source
}

/**
 * @group Camera
 */
export interface Source {
  port: number

  srtpCryptoSuite: SRTPCryptoSuites // if cryptoSuite is NONE, key and salt are both zero-length
  srtp_key: Buffer
  srtp_salt: Buffer

  proxy_rtp?: number
  proxy_rtcp?: number
}

/**
 * @group Camera
 */
export interface PrepareStreamResponse {
  /**
   * Any value set to this optional property will overwrite the automatically determined local address,
   * which is sent as RTP endpoint to the iOS device.
   */
  addressOverride?: string
  // video should be instanceOf ProxiedSourceResponse if proxy is required
  video: SourceResponse | ProxiedSourceResponse
  // only needs to be supplied if audio is required; audio should be instanceOf ProxiedSourceResponse if proxy is required and audio proxy is not disabled
  audio?: SourceResponse | ProxiedSourceResponse
}

/**
 * @group Camera
 */
export interface SourceResponse {
  port: number // RTP/RTCP port of streaming server
  ssrc: number // synchronization source of the stream

  srtp_key?: Buffer // SRTP Key. Required if SRTP is used for the current stream
  srtp_salt?: Buffer // SRTP Salt. Required if SRTP is used for the current stream
}

/**
 * @group Camera
 */
export interface ProxiedSourceResponse {
  proxy_pt: number // Payload Type of input stream
  proxy_server_address: string // IP address of RTP server
  proxy_server_rtp: number // RTP port
  proxy_server_rtcp: number // RTCP port
}

/**
 * @group Camera
 */
export enum StreamRequestTypes {
  RECONFIGURE = 'reconfigure',
  START = 'start',
  STOP = 'stop',
}

/**
 * @group Camera
 */
export type StreamingRequest = StartStreamRequest | ReconfigureStreamRequest | StopStreamRequest

/**
 * @group Camera
 */
export interface StartStreamRequest {
  sessionID: StreamSessionIdentifier
  type: StreamRequestTypes.START
  video: VideoInfo
  audio: AudioInfo
}

/**
 * @group Camera
 */
export interface ReconfigureStreamRequest {
  sessionID: StreamSessionIdentifier
  type: StreamRequestTypes.RECONFIGURE
  video: ReconfiguredVideoInfo
}

/**
 * @group Camera
 */
export interface StopStreamRequest {
  sessionID: StreamSessionIdentifier
  type: StreamRequestTypes.STOP
}

/**
 * @group Camera
 */
export interface AudioInfo {
  codec: AudioStreamingCodecType // block size for AAC-ELD must be 480 samples

  channel: number
  bit_rate: number
  sample_rate: AudioStreamingSamplerate // 8, 16, 24
  packet_time: number // rtp packet time: length of time in ms represented by the media in a packet (20ms, 30ms, 40ms, 60ms)

  pt: number // payloadType, typically 110
  ssrc: number // synchronisation source
  max_bit_rate: number
  rtcp_interval: number // minimum rtcp interval in seconds (floating point number), pretty much always 0.5
  comfort_pt: number // comfortNoise payloadType, 13

  comfortNoiseEnabled: boolean
}

/**
 * @group Camera
 */
export interface VideoInfo { // minimum keyframe interval is about 5 seconds
  codec: VideoCodecType
  profile: H264Profile
  level: H264Level
  packetizationMode: VideoCodecPacketizationMode
  cvoId?: number // Coordination of Video Orientation, only supplied if enabled AND supported; ranges from 1 to 14

  width: number
  height: number
  fps: number

  pt: number // payloadType, 99 for h264
  ssrc: number // synchronisation source
  max_bit_rate: number
  rtcp_interval: number // minimum rtcp interval in seconds (floating point number), pretty much always 0.5 (standard says a range from 0.5 to 1.5)
  mtu: number // maximum transmissions unit, default values: ipv4: 1378 bytes; ipv6: 1228 bytes
}

/**
 * @group Camera
 */
export interface ReconfiguredVideoInfo {
  width: number
  height: number
  fps: number

  max_bit_rate: number
  rtcp_interval: number // minimum rtcp interval in seconds (floating point number)
}

/**
 * @group Camera
 */
export interface RTPStreamManagementState {
  id: number
  active: boolean
}

/**
 * @group Camera
 */
export class RTPStreamManagement {
  private readonly id: number
  private readonly delegate: CameraStreamingDelegate
  readonly service: CameraRTPStreamManagement

  private stateChangeDelegate?: StateChangeDelegate

  requireProxy: boolean
  disableAudioProxy: boolean
  supportedCryptoSuites: SRTPCryptoSuites[]
  videoOnly = false

  readonly supportedRTPConfiguration: string
  readonly supportedVideoStreamConfiguration: string
  readonly supportedAudioStreamConfiguration: string
  /**
   * Each size of the stream's video list no Apple device reads, in the order the list is sent.
   * @private
   */
  readonly unreadVideoResolutions: readonly Resolution[]

  private activeConnection?: HAPConnection
  private readonly activeConnectionClosedListener: (callback?: CharacteristicSetCallback) => void
  sessionIdentifier?: StreamSessionIdentifier = undefined
  // The cut of the current session's prepare, which a session's end clears through here. A prepare's own answer clears its cut through the handle its setup
  // holds instead, which is why the late answer of an ended session leaves the cut of the session after it armed.
  private prepareCut?: ReturnType<typeof setTimeout>
  /**
   * @private
   */
  streamStatus: StreamingStatus = StreamingStatus.AVAILABLE // use _updateStreamStatus to update this property
  private ipVersion?: 'ipv4' | 'ipv6' // ip version for the current session

  selectedConfiguration = '' // base64 representation of the currently selected configuration

  /**
   * @private
   */
  audioProxy?: RTPProxy
  /**
   * @private
   */
  videoProxy?: RTPProxy

  /**
   * Answers whether streaming is disabled, when the owner of the operating mode supplies it. Without it, the management reads its own `Active`.
   */
  private readonly streamingDisabled?: () => boolean

  /**
   * Every listener the management adds to its service, which it may have adopted, released at its destroy: a management built later over the same service
   * is the only one that answers it.
   */
  private readonly listeners = new DisposableStack()

  constructor(
    id: number,
    options: CameraStreamingOptions,
    delegate: CameraStreamingDelegate,
    service?: CameraRTPStreamManagement,
    streamingDisabled?: () => boolean,
  ) {
    this.id = id
    this.delegate = delegate

    this.requireProxy = options.proxy || false
    this.disableAudioProxy = options.disable_audio_proxy || false
    if (isLegacySRTPOptions(options)) {
      this.supportedCryptoSuites = [
        options.srtp ? SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80 : SRTPCryptoSuites.NONE,
      ]
    } else {
      this.supportedCryptoSuites = [...options.supportedCryptoSuites] // a copy: the options belong to the plugin, and are shared by all streams
    }

    if (this.supportedCryptoSuites.length === 0) {
      this.supportedCryptoSuites.push(SRTPCryptoSuites.NONE)
    }

    if (!options.video) {
      throw new Error('Video parameters cannot be undefined in options')
    }

    if (this.supportedCryptoSuites.length === 1 && this.supportedCryptoSuites[0] === SRTPCryptoSuites.NONE) {
      debug('Client claims it doesn\'t support SRTP. The stream may stop working with future iOS releases.')
    }

    this.supportedRTPConfiguration = encodeSupportedRTPConfiguration(this.supportedCryptoSuites)
    const video = RTPStreamManagement._supportedVideoStreamConfiguration(options.video)

    this.supportedVideoStreamConfiguration = video.value
    this.unreadVideoResolutions = video.unread
    this.supportedAudioStreamConfiguration = this._supportedAudioStreamConfiguration(options.audio)

    this.activeConnectionClosedListener = this._handleStopStream.bind(this)

    this.service = service || this.constructService(id)
    this.setupServiceHandlers()

    this.resetSelectedStreamConfiguration()

    this.streamingDisabled = streamingDisabled
  }

  /**
   * The key a stream's service carries in the camera's service map.
   * @param index - The stream's index.
   * @returns `streamManagement` followed by the index.
   * @private
   */
  static serviceKey(index: number): string {
    return `${SERVICE_KEY_PREFIX}${index}`
  }

  /**
   * Reconciles the stream services of a restored service map: a stream below the count is adopted from its saved service or created and inserted, and
   * every saved stream whose index is at or past the count is deleted, whatever gaps the saved indexes leave. The map keeps no stream the camera does
   * not run, none at all for a count of 0.
   * @param serviceMap - The camera's service map, changed in place.
   * @param count - The number of streams the camera runs.
   * @param create - Builds a stream's management over its saved service, or over a new one when it is given none.
   * @returns Whether the map changed.
   * @private
   */
  static reconcile(serviceMap: ControllerServiceMap, count: number, create: (index: number, service?: CameraRTPStreamManagement) => RTPStreamManagement): boolean {
    let modified = false

    for (let i = 0; i < count; i++) {
      const key = RTPStreamManagement.serviceKey(i)
      const saved = serviceMap[key]

      if (saved) {
        create(i, saved)
      } else {
        serviceMap[key] = create(i).getService()
        modified = true
      }
    }

    // A saved key is a stream's when it is the key of its own index, which is why the walk reads every key the map holds rather than stopping at a gap.
    for (const key of Object.keys(serviceMap)) {
      const index = Number(key.slice(SERVICE_KEY_PREFIX.length))

      if (key.startsWith(SERVICE_KEY_PREFIX) && (index >= count) && (key === RTPStreamManagement.serviceKey(index))) {
        delete serviceMap[key]
        modified = true
      }
    }

    return modified
  }

  /**
   * Ends the stream's session: a live session's delegate is told STOP for the stream it prepared, and a stream without one releases what it holds.
   */
  public forceStop(): void {
    if (this.activeConnection) {
      this._handleStopStream()
    } else {
      this.handleSessionClosed()
    }
  }

  getService(): CameraRTPStreamManagement {
    return this.service
  }

  handleFactoryReset(): void {
    // A reset ends a live session first and tells its delegate STOP for the stream it prepared, and no session outlives the reset in use.
    if (this.activeConnection) {
      this._handleStopStream()
    }

    this.resetSelectedStreamConfiguration()
    this.releaseSetupEndpointsAnswers()

    guardedUpdate(this.service.getCharacteristic(Characteristic.Active), true)
  }

  /**
   * Ends a live session, telling its delegate STOP, releases every answer Setup Endpoints holds and then, the session ended, every listener the management
   * added to its service, which a later management may adopt.
   */
  public destroy(): void {
    if (this.activeConnection) {
      this._handleStopStream()
    }

    this.releaseSetupEndpointsAnswers()
    this.listeners.dispose()
  }

  private constructService(id: number): CameraRTPStreamManagement {
    const managementService = new Service.CameraRTPStreamManagement('', id.toString())

    // this service is required only when recording is enabled. We don't really have access to this info here,
    // so we just add the characteristic. Doesn't really hurt.
    managementService.setCharacteristic(Characteristic.Active, true)

    return managementService
  }

  private setupServiceHandlers() {
    if (!this.service.testCharacteristic(Characteristic.Active)) {
      // the active characteristic might not be present on some older configurations.
      this.service.setCharacteristic(Characteristic.Active, true)
    }
    // The release comes before the state-change delegate, whose throw would otherwise leave a disabled stream's answers held.
    const active = this.service.getCharacteristic(Characteristic.Active)

    this.listeners.use(onCharacteristic(active, CharacteristicEventTypes.CHANGE, () => {
      if (this.streamingIsDisabled()) {
        this.releaseSetupEndpointsAnswers()
      }

      this.stateChangeDelegate?.()
    }))
    active.setProps({
      adminOnlyAccess: [Access.WRITE],
    })

    // ensure that configurations are up-to-date and reflected in the characteristic values
    this.service.setCharacteristic(Characteristic.SupportedRTPConfiguration, this.supportedRTPConfiguration)
    this.service.setCharacteristic(Characteristic.SupportedVideoStreamConfiguration, this.supportedVideoStreamConfiguration)
    this.service.setCharacteristic(Characteristic.SupportedAudioStreamConfiguration, this.supportedAudioStreamConfiguration)

    this._updateStreamStatus(StreamingStatus.AVAILABLE) // reset streaming status to available

    const selected = this.service.getCharacteristic(Characteristic.SelectedRTPStreamConfiguration)

    this.listeners.use(onCharacteristic(selected, CharacteristicEventTypes.GET, (callback) => {
      if (this.streamingIsDisabled(callback)) {
        return
      }

      callback(null, this.selectedConfiguration)
    }))
    this.listeners.use(onCharacteristic(selected, CharacteristicEventTypes.SET, this._handleSelectedStreamConfigurationWrite.bind(this)))

    // Setup Endpoints is transient and sensitive by its definition: a writer's answer is held for it and served ahead of this listener, which every
    // other read reaches.
    const setupEndpoints = this.service.getCharacteristic(Characteristic.SetupEndpoints)

    this.listeners.use(onCharacteristic(setupEndpoints, CharacteristicEventTypes.GET, (callback) => {
      if (this.streamingIsDisabled(callback)) {
        return
      }

      callback(null, SETUP_ENDPOINTS_ERROR)
    }))
    this.listeners.use(onCharacteristic(setupEndpoints, CharacteristicEventTypes.SET, (value, callback, _context, connection) => {
      if (!connection) {
        debug('Set event handler for SetupEndpoints cannot be called from plugin. Connection undefined!')
        callback(HAPStatus.INVALID_VALUE_IN_REQUEST)
        return
      }
      this.handleSetupEndpoints(value, callback, connection)
    }))
  }

  private handleSessionClosed(): void { // called when the streaming was ended or aborted and needs to be cleaned up
    // Every end of a session reaches here, and the cut goes first, ahead of the characteristic updates whose change listeners are a plugin's own.
    clearTimeout(this.prepareCut)
    this.prepareCut = undefined

    this.resetSelectedStreamConfiguration()
    // The class runs one session at a time. Every answer it holds names this session or a Busy this session caused, and none outlives it.
    this.releaseSetupEndpointsAnswers()

    if (this.activeConnection) {
      this.activeConnection.removeListener(HAPConnectionEvent.CLOSED, this.activeConnectionClosedListener)
      this.activeConnection.setMaxListeners(this.activeConnection.getMaxListeners() - 1)
      this.activeConnection = undefined
    }

    this._updateStreamStatus(StreamingStatus.AVAILABLE)
    this.sessionIdentifier = undefined
    this.ipVersion = undefined

    if (this.videoProxy) {
      this.videoProxy.destroy()
      this.videoProxy = undefined
    }
    if (this.audioProxy) {
      this.audioProxy.destroy()
      this.audioProxy = undefined
    }
  }

  // Whether the stream is switched off, by its own Active or with the whole camera. The callback, where one is given, is a read's or a write's of Setup
  // Endpoints or Selected RTP Stream Configuration, and R15 has the accessory refuse each with -70412 in either case.
  private streamingIsDisabled(callback?: (error: HapStatusError) => void): boolean {
    const disabled = this.streamingDisabled
      ? this.streamingDisabled()
      : !this.service.getCharacteristic(Characteristic.Active).value

    if (disabled && callback) {
      callback(new HapStatusError(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE))
    }

    return disabled
  }

  private _handleSelectedStreamConfigurationWrite(value: CharacteristicValue, callback: CharacteristicSetCallback): void {
    if (this.streamingIsDisabled(callback)) {
      return
    }

    // A value that does not decode is the hub's invalid request, answered as one rather than thrown to the characteristic. Each command's parameters are
    // decoded inside its own handler's try, which answers through the stream's callback and ends the session a malformed command names.
    let objects: Record<number, Buffer>
    let sessionIdentifier: StreamSessionIdentifier
    let requestType: SessionControlCommand
    try {
      objects = tlv.decode(Buffer.from(value as string, 'base64'))

      const sessionControl = tlv.decode(objects[SelectedRTPStreamConfigurationTypes.SESSION_CONTROL])
      sessionIdentifier = uuid.unparse(sessionControl[SessionControlTypes.SESSION_IDENTIFIER])
      requestType = sessionControl[SessionControlTypes.COMMAND].readUInt8(0)
    } catch (error) {
      debug('Failed to parse the selected stream configuration: %s', errorMessage(error))
      callback(new UnreadableWriteError())
      return
    }

    if (sessionIdentifier !== this.sessionIdentifier) {
      debug(`Received unknown session Identifier with request to ${SessionControlCommand[requestType]}`)
      callback(HAPStatus.INVALID_VALUE_IN_REQUEST)
      return
    }

    this.selectedConfiguration = value as string

    // intercept the callback chain to check if an error occurred.
    const streamCallback: CharacteristicSetCallback = (error, writeResponse) => {
      callback(error, writeResponse) // does not support writeResponse, but who knows what comes in the future.
      // A late answer for a session which already ended must leave the session which came after it alone. An END_SESSION's session was closed before its
      // stop was forwarded, which is why a failed start or reconfigure of the current session is the only failure that reaches the stop below.
      if (error && this.sessionIdentifier === sessionIdentifier) {
        // The session is given up, but the delegate may still be streaming for it (it does after a failed
        // reconfigure). The controller's END_SESSION won't reach it anymore, so it is told to stop here.
        try {
          this._handleStopStream()
        } catch (stopError) {
          debug('Failed to stop the stream after a failed request: %s', errorMessage(stopError))
        }
      }
    }

    switch (requestType) {
      case SessionControlCommand.START_SESSION:
        this._handleStartStream(
          objects[SelectedRTPStreamConfigurationTypes.SELECTED_VIDEO_PARAMETERS],
          objects[SelectedRTPStreamConfigurationTypes.SELECTED_AUDIO_PARAMETERS],
          streamCallback,
        )
        break
      case SessionControlCommand.RECONFIGURE_SESSION:
        this.handleReconfigureStream(objects[SelectedRTPStreamConfigurationTypes.SELECTED_VIDEO_PARAMETERS], streamCallback)
        break
      case SessionControlCommand.END_SESSION:
        this._handleStopStream(streamCallback)
        break
      case SessionControlCommand.RESUME_SESSION:
      case SessionControlCommand.SUSPEND_SESSION:
      default:
        debug(`Unhandled request type ${SessionControlCommand[requestType]}`)
        callback(HAPStatus.INVALID_VALUE_IN_REQUEST)
    }
  }

  // The parameters are decoded and parsed inside the try, and the request is forwarded after it, which leaves a delegate's failure to the forward's own answer.
  private _handleStartStream(videoParameters: Buffer, audioParameters: Buffer, callback: CharacteristicSetCallback): void {
    let request: StartStreamRequest
    try {
      request = this._handleStartStreamInner(tlv.decode(videoParameters), tlv.decode(audioParameters))
    } catch (error) {
      debug('Failed to parse stream start request: %s', errorMessage(error))
      callback(new UnreadableWriteError())
      return
    }

    this.forwardStreamRequest(request, callback)
  }

  private _handleStartStreamInner(videoConfiguration: Record<number, Buffer>, audioConfiguration: Record<number, Buffer>): StartStreamRequest {
    // selected video configuration
    // noinspection JSUnusedLocalSymbols
    const videoCodec = videoConfiguration[SelectedVideoParametersTypes.CODEC_TYPE] // always 0x00 for h264
    const videoParametersTLV = videoConfiguration[SelectedVideoParametersTypes.CODEC_PARAMETERS]
    const videoAttributesTLV = videoConfiguration[SelectedVideoParametersTypes.ATTRIBUTES]
    const videoRTPParametersTLV = videoConfiguration[SelectedVideoParametersTypes.RTP_PARAMETERS]

    // video parameters
    const videoParameters = tlv.decode(videoParametersTLV)
    const h264Profile: H264Profile = videoParameters[VideoCodecParametersTypes.PROFILE_ID].readUInt8(0)
    const h264Level: H264Level = videoParameters[VideoCodecParametersTypes.LEVEL].readUInt8(0)
    const packetizationMode: VideoCodecPacketizationMode = videoParameters[VideoCodecParametersTypes.PACKETIZATION_MODE].readUInt8(0)
    const cvoEnabled = videoParameters[VideoCodecParametersTypes.CVO_ENABLED]
    let cvoId: number | undefined
    if (cvoEnabled && cvoEnabled[0] === VideoCodecCVO.SUPPORTED) {
      cvoId = videoParameters[VideoCodecParametersTypes.CVO_ID].readUInt8(0)
    }

    // video attributes
    const videoAttributes = tlv.decode(videoAttributesTLV)
    const width = videoAttributes[VideoAttributesTypes.IMAGE_WIDTH].readUInt16LE(0)
    const height = videoAttributes[VideoAttributesTypes.IMAGE_HEIGHT].readUInt16LE(0)
    const frameRate = videoAttributes[VideoAttributesTypes.FRAME_RATE].readUInt8(0)

    // video rtp parameters
    const videoRTPParameters = tlv.decode(videoRTPParametersTLV)
    const videoPayloadType = videoRTPParameters[VideoRTPParametersTypes.PAYLOAD_TYPE].readUInt8(0) // 99
    const videoSSRC = videoRTPParameters[VideoRTPParametersTypes.SYNCHRONIZATION_SOURCE].readUInt32LE(0)
    const videoMaximumBitrate = videoRTPParameters[VideoRTPParametersTypes.MAX_BIT_RATE].readUInt16LE(0)
    const videoRTCPInterval = videoRTPParameters[VideoRTPParametersTypes.MIN_RTCP_INTERVAL].readFloatLE(0)
    let maxMTU = this.ipVersion === 'ipv6'
      ? 1228
      : 1378 // default values ipv4: 1378 bytes; ipv6: 1228 bytes
    if (videoRTPParameters[VideoRTPParametersTypes.MAX_MTU]) {
      maxMTU = videoRTPParameters[VideoRTPParametersTypes.MAX_MTU].readUInt16LE(0)
    }

    // selected audio configuration
    const audioCodec: AudioCodecTypes = audioConfiguration[SelectedAudioParametersTypes.CODEC_TYPE].readUInt8(0)
    const audioParametersTLV = audioConfiguration[SelectedAudioParametersTypes.CODEC_PARAMETERS]
    const audioRTPParametersTLV = audioConfiguration[SelectedAudioParametersTypes.RTP_PARAMETERS]
    const comfortNoise = !!audioConfiguration[SelectedAudioParametersTypes.COMFORT_NOISE].readUInt8(0)

    // audio parameters
    const audioParameters = tlv.decode(audioParametersTLV)
    const channels = audioParameters[AudioCodecParametersTypes.CHANNEL].readUInt8(0)
    const audioBitrate: AudioBitrate = audioParameters[AudioCodecParametersTypes.BIT_RATE].readUInt8(0)
    const samplerate: AudioSamplerate = audioParameters[AudioCodecParametersTypes.SAMPLE_RATE].readUInt8(0)
    const rtpPacketTime = audioParameters[AudioCodecParametersTypes.PACKET_TIME].readUInt8(0)

    // audio rtp parameters
    const audioRTPParameters = tlv.decode(audioRTPParametersTLV)
    const audioPayloadType = audioRTPParameters[AudioRTPParametersTypes.PAYLOAD_TYPE].readUInt8(0) // 110
    const audioSSRC = audioRTPParameters[AudioRTPParametersTypes.SYNCHRONIZATION_SOURCE].readUInt32LE(0)
    const audioMaximumBitrate = audioRTPParameters[AudioRTPParametersTypes.MAX_BIT_RATE].readUInt16LE(0)
    const audioRTCPInterval = audioRTPParameters[AudioRTPParametersTypes.MIN_RTCP_INTERVAL].readFloatLE(0)
    const comfortNoisePayloadType = audioRTPParameters[AudioRTPParametersTypes.COMFORT_NOISE_PAYLOAD_TYPE].readUInt8(0) // 13

    if (this.requireProxy) {
      this.videoProxy!.setOutgoingPayloadType(videoPayloadType)
      if (!this.disableAudioProxy) {
        this.audioProxy!.setOutgoingPayloadType(audioPayloadType)
      }
    }

    const videoInfo: VideoInfo = {
      codec: videoCodec.readUInt8(0),
      profile: h264Profile,
      level: h264Level,
      packetizationMode,
      cvoId,

      width,
      height,
      fps: frameRate,

      pt: videoPayloadType,
      ssrc: videoSSRC,
      max_bit_rate: videoMaximumBitrate,
      rtcp_interval: videoRTCPInterval,
      mtu: maxMTU,
    }

    let audioCodecName: AudioStreamingCodecType
    let samplerateNum: AudioStreamingSamplerate

    switch (audioCodec) {
      case AudioCodecTypes.PCMU:
        audioCodecName = AudioStreamingCodecType.PCMU
        break
      case AudioCodecTypes.PCMA:
        audioCodecName = AudioStreamingCodecType.PCMA
        break
      case AudioCodecTypes.AAC_ELD:
        audioCodecName = AudioStreamingCodecType.AAC_ELD
        break
      case AudioCodecTypes.OPUS:
        audioCodecName = AudioStreamingCodecType.OPUS
        break
      case AudioCodecTypes.MSBC:
        audioCodecName = AudioStreamingCodecType.MSBC
        break
      case AudioCodecTypes.AMR:
        audioCodecName = AudioStreamingCodecType.AMR
        break
      case AudioCodecTypes.AMR_WB:
        audioCodecName = AudioStreamingCodecType.AMR_WB
        break
      default:
        throw new Error(`Encountered unknown selected audio codec ${audioCodec}`)
    }

    switch (samplerate) {
      case AudioSamplerate.KHZ_8:
        samplerateNum = 8
        break
      case AudioSamplerate.KHZ_16:
        samplerateNum = 16
        break
      case AudioSamplerate.KHZ_24:
        samplerateNum = 24
        break
      default:
        throw new Error(`Encountered unknown selected audio samplerate ${samplerate}`)
    }

    const audioInfo: AudioInfo = {
      codec: audioCodecName,

      channel: channels,
      bit_rate: audioBitrate,
      sample_rate: samplerateNum,
      packet_time: rtpPacketTime,

      pt: audioPayloadType,
      ssrc: audioSSRC,
      max_bit_rate: audioMaximumBitrate,
      rtcp_interval: audioRTCPInterval,
      comfort_pt: comfortNoisePayloadType,

      comfortNoiseEnabled: comfortNoise,
    }

    return {
      sessionID: this.sessionIdentifier!,
      type: StreamRequestTypes.START,
      video: videoInfo,
      audio: audioInfo,
    }
  }

  // As a start's: the parameters are decoded and parsed inside the try, and the request is forwarded after it.
  private handleReconfigureStream(videoParameters: Buffer, callback: CharacteristicSetCallback): void {
    let request: ReconfigureStreamRequest
    try {
      request = this.parseReconfigureStream(tlv.decode(videoParameters))
    } catch (error) {
      debug('Failed to parse stream reconfigure request: %s', errorMessage(error))
      callback(new UnreadableWriteError())
      return
    }

    this.forwardStreamRequest(request, callback)
  }

  private parseReconfigureStream(videoConfiguration: Record<number, Buffer>): ReconfigureStreamRequest {
    // selected video configuration
    const videoAttributesTLV = videoConfiguration[SelectedVideoParametersTypes.ATTRIBUTES]
    const videoRTPParametersTLV = videoConfiguration[SelectedVideoParametersTypes.RTP_PARAMETERS]

    // video attributes
    const videoAttributes = tlv.decode(videoAttributesTLV)
    const width = videoAttributes[VideoAttributesTypes.IMAGE_WIDTH].readUInt16LE(0)
    const height = videoAttributes[VideoAttributesTypes.IMAGE_HEIGHT].readUInt16LE(0)
    const frameRate = videoAttributes[VideoAttributesTypes.FRAME_RATE].readUInt8(0)

    // video rtp parameters
    const videoRTPParameters = tlv.decode(videoRTPParametersTLV)
    const videoMaximumBitrate = videoRTPParameters[VideoRTPParametersTypes.MAX_BIT_RATE].readUInt16LE(0)
    // seems to be always zero, use default of 0.5
    const videoRTCPInterval = videoRTPParameters[VideoRTPParametersTypes.MIN_RTCP_INTERVAL].readFloatLE(0) || 0.5

    const reconfiguredVideoInfo: ReconfiguredVideoInfo = {
      width,
      height,
      fps: frameRate,

      max_bit_rate: videoMaximumBitrate,
      rtcp_interval: videoRTCPInterval,
    }

    return {
      sessionID: this.sessionIdentifier!,
      type: StreamRequestTypes.RECONFIGURE,
      video: reconfiguredVideoInfo,
    }
  }

  private _handleStopStream(callback?: CharacteristicSetCallback): void {
    const request: StopStreamRequest = {
      sessionID: this.sessionIdentifier!, // save sessionIdentifier before handleSessionClosed is called
      type: StreamRequestTypes.STOP,
    }

    this.handleSessionClosed()

    this.forwardStreamRequest(request, callback)
  }

  /* A stream request that answers a write answers it once, through a local answer, whichever comes first of the delegate's callback and its failure. A
   * throw, or the rejection of a promise the delegate returns before it calls back, is logged and answers the write with a communication failure, and the
   * write's handler then ends a failed start or reconfigure with a STOP. A failure after the delegate's answer is logged alone, and the answer stands. The
   * delegate's callback keeps its own once, which throws at a second call as the write's callback does. A stop at a closed connection or a teardown
   * answers no write, and callDelegate logs its failure alone.
   */
  private forwardStreamRequest(request: StreamingRequest, callback?: CharacteristicSetCallback): void {
    const failure = `CameraStreamingDelegate failed to handle a ${request.type} stream request`
    if (!callback) {
      callDelegate(() => this.delegate.handleStreamRequest(request, () => undefined), failure)
      return
    }

    let answered = false
    const answer = (error?: Error | HAPStatus): void => {
      if (!answered) {
        answered = true
        callback(error)
      }
    }

    callDelegate(() => this.delegate.handleStreamRequest(request, once((error?: Error) => answer(error))), failure, (failed, error) => {
      logDelegateFailure(failed, error)
      answer(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    })
  }

  private handleSetupEndpoints(value: CharacteristicValue, callback: CharacteristicSetCallback, connection: HAPConnection): void {
    if (this.streamingIsDisabled(callback)) {
      return
    }

    let request: SetupEndpointsRequest
    try {
      // parse and check every field before changing any state, so a malformed request can't leave the stream stuck as busy
      request = decodeSetupEndpointsRequest(value as string)
    } catch (error) {
      debug('Failed to parse SetupEndpoints request: %s', errorMessage(error))
      callback(new UnreadableWriteError())
      return
    }

    const { sessionIdentifier, controllerAddress, videoSRTPParameters, audioSRTPParameters } = request

    if (this.streamStatus !== StreamingStatus.AVAILABLE) {
      callback(undefined, encodeSetupEndpointsResponse({ status: SetupEndpointsStatus.BUSY, sessionIdentifier }))
      return
    }

    assert(this.activeConnection == null,
      'Found non-nil `activeConnection` when trying to setup streaming endpoints, even though streamStatus is reported to be AVAILABLE!')

    this.activeConnection = connection
    this.activeConnection.setMaxListeners(this.activeConnection.getMaxListeners() + 1)
    this.activeConnection.on(HAPConnectionEvent.CLOSED, this.activeConnectionClosedListener)

    this.sessionIdentifier = sessionIdentifier
    this._updateStreamStatus(StreamingStatus.IN_USE)

    // The keys and salts are secrets and a debug log is often shared in public, which is why the line names each one's length and never its bytes.
    debug(
      'Session: ', sessionIdentifier,
      '\nControllerAddress: ', controllerAddress.address,
      '\nVideoPort: ', controllerAddress.videoRTPPort,
      '\nAudioPort: ', controllerAddress.audioRTPPort,
      '\nVideo Crypto: ', videoSRTPParameters.cryptoSuite,
      '\nVideo Master Key Length: ', videoSRTPParameters.masterKey.length,
      '\nVideo Master Salt Length: ', videoSRTPParameters.masterSalt.length,
      '\nAudio Crypto: ', audioSRTPParameters.cryptoSuite,
      '\nAudio Master Key Length: ', audioSRTPParameters.masterKey.length,
      '\nAudio Master Salt Length: ', audioSRTPParameters.masterSalt.length,
    )

    const prepareRequest: PrepareStreamRequest = {
      sessionID: sessionIdentifier,
      sourceAddress: connection.localAddress,
      targetAddress: controllerAddress.address,
      addressVersion: controllerAddress.addressVersion,

      video: { // if suite is NONE, keys and salts are zero-length
        port: controllerAddress.videoRTPPort,

        srtpCryptoSuite: videoSRTPParameters.cryptoSuite,
        srtp_key: videoSRTPParameters.masterKey,
        srtp_salt: videoSRTPParameters.masterSalt,
      },
      audio: {
        port: controllerAddress.audioRTPPort,

        srtpCryptoSuite: audioSRTPParameters.cryptoSuite,
        srtp_key: audioSRTPParameters.masterKey,
        srtp_salt: audioSRTPParameters.masterSalt,
      },
    }

    const promises: Promise<void>[] = []
    // kept in local variables, as the fields are cleared, or belong to the next session, once this session ended
    let videoProxy: RTPProxy | undefined
    let audioProxy: RTPProxy | undefined

    if (this.requireProxy) {
      try {
        prepareRequest.targetAddress = connection.getLocalAddress(controllerAddress.addressVersion) // ip versions must be the same
      } catch (error) {
        // the stream is marked as in use by now: free it and answer, or it stays blocked until the connection closes
        debug(`Could not find the local address for the RTP proxy: ${errorMessage(error)}`)
        this.handleSessionClosed()
        callback(error instanceof Error
          ? error
          : new Error(String(error)))
        return
      }

      this.videoProxy = videoProxy = new RTPProxy({
        outgoingAddress: controllerAddress.address,
        outgoingPort: controllerAddress.videoRTPPort,
        outgoingSSRC: crypto.randomBytes(4).readUInt32LE(0), // videoSSRC
        disabled: false,
      })

      promises.push(videoProxy.setup())

      if (!this.disableAudioProxy) {
        this.audioProxy = audioProxy = new RTPProxy({
          outgoingAddress: controllerAddress.address,
          outgoingPort: controllerAddress.audioRTPPort,
          outgoingSSRC: crypto.randomBytes(4).readUInt32LE(0), // audioSSRC
          disabled: this.videoOnly,
        })

        promises.push(audioProxy.setup())
      }
    }

    Promise.all(promises).then(() => {
      if (this.sessionIdentifier !== sessionIdentifier) {
        // The session ended while the proxy sockets were being bound (e.g. the connection closed), which closed its
        // proxies. The delegate must not prepare a stream nobody waits for.
        debug('Not preparing the stream for session %s which is not the current session anymore', sessionIdentifier)
        callback(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
        return
      }

      if (videoProxy) {
        prepareRequest.video.proxy_rtp = videoProxy.incomingRTPPort()
        prepareRequest.video.proxy_rtcp = videoProxy.incomingRTCPPort()
      }
      if (audioProxy) {
        prepareRequest.audio.proxy_rtp = audioProxy.incomingRTPPort()
        prepareRequest.audio.proxy_rtcp = audioProxy.incomingRTCPPort()
      }

      // The write is answered once, through this local answer alone, whichever comes first of the delegate's callback and its failure. The write's own
      // callback throws at a second call, which would land in the delegate's callback.
      let answered = false
      const answer: CharacteristicSetCallback = (...answerArguments) => {
        if (!answered) {
          answered = true
          callback(...answerArguments)
        }
      }

      /* The cut ends a session whose delegate has not answered its prepare once Accessory has answered the hub's write as timed out: it closes the session
       * and tells the delegate STOP. It never answers the write, which Accessory's own timer answers with its timeout warning, and it fires only while the
       * write is unanswered and its session current. Each of its clears removes a cut whose check would read false: the prepare's answer and failure clear
       * it through this handle, and a session's end through the stream's field.
       */
      const cut = setTimeout(() => {
        if (!answered && (this.sessionIdentifier === sessionIdentifier)) {
          debug('The delegate did not prepare the stream of session %s before the write timed out, and the session ends.', sessionIdentifier)
          this._handleStopStream()
        }
      }, CHARACTERISTIC_TIMEOUT_WARNING + CHARACTERISTIC_TIMEOUT_AFTER_WARNING).unref()
      this.prepareCut = cut

      const prepared = (error?: Error, response?: PrepareStreamResponse): void => {
        clearTimeout(cut)

        if (this.sessionIdentifier !== sessionIdentifier) {
          // The session ended while the delegate was preparing it (the connection closed, or the cut ended it), and another one may have started since.
          // This answer must not touch that one. A success leaves the delegate streaming for the ended session, which it is told to stop once this
          // callback has returned.
          debug('Ignoring the PrepareStream response for session %s which is not the current session anymore', sessionIdentifier)
          answer(HAPStatus.SERVICE_COMMUNICATION_FAILURE)

          if (!error && response) {
            queueMicrotask(() => this.forwardStreamRequest({ sessionID: sessionIdentifier, type: StreamRequestTypes.STOP }))
          }

          return
        }

        if (error || !response) {
          debug(`PrepareStream request encountered an error: ${error ? error.message : undefined}`)

          this.handleSessionClosed()
          // an answer with neither an error nor a response must not tell the controller that the setup worked
          answer(error ?? HAPStatus.SERVICE_COMMUNICATION_FAILURE)
        } else {
          try {
            this.generateSetupEndpointResponse(connection, sessionIdentifier, prepareRequest, response, answer)
          } catch (error) {
            // the delegate usually calls back asynchronously, so nothing up the stack would catch this
            debug(`Failed to build the SetupEndpoints response from the PrepareStreamResponse: ${errorMessage(error)}`)

            this.handleSessionClosed()
            answer(error instanceof Error
              ? error
              : new Error(String(error)))
          }
        }
      }

      // A throw from the delegate, or the rejection of a promise it returns before it calls back, fails the prepare at once: the session closes with no
      // STOP and the write is answered with the failure. A failure after the delegate's answer is logged alone, and the session stays as the answer left it.
      callDelegate(() => this.delegate.prepareStream(prepareRequest, once(prepared)), 'CameraStreamingDelegate failed to prepare a stream', (failure, error) => {
        logDelegateFailure(failure, error)

        if (answered) {
          return
        }

        clearTimeout(cut)

        if (this.sessionIdentifier === sessionIdentifier) {
          this.handleSessionClosed()
        }

        answer(error instanceof Error
          ? error
          : new Error(String(error)))
      })
    }).catch((error: Error | undefined) => {
      debug(`RTP proxy setup failed: ${errorMessage(error)}`)

      // As above: the answer for a session that is no longer current leaves the current session alone.
      if (this.sessionIdentifier !== sessionIdentifier) {
        callback(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
        return
      }

      this.handleSessionClosed()
      callback(error)
    })
  }

  private generateSetupEndpointResponse(
    connection: HAPConnection,
    identifier: StreamSessionIdentifier,
    request: PrepareStreamRequest,
    response: PrepareStreamResponse,
    callback: CharacteristicSetCallback,
  ): void {
    let address: string
    let addressVersion = request.addressVersion

    let videoPort: number
    let audioPort: number

    let videoCryptoSuite: SRTPCryptoSuites
    let videoSRTPKey: Buffer
    let videoSRTPSalt: Buffer
    let audioCryptoSuite: SRTPCryptoSuites
    let audioSRTPKey: Buffer
    let audioSRTPSalt: Buffer

    let videoSSRC: number
    let audioSSRC: number

    if (!this.videoOnly && !response.audio) {
      throw new Error('Audio was enabled but not supplied in PrepareStreamResponse!')
    }

    // Provide default values if audio was not supplied
    const audio: SourceResponse | ProxiedSourceResponse = response.audio || {
      port: request.audio.port,
      ssrc: CameraController.generateSynchronisationSource(),
      srtp_key: request.audio.srtp_key,
      srtp_salt: request.audio.srtp_salt,
    }

    if (!this.requireProxy) {
      const videoInfo = response.video as SourceResponse
      const audioInfo = audio as SourceResponse

      if (response.addressOverride) {
        addressVersion = net.isIPv4(response.addressOverride)
          ? 'ipv4'
          : 'ipv6'
        address = response.addressOverride
      } else {
        address = connection.getLocalAddress(addressVersion)
      }

      if (request.addressVersion !== addressVersion) {
        throw new Error(`Incoming and outgoing ip address versions must match! Expected ${request.addressVersion} but got ${addressVersion}`)
      }

      videoPort = videoInfo.port
      audioPort = audioInfo.port

      if (request.video.srtpCryptoSuite !== SRTPCryptoSuites.NONE
        && (videoInfo.srtp_key === undefined || videoInfo.srtp_salt === undefined)) {
        throw new Error('SRTP was selected for the prepared video stream, but no \'srtp_key\' or \'srtp_salt\' was specified!')
      }
      if (request.audio.srtpCryptoSuite !== SRTPCryptoSuites.NONE
        && (audioInfo.srtp_key === undefined || audioInfo.srtp_salt === undefined)) {
        throw new Error('SRTP was selected for the prepared audio stream, but no \'srtp_key\' or \'srtp_salt\' was specified!')
      }

      videoCryptoSuite = request.video.srtpCryptoSuite
      videoSRTPKey = videoInfo.srtp_key || Buffer.alloc(0) // key and salt are zero-length for cryptoSuite = NONE
      videoSRTPSalt = videoInfo.srtp_salt || Buffer.alloc(0)

      audioCryptoSuite = request.audio.srtpCryptoSuite
      audioSRTPKey = audioInfo.srtp_key || Buffer.alloc(0) // key and salt are zero-length for cryptoSuite = NONE
      audioSRTPSalt = audioInfo.srtp_salt || Buffer.alloc(0)

      videoSSRC = videoInfo.ssrc
      audioSSRC = audioInfo.ssrc
    } else {
      const videoInfo = response.video as ProxiedSourceResponse

      address = connection.getLocalAddress(request.addressVersion)

      videoCryptoSuite = SRTPCryptoSuites.NONE
      videoSRTPKey = Buffer.alloc(0)
      videoSRTPSalt = Buffer.alloc(0)

      audioCryptoSuite = SRTPCryptoSuites.NONE
      audioSRTPKey = Buffer.alloc(0)
      audioSRTPSalt = Buffer.alloc(0)

      this.videoProxy!.setIncomingPayloadType(videoInfo.proxy_pt)
      this.videoProxy!.setServerAddress(videoInfo.proxy_server_address)
      this.videoProxy!.setServerRTPPort(videoInfo.proxy_server_rtp)
      this.videoProxy!.setServerRTCPPort(videoInfo.proxy_server_rtcp)

      videoPort = this.videoProxy!.outgoingLocalPort()
      videoSSRC = this.videoProxy!.outgoingSSRC

      if (!response.audio) {
        // a camera without audio (videoOnly) has no audio source to proxy: answer with the defaults, as without a proxy
        audioPort = (audio as SourceResponse).port
        audioSSRC = (audio as SourceResponse).ssrc
      } else if (!this.disableAudioProxy) {
        const audioInfo = response.audio as ProxiedSourceResponse
        this.audioProxy!.setIncomingPayloadType(audioInfo.proxy_pt)
        this.audioProxy!.setServerAddress(audioInfo.proxy_server_address)
        this.audioProxy!.setServerRTPPort(audioInfo.proxy_server_rtp)
        this.audioProxy!.setServerRTCPPort(audioInfo.proxy_server_rtcp)

        audioPort = this.audioProxy!.outgoingLocalPort()
        audioSSRC = this.audioProxy!.outgoingSSRC
      } else {
        const audioInfo = response.audio as SourceResponse

        audioPort = audioInfo.port
        audioSSRC = audioInfo.ssrc
      }
    }
    this.ipVersion = addressVersion // we need to save this in order to calculate some default mtu values later

    // A prepare that settles while streaming is disabled holds no answer: its writer's read is refused as every read while disabled is, and no answer
    // carrying the accessory's keys outlives the release the disable ran. The force-stop it queues ends the session, whose slot would otherwise stay in use
    // until its connection closes, and runs a microtask later so the delegate's prepare callback returns before its STOP arrives.
    if (this.streamingIsDisabled()) {
      callback()
      queueMicrotask(() => this.forceStop())
      return
    }

    callback(undefined, encodeSetupEndpointsResponse({
      status: SetupEndpointsStatus.SUCCESS,
      sessionIdentifier: identifier,
      accessoryAddress: {
        addressVersion,
        address,
        videoRTPPort: videoPort,
        audioRTPPort: audioPort,
      },
      videoSRTPParameters: {
        cryptoSuite: videoCryptoSuite,
        masterKey: videoSRTPKey,
        masterSalt: videoSRTPSalt,
      },
      audioSRTPParameters: {
        cryptoSuite: audioCryptoSuite,
        masterKey: audioSRTPKey,
        masterSalt: audioSRTPSalt,
      },
      videoSSRC,
      audioSSRC,
    }))
  }

  private _updateStreamStatus(status: StreamingStatus): void {
    this.streamStatus = status

    guardedUpdate(this.service.getCharacteristic(Characteristic.StreamingStatus), tlv.encode(StreamingStatusTypes.STATUS, this.streamStatus).toString('base64'))
  }

  /* The Supported Video Stream Configuration value, and each size of it no Apple device reads. A list whose Video Codec Configuration fits the bytes a device
   * reads is sent in the plugin's order, and a longer one leads with the sizes a device selects, which readableOrder puts first.
   */
  private static _supportedVideoStreamConfiguration(videoOptions: VideoStreamingOptions): { unread: readonly Resolution[], value: string } {
    if (!videoOptions.codec) {
      throw new Error('Video codec cannot be undefined')
    }
    if (!videoOptions.resolutions) {
      throw new Error('Video resolutions cannot be undefined')
    }

    let codecParameters = tlv.encode(
      VideoCodecParametersTypes.PROFILE_ID, videoOptions.codec.profiles,
      VideoCodecParametersTypes.LEVEL, videoOptions.codec.levels,
      VideoCodecParametersTypes.PACKETIZATION_MODE, VideoCodecPacketizationMode.NON_INTERLEAVED,
    )

    if (videoOptions.cvoId != null) {
      codecParameters = Buffer.concat([
        codecParameters,
        tlv.encode(
          VideoCodecParametersTypes.CVO_ENABLED, VideoCodecCVO.SUPPORTED,
          VideoCodecParametersTypes.CVO_ID, videoOptions.cvoId,
        ),
      ])
    }

    let video = encodeVideoCodecConfiguration(VideoCodecType.H264, codecParameters, videoOptions.resolutions)

    if (video.value.length > VIDEO_CODEC_CONFIGURATION_READ_LENGTH) {
      video = encodeVideoCodecConfiguration(VideoCodecType.H264, codecParameters, readableOrder(videoOptions.resolutions))
    }

    return {
      unread: video.unread,
      value: tlv.encode(SupportedVideoStreamConfigurationTypes.VIDEO_CODEC_CONFIGURATION, video.value).toString('base64'),
    }
  }

  private checkForLegacyAudioCodecRepresentation(codecs: AudioStreamingCodec[]) { // we basically merge the samplerates here
    const codecMap: Record<string, AudioStreamingCodec> = {}

    for (const codec of codecs.slice()) {
      const previous = codecMap[codec.type]

      if (previous) {
        if (typeof previous.samplerate === 'number') {
          previous.samplerate = [previous.samplerate]
        }

        previous.samplerate = previous.samplerate.concat(codec.samplerate)

        const index = codecs.indexOf(codec)
        if (index >= 0) {
          codecs.splice(index, 1)
        }
      } else {
        codecMap[codec.type] = codec
      }
    }
  }

  private _supportedAudioStreamConfiguration(audioOptions?: AudioStreamingOptions): string {
    // Only AAC-ELD and OPUS are accepted by iOS currently, and we need to give it something it will accept
    // for it to start the video stream.

    const comfortNoise = audioOptions && !!audioOptions.comfort_noise
    // Copies of the list and of its entries: both are changed below, and the options belong to the plugin.
    // They are also shared by all streams of a camera, so a codec added for one stream would be real for the next.
    const supportedCodecs: AudioStreamingCodec[] = (audioOptions?.codecs ?? []).map(codec => ({ ...codec }))
    this.checkForLegacyAudioCodecRepresentation(supportedCodecs)

    if (supportedCodecs.length === 0) { // Fake a Codec if we haven't got anything
      debug('Client doesn\'t support any audio codec that HomeKit supports.')
      this.videoOnly = true

      supportedCodecs.push({
        type: AudioStreamingCodecType.OPUS, // Opus @16K required by Apple Watch AFAIK
        samplerate: [AudioStreamingSamplerate.KHZ_16, AudioStreamingSamplerate.KHZ_24], // 16 and 24 must be supported
      })
    }

    const codecConfigurations: Buffer[] = supportedCodecs.map((codec) => {
      let type: AudioCodecTypes

      switch (codec.type) {
        case AudioStreamingCodecType.OPUS:
          type = AudioCodecTypes.OPUS
          break
        case AudioStreamingCodecType.AAC_ELD:
          type = AudioCodecTypes.AAC_ELD
          break
        case AudioStreamingCodecType.PCMA:
          type = AudioCodecTypes.PCMA
          break
        case AudioStreamingCodecType.PCMU:
          type = AudioCodecTypes.PCMU
          break
        case AudioStreamingCodecType.MSBC:
          type = AudioCodecTypes.MSBC
          break
        case AudioStreamingCodecType.AMR:
          type = AudioCodecTypes.AMR
          break
        case AudioStreamingCodecType.AMR_WB:
          type = AudioCodecTypes.AMR_WB
          break
        default:
          throw new Error(`Unsupported codec: ${codec.type}`)
      }

      const providedSamplerates = (typeof codec.samplerate === 'number'
        ? [codec.samplerate]
        : codec.samplerate).map((rate) => {
        let samplerate
        switch (rate) {
          case AudioStreamingSamplerate.KHZ_8:
            samplerate = AudioSamplerate.KHZ_8
            break
          case AudioStreamingSamplerate.KHZ_16:
            samplerate = AudioSamplerate.KHZ_16
            break
          case AudioStreamingSamplerate.KHZ_24:
            samplerate = AudioSamplerate.KHZ_24
            break
          default:
            console.log('Unsupported sample rate: ', codec.samplerate)
            samplerate = -1
        }
        return samplerate
      }).filter(rate => rate !== -1)

      if (providedSamplerates.length === 0) {
        throw new Error('Audio samplerate cannot be empty!')
      }

      const audioParameters = tlv.encode(
        AudioCodecParametersTypes.CHANNEL, Math.max(1, codec.audioChannels || 1),
        AudioCodecParametersTypes.BIT_RATE, codec.bitrate || AudioBitrate.VARIABLE,
        AudioCodecParametersTypes.SAMPLE_RATE, providedSamplerates,
      )

      return tlv.encode(
        AudioCodecConfigurationTypes.CODEC_TYPE, type,
        AudioCodecConfigurationTypes.CODEC_PARAMETERS, audioParameters,
      )
    })

    return tlv.encode(
      SupportedAudioStreamConfigurationTypes.AUDIO_CODEC_CONFIGURATION, codecConfigurations,
      SupportedAudioStreamConfigurationTypes.COMFORT_NOISE_SUPPORT, comfortNoise ? 1 : 0,
    ).toString('base64')
  }

  // Releases the Setup Endpoints answer every connection holds, at each boundary that ends or bounds the answers a session made.
  private releaseSetupEndpointsAnswers(): void {
    this.service.getCharacteristic(Characteristic.SetupEndpoints).releaseTransientAnswers()
  }

  private resetSelectedStreamConfiguration(): void {
    this.selectedConfiguration = tlv.encode(
      SelectedRTPStreamConfigurationTypes.SESSION_CONTROL, tlv.encode(
        SessionControlTypes.COMMAND, SessionControlCommand.SUSPEND_SESSION,
      ),
    ).toString('base64')
    guardedUpdate(this.service.getCharacteristic(Characteristic.SelectedRTPStreamConfiguration), this.selectedConfiguration)
  }

  /**
   * @private
   */
  serialize(): RTPStreamManagementState {
    return {
      id: this.id,
      active: !!this.service.getCharacteristic(Characteristic.Active).value,
    }
  }

  /**
   * @private
   */
  deserialize(serialized: RTPStreamManagementState): void {
    assert(serialized.id === this.id, `Tried to initialize RTPStreamManagement ${this.id} with data from management with id ${serialized.id}!`)

    guardedUpdate(this.service.getCharacteristic(Characteristic.Active), serialized.active)
  }

  /**
   * @private
   */
  setupStateChangeDelegate(delegate?: StateChangeDelegate): void {
    this.stateChangeDelegate = delegate
  }
}
