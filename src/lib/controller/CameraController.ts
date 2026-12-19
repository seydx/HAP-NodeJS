/* global NodeJS */
import type { SessionIdentifier, WithUUID } from '../../types.js'
import type {
  CameraRecordingConfiguration,
  CameraRecordingOptions,
  CameraStreamingOptions,
  PrepareStreamRequest,
  PrepareStreamResponse,
  RecordingManagementServices,
  RecordingManagementState,
  RecordingPacket,
  Resolution,
  RTPStreamManagementState,
  SnapshotRequest,
  StreamingRequest,
} from '../camera/index.js'
import type { MotionZonesManagementOptions, MotionZonesManagementState } from '../camera/MotionZonesManagement.js'
import type { MultiTierStreamManagementOptions, MultiTierStreamManagementState } from '../camera/MultiTierStreamManagement.js'
import type { OperatingModeChange, OperatingModeState, StreamingEnabledChange } from '../camera/OperatingModePolicy.js'
import type { BufferRecording, RecordedKeepers } from '../camera/recording/BufferRecorder.js'
import type { CMAFRecordingServices } from '../camera/recording/CMAFRecordingManagement.js'
import type {
  CameraKeyframe,
  CameraSnapshotRequest,
  CameraVideoSensor,
  MultiTierStreamingOptions,
  SensorStreamTiers,
  SnapshotFetchRequest,
  SnapshotRefusal,
  ValidatedVideoSensors,
} from '../camera/StreamingOptions.js'
import type { WebRTCStreamingOptions, WebRTCStreamManagementOptions, WebRTCStreamManagementState } from '../camera/WebRTCStreamManagement.js'
import type { CharacteristicChange } from '../Characteristic.js'
import type { HDSProtocolSpecificErrorReason } from '../datastream/index.js'
import type {
  CameraCapabilities,
  CameraGlobalOperatingMode,
  CameraMotionZones,
  CameraMultiTierRTPStreamManagement,
  CameraOperatingMode,
  CameraRecordingManagement,
  CameraRTPStreamManagement,
  CameraWebRTCStreamManagement,
  DataStreamTransportManagement,
  Doorbell,
  Microphone,
  MotionSensor,
  OccupancySensor,
  Speaker,
} from '../definitions/index.js'
import type { ControllerAccessoryContext, ControllerIdentifier, ControllerServiceMap, SerializableController, StateChangeDelegate } from './Controller.js'

import { Buffer } from 'node:buffer'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'

import createDebug from 'debug'

import { longestReach, TierBuffer } from '../camera/buffer/CameraBuffer.js'
import { TierKeeper } from '../camera/buffer/TierKeeper.js'
import { CAPABILITY_KEY_PREFIX } from '../camera/capabilityKeys.js'
import { CameraReporter } from '../camera/diagnostics/CameraReporter.js'
import { debugChannel } from '../camera/diagnostics/debugChannels.js'
import { GlobalOperatingMode } from '../camera/GlobalOperatingMode.js'
import {
  EventTriggerOption,
  RecordingManagement,
  RTPStreamManagement,
} from '../camera/index.js'
import { MotionAttribution } from '../camera/MotionAttribution.js'
import { MotionZonesManagement } from '../camera/MotionZonesManagement.js'
import { MultiTierStreamManagement } from '../camera/MultiTierStreamManagement.js'
import { OperatingModePolicy, writeSensorStatusActive } from '../camera/OperatingModePolicy.js'
import { BufferRecorder, recordingConsent, validateBufferRecordingOptions } from '../camera/recording/BufferRecorder.js'
import { CMAFRecordingManagement } from '../camera/recording/CMAFRecordingManagement.js'
import { ServedRecordings } from '../camera/recording/ServedRecording.js'
import { SensorRegistry } from '../camera/SensorRegistry.js'
import { settleWithin } from '../camera/session/settleWithin.js'
import { isPictureSize, ResourceRequestReason, validateVideoSensors } from '../camera/StreamingOptions.js'
import { TierTable } from '../camera/TierTable.js'
import { WebRTCEngine } from '../camera/webrtc/WebRTCEngine.js'
import { WEBRTC_MINIMUM_SESSIONS, webRTCMaxSessions, WebRTCStreamManagement } from '../camera/WebRTCStreamManagement.js'
import { Characteristic, CharacteristicEventTypes } from '../Characteristic.js'
import { HAPStatus } from '../HAPServer.js'
import { RecordingProvisioning } from '../model/RecordingProvisioning.js'
import { Service } from '../Service.js'
import { counted } from '../util/counted.js'
import { DisposableStack } from '../util/disposableStack.js'
import { guardedUpdate } from '../util/guardedUpdate.js'
import { HapStatusError } from '../util/hapStatusError.js'
import { onAbort } from '../util/onAbort.js'
import { onCharacteristic } from '../util/onCharacteristic.js'
import { isThenable, logDelegateFailure } from '../util/promise-utils.js'
import { guardValues } from '../util/valueGuard.js'
import { DefaultControllerType } from './Controller.js'
import { dispatchEvent } from './eventDispatch.js'

const debug = createDebug('HAP-NodeJS:Camera:Controller')

// The channel of a camera's debug events under the controller's debug name, which a camera with the capabilities block publishes on and a legacy camera,
// whose lines the debug package writes under the same name, never does.
const CONTROLLER_DEBUG = debugChannel('HAP-NodeJS:Camera:Controller')

// What the debug event of a start withdrawn as the camera goes out of service says became of it.
const OUT_OF_SERVICE = 'as the camera went out of service: every join waiting on it is refused'

// Every state a plugin may state of its camera's source.
const SOURCE_STATES: readonly CameraSourceState[] = ['available', 'recovering', 'away']

// Joins the sizes a warning names into one phrase, as "1920x1440 at 15 fps, 1600x1200 at 15 fps, or 320x180 at 30 fps".
const RESOLUTION_LIST = new Intl.ListFormat('en', { type: 'disjunction' })

// The status a resource request's snapshot is refused with for each cause the snapshot gate of a camera with the capabilities block answers.
const SNAPSHOT_STATUSES: Readonly<Record<SnapshotRefusal, HAPStatus>> = {
  'not allowed': HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE,
  'out of service': HAPStatus.SERVICE_COMMUNICATION_FAILURE,
}

/**
 * One capability's part in restoring a camera's service map: it adopts the services the map holds under its keys, creates the ones it lacks and
 * removes the ones its configuration leaves out, mutating the map in place, and answers whether it changed the map.
 */
type ServiceMapReconciler = (serviceMap: CameraControllerServiceMap) => boolean

// The keepers of one configuration of a camera with the capabilities block, one for each video tier the library holds itself: every keeper, those of the
// tiers each recorded sensor records, by the sensor's UUID in lowercase, in the lists its recorder drives their recording reason by, and those of the
// tiers marked keepRunning, whose keepRunning reason the controller drives.
interface Keepers {
  readonly every: readonly TierKeeper[]
  readonly listed: readonly TierKeeper[]
  readonly recorded: ReadonlyMap<string, RecordedKeepers>
}

// The keepers of a camera that holds no tier: a legacy camera's, and every camera's before its configuration and after its removal.
const NO_KEEPERS: Keepers = {
  every: [],
  listed: [],
  recorded: new Map(),
}

// One snapshot's fetch, as a resource request or the data stream hands it to the controller: the picture's size and the request's reason, which every fetch
// carries, the video sensor a data stream open names where the camera lists it, the camera's name for its lines, and the signal of whoever asked, which a
// legacy handler is never handed.
interface SnapshotFetch extends SnapshotFetchRequest {
  readonly accessoryName?: string
  readonly signal?: AbortSignal
}

// The rule the microphone and the speaker share: a wanted service is adopted from the map or created and inserted, and a saved one the camera does not
// want is deleted.
function reconcileAudioService<K extends 'microphone' | 'speaker'>(
  serviceMap: CameraControllerServiceMap,
  key: K,
  wanted: boolean,
  create: () => NonNullable<CameraControllerServiceMap[K]>,
): { service?: CameraControllerServiceMap[K], modified: boolean } {
  const saved = serviceMap[key]

  if (wanted) {
    if (saved) {
      return { service: saved, modified: false }
    }

    const service = create()
    serviceMap[key] = service
    return { service, modified: true }
  }

  if (saved) {
    delete serviceMap[key]
    return { modified: true }
  }

  return { modified: false }
}

// A motion or occupancy sensor the camera builds, active from the start, at a construct and at a restore alike. A sensor the camera adopts or the plugin
// supplies takes its Status Active at the camera's first context, which means the camera's construct and its restore write none to it.
function activeSensor<S extends MotionSensor | OccupancySensor>(sensor: S): S {
  sensor.setCharacteristic(Characteristic.StatusActive, true)

  return sensor
}

// Writes an audio service's Mute only where the characteristic holds another value. A HomeKit write, whose characteristic has taken the written value
// by the time the setter runs, fires its one change and no second.
function writeMute(service: Microphone | Speaker | undefined, muted: boolean): void {
  const mute = service?.getCharacteristic(Characteristic.Mute)

  if (mute && (mute.value !== muted)) {
    guardedUpdate(mute, muted)
  }
}

// A service map reordered in place: the leading keys it holds first, in the order given, and every other key after them in its present order, a key whose
// value is undefined among them. The map is reordered rather than copied, because a restore answers the accessory with the map it was handed.
function orderServiceMap(serviceMap: ControllerServiceMap, leading: readonly string[]): void {
  const rank = (key: string): number => {
    const index = leading.indexOf(key)
    return index === -1
      ? leading.length
      : index
  }

  // The sort is stable: every other key keeps its order, and an object's own keys take a new order only by being deleted and inserted again.
  const entries = Object.entries(serviceMap).sort(([left], [right]) => rank(left) - rank(right))

  for (const [key] of entries) {
    delete serviceMap[key]
  }

  for (const [key, service] of entries) {
    serviceMap[key] = service
  }
}

// A restore reads a persisted record only when it is a plain object. A hand-edited or partial state restores what it holds rather than throwing into the
// storage's factory reset.
function isPlainObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// One stream family's record: none for a camera with no management and no restored record, which writes no field, and otherwise each management's slice written over the
// record the last restore read, which keeps the state of a video sensor missing from the plugin's inventory.
function serializeSlices<State>(managements: ReadonlyMap<string, { serialize: () => State }>, restored?: Record<string, State>): Record<string, State> | undefined {
  if (managements.size === 0 && !restored) {
    return undefined
  }

  const record = { ...restored }

  for (const [sensorUUID, management] of managements) {
    record[sensorUUID] = management.serialize()
  }

  return record
}

// One stream family's restore: the record is kept only when it is a plain object, and each management applies its own slice under the same guard.
function deserializeSlices<State>(managements: ReadonlyMap<string, { deserialize: (state: State) => void }>, record: unknown): Record<string, State> | undefined {
  const restored = isPlainObject(record)
    ? record as Record<string, State>
    : undefined

  for (const [sensorUUID, management] of managements) {
    const slice = restored?.[sensorUUID]

    if (isPlainObject(slice)) {
      management.deserialize(slice)
    }
  }

  return restored
}

/**
 * The video tiers a recording from the camera buffer records, one to four, each the `id` the plugin gives a tier of the recording's sensor whose use is
 * `'both'` or `'record'`, a tier no viewer is offered among them, in the order its sensor lists them, as the recording events and the plugin's
 * `shouldRecord` are handed them.
 *
 * @group Camera
 */
export type CameraRecordingTierIds = readonly [number] | readonly [number, number] | readonly [number, number, number] | readonly [number, number, number, number]

/**
 * How a camera with the camera capabilities block records from its camera buffer, the block's `recording` option, which holds what is the camera's: its
 * prebuffer and its `shouldRecord`. The camera records every video sensor that has a tier whose use is `'both'` or `'record'`, which a tier that states no
 * use takes as `'both'`, as {@link CameraVideoTierOptions.use} sets out, and records each such tier, buffered or on demand. A plugin leaves a sensor out by
 * giving every one of its tiers the use `'view'`: that sensor is viewed alone. A hub opens one recording for each sensor of a camera of more than one,
 * whichever saw the motion, and the camera records each sensor's under its own recording and uploads each one's clips apart. A buffered tier is kept
 * running while recording is allowed, and each recording reaches back the camera's `prebuffer` on it. A tier on demand, for a camera that cannot keep its
 * streams open, has its stream started at a hub's recording open. A recorded tier is buffered where the camera states a prebuffer and the tier does not
 * state {@link CameraVideoTierOptions.recordOnDemand} true, and is on demand otherwise, which means one sensor can be buffered and another on demand. A
 * block that leaves the option out, or gives it empty, records each such tier on demand, and one that gives `false` in its place records nothing, as
 * {@link CameraCapabilitiesOptions.recording} sets out.
 *
 * A hub's recording of a sensor is served from that sensor's served tier: the best buffered tier it records of the sensor, or the best tier it records
 * of the sensor where none is buffered, the best being the one with the most pixels, the higher bitrate deciding between two of one size. A sensor with a
 * buffered tier therefore always serves from one, and its served tier is on demand only where every tier the camera records of it is. A recording served
 * from an on-demand tier opens at that tier's first decodable keyframe, the lead-up's first where the stream brings one, and carries that lead-up. A
 * recording served from a buffered tier opens at once on its camera buffer, and each tier it records on demand begins as its stream brings a keyframe.
 *
 * A camera records no two tiers of one quality of one sensor, and each tier it records costs its stream: each buffered tier's stream, on every sensor it
 * records, is kept running while recording is allowed, and each on-demand tier's stream is started at each recording open of its sensor, which, where the
 * served tier is on demand, falls inside the hub's wait for the recording's first picture. A plugin gives the use `'view'` to a tier the camera need not
 * record.
 *
 * Such a camera uploads each clip a hub commands from the streams of the tiers it records of the clip's sensor, the served tier's first, and the stream of
 * each tier it records carries the formats Apple's HomeKit Secure Video guide requires: HEVC video, at up to 3840x2160 and 24 or 30 frames per second, and
 * Opus audio captured at 16 or 24 kHz. The guide also gives target bitrates, and says the maximums should not be exceeded: 4K at 4500 kbps average and
 * 5000 maximum, 2K at 2800 and 3000, 1080p at 1700 and 1800.
 * Apple's service refuses a segment that is too large, and the rest of that clip is not uploaded. This testing shows 10 MB is the cap on a segment that
 * service takes, which is why the camera holds each segment under it: it cuts a segment at a keyframe before it reaches that cap, and a stretch from one
 * keyframe to the next that alone reaches the cap leaves as it stands, with a `segment-over-cap` problem on the camera's channel.
 *
 * @group Camera
 */
export interface CameraBufferRecordingOptions {
  /**
   * Whether the camera buffers the tiers it records, and how far back each recording reaches on a buffered tier before a hub asks for it, in milliseconds.
   * `true` buffers at 5000 milliseconds, and a whole number from 1 to 30000 buffers at that length. Left out, `false` or 0, the camera records each tier on
   * demand. The library keeps each buffered tier running while the user's switch allows recording and the camera is in service, and, where its served
   * tier is buffered, declines a hub's recording until the camera buffer holds this much of it. The library starts each tier on demand at a hub's recording
   * open, the served tier's first where it is one of them, and holds each while a recording is open or Motion Detected reads raised. A camera whose served
   * tier is on demand has about 11 seconds from a hub's open to its first picture before the hub closes the recording with the reason TIMEOUT. The camera
   * controller's constructor throws a `TypeError` for any other value: a negative number, a fraction, a number above 30000, `NaN`, and a value of any other type.
   */
  prebuffer?: boolean | number
  /**
   * Whether the camera records a hub's recording, asked once for each open a hub makes, the camera in service and, where its served tier is buffered,
   * its camera buffer ready, before the library answers the hub's open, with what the `recording-started` event would carry, and answered on the spot. A
   * hub opens one recording for each sensor of a camera that records more than one, milliseconds apart, and the function is asked at each sensor's open,
   * the start naming its `sensorUUID`. It is asked before the stream of any tier the camera records on demand starts, which means a declined recording
   * wakes no such stream. `false` declines the recording, which the library refuses in its answer to the open as busy, raising no problem and no
   * recording event, and `true` records it.
   *
   * An `AbortSignal` records the recording until the signal aborts, and the library then ends each recording the signal answered and no other: its
   * segment in progress goes to the hub as its last fragment, and `recording-ended` tells of it with the outcome `'aborted'`. One signal answered for
   * several sensors' opens ends each of their recordings, and a plugin that ends one sensor's recording alone keeps a signal of its own for each
   * `sensorUUID`. The end comes in the microtask after `abort()`
   * returns, never inside it. A signal that has aborted already declines the recording as `false` does, and one that aborts after the hub's open is
   * answered but before `recording-started` has reached every listener ends the recording as it starts, before any video is sent. A signal that has
   * aborted declines every later open it answers, with no problem raised: the signal of a plugin's own event ends the open recording as the event ends
   * and declines the open a hub makes after it with the same answer, and a plugin that ends one recording and records the next answers a new signal at
   * each open, one signal for each recording ending that recording alone. The library reads nothing of the signal's reason. This is the one signal a
   * plugin hands the library, where each of the camera's other signals goes from the library to the plugin. `AbortSignal.timeout` bounds a recording's
   * length, and `AbortSignal.any` joins that bound to the plugin's own event.
   *
   * Ending a recording departs from the HomeKit Accessory Protocol specification, which has the accessory keep recording for as long as the hub's data
   * stream session is active (section 10.6.3). A hub keeps everything the recording sent, its last fragment among it, and does not take the end as the end
   * of its event: in testing it left the stream open, which the library closes itself once its close wait has passed, finalized the clip, and with Motion
   * Detected still raised asked for another recording about 19 seconds after the end, once, which a signal that has aborted declines. With Motion Detected
   * cleared as the recording ended it asked for none. The signal writes nothing to Motion Detected, and a plugin clears it with the end.
   *
   * Any other answer, a promise among them, records the recording with a `plugin-failure` problem on the camera's channel once for each configuration of
   * the camera, and a throw records it with one at each call, each printed where nothing subscribes to that channel. Whatever the answer, a recording
   * whose call stopped the recorder is refused the same way as one answered `false`: the camera left service, even for a moment, the function stating its
   * source away or unpublishing its accessory, recording was turned off, the camera was switched off or manually disabled, or the camera was reset or
   * removed. The camera controller's constructor throws a `TypeError` for a value that is not a function.
   */
  shouldRecord?: (start: CameraRecordingStart) => boolean | AbortSignal
}

/**
 * The options of a camera controller, in the form the camera capabilities block decides: a camera with the block takes
 * {@link CameraControllerCapabilitiesOptions}, streams through the block's multi-tier and WebRTC services and records from its camera buffer unless the
 * block's `recording` is `false`, and a
 * camera without it takes {@link CameraControllerLegacyOptions}, streams through its legacy stream management and records through a plugin's recording
 * delegate when it gives the top-level `recording` option. The types refuse a member of the other form, and so does the camera controller's constructor.
 *
 * @group Camera
 */
export type CameraControllerOptions = CameraControllerLegacyOptions | CameraControllerCapabilitiesOptions

/**
 * What a plugin states of its camera's source through {@link CameraController.updateSourceState}, for the camera as a whole: `available`, the source
 * reachable; `away`, the source unreachable, which takes the camera out of service until the plugin states it available; and `recovering`, the source
 * reconnecting, which holds every running tier through the reconnect for up to 30 seconds, and which stated while the camera is away means available.
 *
 * @group Camera
 */
export type CameraSourceState = 'available' | 'recovering' | 'away'

/**
 * The sensors a camera controller creates and maintains, or adopts from the plugin, beside the camera's streams.
 *
 * You may either specify and provide the desired {@link Service}s or specify their creation and maintenance using a `boolean` flag.
 * In this case the controller will create and maintain the service for you.
 * Otherwise, when you supply an already created instance of the {@link Service}, you are responsible yourself to manage the service
 * (e.g. creating, restoring, adding to the accessory, ...).
 *
 * The services can be accessed through the documented property after the call to {@link Accessory.configureController} has returned.
 *
 * The camera owns every motion and occupancy link on its recording service. At every start it links the sensors stated here to that service and unlinks any
 * other motion or occupancy sensor from it, one a plugin linked there by hand among them. A sensor of the plugin's own stays on its accessory once unlinked. A
 * motion sensor that should start recordings is stated here.
 *
 * @group Camera
 */
export interface CameraSensorOptions {
  /**
   * Define if a {@link Service.MotionSensor} should be created/associated with the controller.
   *
   * You may access the created service via the {@link CameraController.motionService} property to configure listeners.
   *
   * ## HomeKit Secure Video:
   *
   * If supplied, this sensor will be used as a {@link EventTriggerOption.MOTION} trigger, which the legacy recording options' supported configuration
   * advertises. A camera that gives no such options advertises no trigger.
   * The characteristic {@link Characteristic.StatusActive} will be added, which is used to enable or disable the sensor.
   *
   * On a camera with the camera capabilities block the controller also adds {@link Characteristic.ContributingSensors} and
   * {@link Characteristic.MotionEnabled} to the sensor. The plugin reports motion by writing the sensor's {@link Characteristic.MotionDetected}, the one
   * supported way as on a camera without the block, through `updateValue`, `setValue`, `sendEventNotification`, the service's `updateCharacteristic` or
   * `setCharacteristic`, or a read handler's answer, or through {@link CameraController.updateMotionDetected} where it names the video sensors that saw
   * the motion. The library reports Motion Enabled, clears standing motion as Motion Enabled turns off and holds back the motion any of them writes while Motion Enabled
   * is off, which means that motion is never stored and never sent to a hub. A plugin keeps the Motion Enabled the controller adds, because one
   * it replaces with a fresh characteristic becomes the switch's source at that characteristic's value, with no `operating-mode-change` event. The
   * controller added Contributing Sensors and Motion Enabled when the camera ran with the block, and it removes them from any motion sensor, a plugin's
   * own among them, when the camera returns without the block at a restart or a replacement.
   *
   * The controller takes this sensor once, as it is configured, and follows no sensor removed from its accessory or added in its place. A plugin
   * keeps the sensor it gave for the controller's life. On a camera with the block the same holds for the sensor's
   * {@link Characteristic.MotionDetected}: one a plugin puts in its place carries neither the library's motion listener nor the Motion Enabled guard,
   * and one stripped of its listeners keeps the guard alone.
   *
   * A camera with the camera capabilities block that records needs this sensor, since a hub starts its recordings at motion, which is why the camera
   * controller's constructor throws a `TypeError` for such a camera whose `motion` is missing or `false`, unless the camera is a doorbell, whose press
   * starts them. A camera with the block whose own `recording` option is `false` needs none.
   */
  motion?: Service | boolean
  /**
   * Define if a {@link Service.OccupancySensor} should be created/associated with the controller.
   *
   * You may access the created service via the {@link CameraController.occupancyService} property to configure listeners.
   *
   * ## HomeKit Secure Video:
   *
   * The characteristic {@link Characteristic.StatusActive} will be added, which is used to enable or disable the sensor.
   *
   * The controller takes this sensor once, as it is configured, as it takes the motion sensor, and follows no sensor removed from its accessory or
   * added in its place.
   */
  occupancy?: Service | boolean
}

/**
 * The options of a camera without the camera capabilities block, which streams through its legacy stream management and records through a plugin's
 * recording delegate when it gives the top-level `recording` option. The camera controller's constructor throws a `TypeError` for a missing `delegate`
 * or `streamingOptions`.
 *
 * @group Camera
 */
export interface CameraControllerLegacyOptions {
  /**
   * Amount of parallel camera streams the accessory is capable of running.
   * According to the official HAP specification, non SecureVideo cameras have a minimum required amount of 2 (but 1 is also fine).
   * Secure Video cameras just expose 1 stream.
   *
   * Default value: 1
   */
  cameraStreamCount?: number

  /**
   * Delegate which handles the actual RTP/RTCP video/audio streaming and Snapshot requests.
   */
  delegate: CameraStreamingDelegate

  /**
   * Options regarding video/audio streaming
   */
  streamingOptions: CameraStreamingOptions

  /**
   * When supplying this option, it will enable support for HomeKit Secure Video.
   * This will create the {@link Service.CameraRecordingManagement}, {@link Service.CameraOperatingMode}
   * and {@link Service.DataStreamTransportManagement} services.
   *
   * NOTE: The controller only initializes the required characteristics for the {@link Service.CameraOperatingMode}.
   *   You may add optional characteristics, if required, by accessing the service directly `CameraController.recordingManagement.operatingModeService`.
   *
   * A camera with the camera capabilities block takes no such option: it records from its camera buffer with these services, or records nothing and
   * publishes none of them, as the block's own `recording` option sets out. The camera controller's constructor throws a `TypeError` for this option
   * given beside the block, whatever its value, and for this option without its legacy recording options.
   */
  recording?: {
    /**
     * Options regarding Recordings (Secure Video): the legacy recording configurations the camera offers for a HomeKit controller to select. The camera
     * records through them alone, and its controller's constructor throws a `TypeError` when they are missing.
     */
    options: CameraRecordingOptions

    /**
     * Delegate which handles the audio/video recording data streaming on motion.
     */
    delegate: CameraRecordingDelegate
  }

  /**
   * This config section configures optional sensors for the camera.
   * It e.g. may be used to set up a {@link EventTriggerOption.MOTION} trigger when configuring Secure Video.
   */
  sensors?: CameraSensorOptions

  /**
   * A camera without the camera capabilities block takes none, and the types refuse it here.
   */
  cameraCapabilities?: never
}

/**
 * The options of a camera with the camera capabilities block, which streams through the block's multi-tier and WebRTC services and records from its camera
 * buffer unless the block's `recording` is `false`. The camera controller's constructor throws a `TypeError` for a top-level `recording`, whatever its
 * value, `delegate`, `streamingOptions` or `cameraStreamCount` given beside the block, and for a camera with the block that records whose `sensors.motion`
 * is missing or `false`, unless the camera is a doorbell.
 *
 * Such a camera reports through Node's diagnostics channels. Each of its problems, a failure of the plugin's code or of the library's own among them, is a
 * {@link CameraProblem} published on the camera's channel, which a plugin hears through {@link onCameraProblem} and a tool through the channel
 * {@link cameraProblemsChannel} names, each by the UUID of the camera's accessory. Where that channel has no subscriber, the library prints the problem's
 * sentence at its level, opened by the camera's name in brackets, or bare while the camera holds no accessory yet. A problem raised while the camera
 * restores its saved state before its accessory hands it a context is held and reported once that context arrives, or bare at the end of that step where
 * none arrives. Every other line of its own is a debug event on the channel named exactly as its debug name, `HAP-NodeJS:Camera:Tier` among them, which
 * every camera shares: each event carries `accessoryUUID`, absent while the camera holds no accessory, `kind` and `sentence` by promise, and every field of
 * these events is promised too: `recording-ended` on `HAP-NodeJS:Camera:BufferRecorder` carries `dropped`, `outcome`, `seconds`, `segments`, `sensorUUID`,
 * `streamId` and `tierIds`, its `seconds` the length of the video in the segments it counts, the prebuffer among them where the camera keeps one, and
 * `reason`, the reason a hub named as it closed the recording, present only where a hub's close ended it, and `clip-finalized` on
 * `HAP-NodeJS:Camera:CMAFRecording` carries `clipID`, `seconds` and `segments`, its `seconds` the durations its media playlist states for the segments it
 * uploaded, summed. A sentence's wording is never a promise, and every other event's kind and details are free to change in any release. The library
 * prints each event's sentence under the debug name it is published on, where the DEBUG setting named that name as the library loaded. A subscriber on
 * such a channel is called inside the library's own work as each event is published, as {@link cameraProblemsChannel} states of a camera's problems
 * channel: it must not call back into the camera, and a throw from it is an uncaught exception, which ends a Homebridge bridge. The recording
 * management's lines that every camera writes, a recording stream's and those under `HAP-NodeJS:HKSV` among them, reach the console and the debug
 * package as a camera without the block writes them.
 *
 * @group Camera
 */
export interface CameraControllerCapabilitiesOptions {
  /**
   * The camera's Camera Capabilities feature set, which a hub discovers through the {@link Service.CameraCapabilities} service. A camera with it records
   * from its camera buffer, as the block's own `recording` option sets out, and is advertised with its recording services, the
   * {@link Service.CameraBufferManagement}, {@link Service.CameraKeyManagement} and {@link Service.CameraClientCertificateManagement} services among them,
   * through which a hub provisions the camera and commands the uploads of the recordings it serves, unless that option is `false`, which records nothing
   * and publishes none of them.
   */
  cameraCapabilities: CameraCapabilitiesOptions

  /**
   * The camera's sensors, its motion sensor among them, which a camera with the block that records needs unless it is a doorbell.
   */
  sensors?: CameraSensorOptions

  // A camera with the camera capabilities block streams through the block and takes none of the legacy form's members. The types refuse each here.
  cameraStreamCount?: never
  delegate?: never
  streamingOptions?: never
  recording?: never
}

/**
 * The camera capabilities block: the camera's video sensors, its multi-tier streaming, its snapshot function and its WebRTC, minimums and recording
 * settings, from which the library builds every service and value of the camera's Camera Capabilities feature set.
 *
 * @group Camera
 */
export interface CameraCapabilitiesOptions {
  /**
   * The camera's video sensors, each stated once as an entry the library derives the sensor's Camera Capabilities, its stream services and its zones
   * service from, every value only the library chooses filled in. The camera lists them in this order, the first labelled Primary and the rest Generic,
   * in Camera Capabilities and in its stream services alike. A controller on iOS 27.3 shows every sensor, opens each one's streams at a view and lets the
   * viewer change between them, starting with the first.
   *
   * The camera controller's constructor throws a `TypeError`, naming the member and the sensor or the tier, for a `videoSensors` that is not an array or
   * is empty, an entry that is not an object, naming its index in this list, a sensor UUID that is not a UUID or that two sensors share, either naming
   * the sensor's index in this list, a sensor whose `tiers` is missing or empty, a sensor without `audio` or without `audio.bitrate`, an `audio.source`
   * that is neither `'shared'` nor `'tier'`, a sensor without `dimensions`, a `motionZones` that is not a function, an `intent` that is not a sensor
   * intent, a tier that is not an object, naming its index in `tiers`, two tiers of one sensor sharing an `id`, a `quality` that is not a video quality, a
   * `keepRunning` that is not a boolean, a `use` that is not `'view'`, `'record'` or `'both'`, a `recordOnDemand` that is not a boolean, a `keepRunning`
   * on a tier whose use is `'record'`, a `recordOnDemand` on a tier whose use is `'view'`, a `peakBitrate` below its `bitrate`, a sensor whose every
   * tier's use is `'record'`, tiers the stream tier codec cannot encode, then, where the camera records, once the `recording` option's prebuffer is read,
   * two tiers of one sensor the camera records of one quality and a camera whose every tier on every sensor has the use `'view'`, and last a
   * configuration Camera Capabilities cannot encode.
   *
   * @example
   * A camera of one sensor, whose best tier runs while the user's switch allows streaming and the camera is in service, its accessory published and its
   * source not stated away, which records its two best tiers and offers its least to viewers alone, whose zones go to the plugin's detector, and whose
   * motion sensor the controller creates:
   *
   * ```ts
   * const camera = new hap.CameraController({
   *   cameraCapabilities: {
   *     snapshot: async (request, signal): Promise<Buffer> => await device.snapshot(request, { signal }),
   *     streaming: { delegate },
   *     videoSensors: [{
   *       audio: { bitrate: 24 },
   *       dimensions: { height: 2160, width: 3840 },
   *       intent: hap.CameraSensorIntent.MAIN,
   *       motionZones: async (zones, reason, signal): Promise<void> => detector.setZones(zones, { signal }),
   *       tiers: [
   *         { bitrate: 4500, frameRate: 30, height: 2160, id: 1, keepRunning: true, quality: hap.CameraVideoQuality.HIGH, width: 3840 },
   *         { bitrate: 768, frameRate: 30, height: 720, id: 2, quality: hap.CameraVideoQuality.MEDIUM, width: 1280 },
   *         { bitrate: 180, frameRate: 15, height: 360, id: 3, quality: hap.CameraVideoQuality.LOW, use: 'view', width: 640 },
   *       ],
   *       uuid: hap.uuid.generate(device.mac),
   *     }],
   *   },
   *   sensors: { motion: true },
   * })
   * ```
   */
  videoSensors: CameraVideoSensor[]
  /**
   * The camera's multi-tier streaming: the one delegate every sensor's tiers report their demand to, and the bound on each sensor's sessions. The camera
   * controller's constructor throws a `TypeError` for a `streaming` that is not an object, a delegate without a `tierDemandStarted` function and a
   * `maxSessions` that is not a positive integer.
   */
  streaming: MultiTierStreamingOptions
  /**
   * The camera's snapshots: called for each snapshot a hub asks that the library lets through, over the data stream or a resource request, for the video
   * sensor a hub's open over the data stream names, or the camera's first where the open names none or a sensor the camera does not list and for every
   * resource request, and handed the request's size and reason, that sensor's UUID and what {@link CameraController.latestKeyframe} answers for it. The
   * library refuses a snapshot without calling the function while streaming is not allowed, with HomeKit Camera Active off, the global Streaming Enabled
   * off or the camera manually disabled, answering a resource request with HAP status -70412 and the data stream with the reason Not Allowed. It refuses
   * an event snapshot while Event Snapshots Active is off, a periodic one while Periodic Snapshots Active is off and one naming no reason while either is
   * off, each as it refuses one while streaming is not allowed. While the camera is out of service, its accessory not published or its source stated away,
   * it refuses a snapshot without calling the function as well, answering a resource request with HAP status -70402, the communication failure, and the
   * data stream with the reason Busy. A request of any size but a positive whole number of pixels each way is refused without the call too. The function
   * answers a promise of the JPEG picture at the asked size. A throw, a rejection and an answer that is no `Buffer` of at least one octet each fail the
   * snapshot with one `plugin-failure` problem on the camera's channel, printed where nothing subscribes, and a rejection that follows the library's own
   * abort of the signal raises none.
   *
   * The signal is aborted at the snapshot's bound of 25 seconds, when whoever asked is gone and at the camera's removal, and at no other moment, which means a
   * factory reset aborts none and neither does anything after the snapshot is answered. A function that has not answered at 8 seconds raises a
   * `plugin-failure` problem and one that has not answered at the bound raises a second, where the library warns at each for a legacy handler. A listener
   * on the signal runs outside the library's guard: a throw from it is an uncaught exception that ends the process. A child process started with
   * the signal raises an error when the signal aborts, which ends the process where the plugin listens for no `error` on that child process, and a write
   * still going to that child's input then fails with an error on the input, which ends the process where the plugin listens for none there. The camera
   * controller's constructor throws a `TypeError` for a `snapshot` that is not a function.
   *
   * @example
   * A snapshot decoded from the newest keyframe where the library hands one, and fetched from the camera where it does not:
   *
   * ```ts
   * snapshot: async ({ height, keyframe, width }, signal): Promise<Buffer> => {
   *   if (!keyframe) {
   *     return await device.fetchSnapshot({ height, signal, width })
   *   }
   *
   *   // The child is started with the signal, and an abort ends it with an error, which the wait on its close takes as its rejection.
   *   const ffmpeg = spawn('ffmpeg', ['-i', 'pipe:0', '-frames:v', '1', '-s', `${width}x${height}`, '-f', 'mjpeg', 'pipe:1'], { signal })
   *   const chunks: Buffer[] = []
   *
   *   ffmpeg.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
   *   // An abort can fail a write still going to the child's input, and an error there ends the process unless a listener hears it.
   *   ffmpeg.stdin.on('error', () => undefined)
   *   ffmpeg.stdin.end(keyframe.movie)
   *   await once(ffmpeg, 'close')
   *
   *   return Buffer.concat(chunks)
   * },
   * ```
   */
  snapshot: (request: CameraSnapshotRequest, signal: AbortSignal) => Promise<Buffer>
  /**
   * The WebRTC settings of the camera, which always answers views from away: the library's own engine answers each video sensor's Camera WebRTC Stream
   * Management service from that sensor's tiers in `videoSensors`, and this member holds that streaming's settings alone, `maxSessions` and `voice`.
   * `maxSessions` bounds the sessions each service holds. `voice` chooses which of a viewer's two voice streams a view from away writes to that viewer's
   * talkback sink. Under `'automatic'`, the default, a viewer's better stream plays while it keeps pace with its dependable one and, once it has fallen
   * behind, again after it has kept pace for a second, each change falling between packets so nothing is played twice. Under `'dependable'` the
   * dependable stream alone plays. The debug name `HAP-NodeJS:Camera:WebRTC:werift`, listed by itself in the debug setting, turns on the output of
   * werift, the WebRTC stack the engine is built on, which carries network addresses, the ICE passwords of both ends of a connection and the DTLS record
   * layer's write keys and nonces, and a wider pattern that covers that name, `HAP-NodeJS:*` and `*` among them, leaves it off. The camera controller's
   * constructor throws a `TypeError` for a `maxSessions` that is not an integer from 1 to 255 and for a `voice` that is neither value, and reads a
   * `maxSessions` below six as a minimum of the specification, as `strict` says.
   */
  webrtc?: WebRTCStreamingOptions
  /**
   * Whether a configuration below the specification's minimums throws a `TypeError` from the constructor rather than writing a debug event, each read
   * once every refusal of the options has passed: a `maxSessions` below five, a WebRTC `maxSessions` below six, fewer than three video tiers offered to
   * viewers, audio other than a 20 ms packet time and one channel, a Highest tier offered without both a 4K and a 2K tier offered, and a bitrate above
   * its resolution's maximum, a tier the camera records and offers to no viewer among them. Under it the first minimum's sentence is thrown, and
   * otherwise each is a debug event under the debug name `HAP-NodeJS:Camera:Controller`. While the camera runs, a tier's stream that runs past twice its
   * tier's peak over the stretch a view opens on, read over a second at least, raises one `stream-fault` problem on the camera's channel for its demand
   * under it, printed where nothing subscribes and naming the stretch's rate and the peak, and one debug event under the name `HAP-NodeJS:Camera:Tier`
   * otherwise. The check reads a view's opening alone, which a tier whose use is `'record'` never has. Defaults to `false`.
   */
  strict?: boolean
  /**
   * The camera's recording from its camera buffer, in which the library builds every recording and the plugin builds no clip. The library holds each
   * tier the camera records itself, through the multi-tier streaming delegate's `tierDemandStarted`, keeps its recent samples, and builds and serves each
   * recording a hub asks for from the served tier's, its picture and, where Recording Audio Active is on as the recording opens, its sound: each buffered
   * tier while the user's switch allows recording and the camera is in service, its accessory published and its source not stated away, and each tier on
   * demand from a hub's recording open while a recording is open or Motion Detected reads raised. Recording Audio Active turned off during a recording
   * ends that recording's sound at once and for the rest of it, even where it is turned on again. Turned on, it takes effect at the next recording, and a
   * recording on demand still waiting for its first picture takes the setting as it reads then. A recording asked for while the camera is out of
   * service, or where the served tier is buffered before its camera buffer holds the prebuffer, is declined, and so is one its `shouldRecord` answers
   * false or with a signal that has aborted, or whose call stopped the recorder, each decided once before the hub's open is answered and refused in that
   * answer as busy. One its `shouldRecord` answers with an `AbortSignal` ends as that signal aborts. The controller tells of each recording through the
   * `recording-started` and `recording-ended` events, and raises the problems of each held tier and its buffer on the camera's channel. The camera
   * controller's constructor throws a `TypeError` for a `recording` that is neither `false` nor an object, for a member its own documentation names and
   * for tiers' uses that do not fit a camera that records, as {@link CameraVideoTierOptions.use} sets out.
   *
   * `false` records nothing. The camera publishes none of its recording services, Camera Recording Management, Camera Operating Mode, Data Stream
   * Transport Management, Camera Buffer Management, Camera Key Management and Camera Client Certificate Management, and everything else as a camera that
   * records does: its sensors' stream services, its motion zones where a sensor states them, its microphone and speaker. It settles the use of every tier
   * `'view'` but that of a tier whose use is `'record'`, which it uses for nothing, telling of each such tier once with a `tier-unused` debug event under
   * `HAP-NodeJS:Camera:Controller`, written before the minimums are read. It holds only the tiers marked `keepRunning`, takes a shared sound from each
   * sensor's best offered tier, raises no recording event or recording problem and needs no motion sensor, its sensors' Status Active following HomeKit
   * Camera Active on its global service. At its start it clears its stored upload credentials, keeping its number marks, as a camera without the block
   * does. A restart that moves a paired camera between `false` and recording removes or adds the recording services and raises the configuration number
   * once, and a camera that returns to recording reads recording off, and its certificate as needing an update, until a hub writes each.
   */
  recording?: CameraBufferRecordingOptions | false
}

/**
 * @group Camera
 */
export type SnapshotRequestCallback = (error?: Error | HAPStatus, buffer?: Buffer) => void
/**
 * @group Camera
 */
export type PrepareStreamCallback = (error?: Error, response?: PrepareStreamResponse) => void
/**
 * @group Camera
 */
export type StreamRequestCallback = (error?: Error) => void

export { ResourceRequestReason } from '../camera/StreamingOptions.js'

/**
 * @group Camera
 */
export interface CameraStreamingDelegate {

  /**
   * This method is called when a HomeKit controller requests a snapshot image for the given camera.
   * The handler must respect the desired image height and width given in the {@link SnapshotRequest}.
   * The returned Buffer (via the callback) must be encoded in jpeg.
   *
   * HAP-NodeJS warns of a handler that has not answered after 8 seconds and fails its snapshot after 25 seconds. A handler that throws, or an async
   * handler whose returned promise rejects before it calls back, fails its snapshot at once.
   *
   * @param request - Request containing image size.
   * @param callback - Callback supplied with the resulting Buffer
   */
  handleSnapshotRequest(request: SnapshotRequest, callback: SnapshotRequestCallback): void

  /**
   * This method is called when a HomeKit controller asks the camera to prepare a stream. The handler answers through the callback with its stream's
   * ports, SSRCs and keys, or with an error.
   *
   * HAP-NodeJS waits for the callback until the controller's write has timed out, 9 seconds after the write, and then ends the session and calls
   * {@link handleStreamRequest} with a STOP for it. A callback after that is still accepted, and a success is followed by a STOP for its session. A
   * handler that throws, or an async handler whose returned promise rejects before it calls back, fails its prepare at once.
   *
   * @param request - Request containing the controller's addresses, ports and keys.
   * @param callback - Callback supplied with the prepared stream, or with an error.
   */
  prepareStream(request: PrepareStreamRequest, callback: PrepareStreamCallback): void
  /**
   * This method is called when a HomeKit controller starts, reconfigures or ends a prepared stream, and with a STOP whenever HAP-NodeJS ends a session.
   *
   * A handler that throws, or an async handler whose returned promise rejects before it calls back, fails its request at once. At a start or a
   * reconfigure, HAP-NodeJS then ends the session with a STOP.
   *
   * @param request - The start, reconfigure or stop request.
   * @param callback - Callback answering the request, with an error where it failed.
   */
  handleStreamRequest(request: StreamingRequest, callback: StreamRequestCallback): void

}

/**
 * A `CameraRecordingDelegate` is responsible for handling recordings of a HomeKit Secure Video camera.
 *
 * It is responsible for maintaining the prebuffer (see {@link CameraRecordingOptions.prebufferLength}),
 * once recording was activated (see {@link updateRecordingActive}).
 *
 * Before recording is considered enabled two things must happen:
 * - Recording must be enabled by the user. Signaled through {@link updateRecordingActive}.
 * - Recording configurations must be selected by a HomeKit controller through {@link updateRecordingConfiguration}.
 *
 * A camera records one way, decided by whether it gives the camera capabilities block, and each way needs something different from your plugin.
 *
 * 1. A camera without the camera capabilities block, which gives the top-level `recording` option: its legacy recording options and this delegate.
 *    The home hub picks a recording format from your options. The library tells your plugin which format, through
 *    {@link updateRecordingConfiguration}. The hub stores the recording.
 *
 * 2. A camera with the camera capabilities block, which takes no top-level `recording` option and has no recording delegate.
 *    The library records from its camera buffer, unless the block's own `recording` option is `false`, which records nothing, and your plugin builds
 *    no clip. Your plugin hands each video tier one fragmented MP4 stream of HEVC,
 *    with Opus in every tier's stream, or in the sound's tier's alone where the sensor's audio states its `source` `'shared'`, through the `TierStream`
 *    its multi-tier streaming delegate's `tierDemandStarted` is given.
 *    The library holds each tier the camera records itself and keeps its recent samples, each buffered tier while the user's switch allows recording
 *    and the camera is in service, its accessory published and its source not stated away, and each tier on demand from a hub's recording open. It
 *    builds every recording a hub asks for from the served tier's: the picture, and the sound where Recording Audio Active is on as the recording opens.
 *    Recording Audio Active turned off during a recording ends that recording's sound at once and for the rest of it, even where it is turned on again,
 *    and turned on it takes effect at the next recording.
 *    The tiers recorded are those whose use is `'both'` or `'record'`, on every sensor, every tier that states no use among them, and a sensor every one
 *    of whose tiers has the use `'view'` is viewed alone. A hub opens one recording for each sensor of a camera of more than one, and the camera records
 *    each sensor's under its own recording. The block's own `recording` option's `prebuffer` says whether the camera buffers them:
 *    `true` at 5000 milliseconds, or a whole number up to 30000, and the camera records on demand where it states none. A tier that states
 *    `recordOnDemand` true is on demand whatever the prebuffer. Each sensor's served tier is its best buffered recorded tier, or its best recorded tier
 *    where none is buffered, a tier no viewer is offered among them. {@link CameraBufferRecordingOptions} states the formats Apple's guide requires of
 *    each recorded tier's stream, its bitrates and the cap on a segment.
 *    A recording a hub asks for while the camera is out of service, or where the served tier is buffered before its camera buffer holds the prebuffer, is
 *    declined, and so is one the option's `shouldRecord` answers false or with a signal that has aborted, or whose call stopped the recorder, each
 *    refused in the answer to the hub's open as busy. One it answers with an `AbortSignal` ends as that signal aborts.
 *    A clip a hub uploads from a recording finishes with what that recording served when the camera's source is stated away.
 *    The controller tells your plugin of each recording through its `recording-started` and `recording-ended` events, and raises the problems of each
 *    held tier, its buffer and the recordings it serves on the camera's channel, which `onCameraProblem` subscribes to.
 *
 * A typical recording event scenario happens as follows:
 * - The camera is in idle mode, maintaining the prebuffer (the duration of the prebuffer depends on the selected {@link CameraRecordingConfiguration}).
 * - A recording event is triggered (e.g. motion or doorbell button press) and the camera signals it through
 *   the respective characteristics (e.g. {@link Characteristic.MotionDetected} or {@link Characteristic.ProgrammableSwitchEvent}).
 *   Further, the camera saves the content of the prebuffer and starts recording the video.
 *   The camera should continue to store the recording until it runs out of space.
 *   In any case the camera should preserve recordings which are nearest to the triggered event.
 *   A stored recording might be completely deleted if a stream request wasn't initiated for eight seconds.
 * - A HomeKit Controller will open a new recording session to download the next recording.
 *   This results in a call to {@link handleRecordingStreamRequest}.
 * - Once the recording event is finished the camera will reset the state accordingly
 *   (e.g. in the {@link Service.MotionSensor} or {@link Service.Doorbell} service).
 *   It will continue to send the remaining fragments of the currently ongoing recording stream request.
 * - The camera will either reach the end of the recording (and signal this via {@link RecordingPacket.isLast}. Also see {@link acknowledgeStream})
 *   or it will continue to stream until the HomeKit Controller closes
 *   the stream {@link closeRecordingStream} with reason {@link HDSProtocolSpecificErrorReason.NORMAL}.
 * - The camera goes back into idle mode.
 *
 * @group Camera
 */
export interface CameraRecordingDelegate {
  /**
   * A call to this method notifies the `CameraRecordingDelegate` about a change to the
   * `CameraRecordingManagement.Active` characteristic. This characteristic controls
   * if the camera should react to recording events.
   *
   * If recording is disabled the camera can stop maintaining its prebuffer.
   * If recording is enabled the camera should start recording into its prebuffer.
   *
   * A `CameraRecordingDelegate` should assume active to be `false` on startup.
   * HAP-NodeJS will persist the state of the `Active` characteristic across reboots
   * and will call {@link updateRecordingActive} accordingly on startup, if recording was previously enabled.
   *
   * NOTE: HAP-NodeJS cannot guarantee that a {@link CameraRecordingConfiguration} is present
   * when recording is activated (e.g. the selected configuration might be erased due to changes
   * in the supplied {@link CameraRecordingOptions}, but the camera is still `active`; or we can't otherwise
   * influence the order in which a HomeKit Controller might call those characteristics).
   * However, HAP-NodeJS guarantees that if there is a valid {@link CameraRecordingConfiguration},
   * {@link updateRecordingConfiguration} is called before {@link updateRecordingActive} (when enabling)
   * to avoid any unnecessary and potentially expensive reconfigurations.
   *
   * @param active - Specifies if recording is active or not.
   */
  updateRecordingActive(active: boolean): void

  /**
   * A call to this method signals that the selected (by the HomeKit Controller)
   * recording configuration of the camera has changed.
   *
   * On startup the delegate should assume `configuration = undefined`.
   * HAP-NodeJS will persist the state of both across reboots and will call
   * {@link updateRecordingConfiguration} on startup if there is a **selected configuration** present.
   *
   * NOTE: An update to the recording configuration might happen while there is still a running
   * recording stream. The camera MUST continue to use the previous configuration for the
   * currently running stream and only apply the updated configuration to the next stream.
   *
   * @param configuration - The {@link CameraRecordingConfiguration}. Reconfigure your recording pipeline accordingly.
   * The parameter might be `undefined` when the selected configuration became invalid. This typically only happens
   * e.g. due to a factory reset (when all pairings are removed). Disable the recording pipeline in such a case
   * even if recording is still enabled for the camera.
   */
  updateRecordingConfiguration(configuration: CameraRecordingConfiguration | undefined): void

  /**
   * This method is called to stream the next recording event.
   * It is guaranteed that there is only ever one ongoing recording stream request at a time.
   *
   * When this method is called return the currently ongoing (or next in case of a potentially queued)
   * recording as an async iterable, an async generator being the usual form. Every value it yields represents a complete recording `packet`.
   * The first packet MUST always be the {@link PacketDataType.MEDIA_INITIALIZATION} packet.
   * Any following packet will transport the actual mp4 fragments in {@link PacketDataType.MEDIA_FRAGMENT} packets,
   * starting with the content of the prebuffer. Every {@link PacketDataType.MEDIA_FRAGMENT} starts with a key frame
   * and must not be longer than the specified duration set via the `CameraRecordingConfiguration.mediaContainerConfiguration.fragmentLength`
   * **selected** by the HomeKit Controller in {@link updateRecordingConfiguration}.
   *
   * NOTE: You MUST respect the value of {@link Characteristic.RecordingAudioActive} characteristic of the {@link Service.CameraRecordingManagement}
   *   service. When the characteristic is set to false you MUST NOT include audio in the mp4 fragments. You can access the characteristic via
   *   the `CameraController.recordingManagement.recordingManagementService` property. A change of it during a recording is told through the
   *   controller's `operating-mode-change` event, as the field `recordingAudioActive`.
   *
   * You might throw an error in this method if encountering a non-recoverable state.
   * You may throw a {@link HDSProtocolError} to manually define the {@link HDSProtocolSpecificErrorReason} for the `DATA_SEND` `CLOSE` event.
   *
   * There are three ways an ongoing recording stream can be closed:
   * - Closed by the Accessory: There are no further fragments to transmit. The delegate MUST signal this by setting {@link RecordingPacket.isLast}
   *   to `true`. HAP has the HomeKit Controller acknowledge this last fragment through {@link acknowledgeStream}, and hubs have been seen to send no
   *   acknowledgment: the stream then ends through {@link closeRecordingStream}, at the hub's close with the reason TIMEOUT or at the library's own close as
   *   cancelled once its close wait has passed.
   * - Closed by the HomeKit Controller (expectedly): After the event trigger has been reset, the accessory continues to stream fragments.
   *   At some point the HomeKit Controller will decide to shut down the stream by calling {@link closeRecordingStream} with a reason
   *   of {@link HDSProtocolSpecificErrorReason.NORMAL}.
   * - Closed by the HomeKit Controller (unexpectedly): A HomeKit Controller might at any point decide to close a recording stream
   *   if it encounters erroneous state. This is signaled by a call to {@link closeRecordingStream} with the respective reason.
   *
   * HAP-NodeJS takes one iterator from the async iterable and consumes it as `for await` does, and when a stream closes before the iterable ends it
   * closes that iterator through its optional `return` method, which an async generator answers by running its `finally` blocks.
   * Once a close of stream is signaled, the async iterable must end gracefully.
   *
   * For more information about async iterables you might have a look at:
   * https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Statements/for-await...of
   *
   * NOTE: HAP-NodeJS guarantees that this method is only called with a valid selected {@link CameraRecordingConfiguration} on a camera that gives the
   * legacy recording options.
   *
   * NOTE: Don't rely on the streamId for unique identification. Two {@link DataStreamConnection}s might share the same identifier space.
   *
   * @param streamId - The streamId of the currently ongoing stream.
   * @param signal - An optional {@link AbortSignal} that is aborted when the recording stream is closed. Delegates can use this to interrupt pending async
   * operations (e.g. pacing delays) for immediate cleanup, rather than waiting for {@link closeRecordingStream} to be called. A listener on the signal runs
   * outside the library's guard: a throw from it is an uncaught exception that ends the process. A child process started with the signal raises an
   * error when the signal aborts, which ends the process where the plugin listens for no `error` on that child process.
   */
  handleRecordingStreamRequest(streamId: number, signal?: AbortSignal): AsyncIterable<RecordingPacket>

  /**
   * This method is called once the HomeKit Controller acknowledges the `endOfStream`.
   * An `endOfStream` is sent by the accessory by setting {@link RecordingPacket.isLast} to `true` in the last packet yielded
   * by the async iterable {@link handleRecordingStreamRequest} answers.
   *
   * @param streamId - The streamId of the acknowledged stream.
   */
  acknowledgeStream?(streamId: number): void

  /**
   * This method is called to notify the delegate that a recording stream started via {@link handleRecordingStreamRequest} was closed.
   *
   * The method is also called if an ongoing recording stream is closed gracefully (using {@link HDSProtocolSpecificErrorReason.NORMAL}).
   * In either case, the delegate should stop supplying further fragments to the recording stream.
   * The async iterable must end without yielding any further {@link RecordingPacket}s.
   * HAP-NodeJS won't send out any fragments from this point onwards.
   *
   * @param streamId - The streamId for which the close event was sent.
   * @param reason - The reason with which the stream was closed.
   * NOTE: This method is also called in case of a closed connection. This is encoded by setting the `reason` to undefined.
   */
  closeRecordingStream(streamId: number, reason: HDSProtocolSpecificErrorReason | undefined): void
}

/**
 * @group Camera
 */
export interface CameraControllerServiceMap extends ControllerServiceMap {
  // "streamManagement%d": CameraRTPStreamManagement, // format to map all stream management services; indexed by zero

  microphone?: Microphone
  speaker?: Speaker

  cameraEventRecordingManagement?: CameraRecordingManagement
  cameraOperatingMode?: CameraOperatingMode
  dataStreamTransportManagement?: DataStreamTransportManagement

  motionService?: MotionSensor
  occupancyService?: OccupancySensor

  // this ServiceMap is also used by the DoorbellController; there is no necessity to declare it,
  // but I think it's good practice to reserve the namespace
  doorbell?: Doorbell
}

/**
 * @group Camera
 */
export interface CameraControllerState {
  streamManagements: RTPStreamManagementState[]
  recordingManagement?: RecordingManagementState
  /**
   * The operating mode, present while a characteristic projects a field of it or while the camera carries a restored slice that holds a field none of its
   * services projects. A state without it keeps the operating mode in {@link CameraControllerState.recordingManagement}, which `deserialize` reads instead.
   */
  operatingMode?: OperatingModeState
  /**
   * Each video sensor's multi-tier stream state, keyed by its sensor UUID in lowercase: the state of every sensor the plugin supplies, written over the
   * record the last restore read. The state of a sensor missing from the plugin's inventory is kept untouched. Present while the camera supplies a sensor
   * or carries a restored record.
   */
  multiTierStreamManagements?: Record<string, MultiTierStreamManagementState>
  /**
   * Each video sensor's WebRTC stream state, keyed by its sensor UUID in lowercase: the state of every sensor the plugin supplies a WebRTC stream service
   * for, written over the record the last restore read. The state of a sensor missing from the plugin's inventory is kept untouched. Present while the
   * camera supplies a WebRTC stream service or carries a restored record.
   */
  webRTCStreamManagements?: Record<string, WebRTCStreamManagementState>
  /**
   * Each video sensor's motion zones state, keyed by its sensor UUID in lowercase: the state of every sensor the plugin lists for zones, written over the
   * record the last restore read. The state of a sensor missing from the plugin's list is kept untouched. Present while the camera supplies a zones
   * service or carries a restored record.
   */
  motionZonesManagements?: Record<string, MotionZonesManagementState>
  /**
   * Whether the camera's Microphone is muted, which a camera with the camera capabilities block alone stores and restores. A run without the block
   * drops it.
   */
  microphoneMuted?: boolean
  /**
   * Whether the camera's Speaker is muted, which a camera with the camera capabilities block alone stores where it has a Speaker and restores. A run
   * without the block drops it.
   */
  speakerMuted?: boolean
}

/**
 * The events a camera controller emits, which a plugin reads through `api.hap`, as in `hap.CameraControllerEvents.RECORDING_STARTED`. A listener's
 * failure that an event names as a `plugin-failure` problem is published on the camera's channel and printed where nothing subscribes, as
 * {@link CameraControllerCapabilitiesOptions} states.
 *
 * @group Camera
 */
export enum CameraControllerEvents {
  /**
   *  Emitted when the mute state or the volume changed. The Apple Home App typically does not set those values
   *  except the mute state. When you adjust the volume in the Camera view it will reset the muted state if it was set previously.
   *  The value of volume has nothing to do with the volume slider in the Camera view of the Home app.
   *  On a camera with the camera capabilities block the library mutes the camera's live sound itself: a muted Microphone sends a view at home or from
   *  away no sound while a recording keeps its sound as Recording Audio Active says, and a listener has nothing to do for the mute.
   *  Each listener is called in turn and the library waits on none: a throw or a rejection is a `plugin-failure` problem on the channel of a camera with
   *  the camera capabilities block and is logged on any other camera, and the next listener is still called.
   */
  MICROPHONE_PROPERTIES_CHANGED = 'microphone-change',
  /**
   * Emitted when the mute state or the volume changed. The Apple Home App typically does not set those values
   * except the mute state. When you unmute the device microphone it will reset the mute state if it was set previously.
   * On a camera with the camera capabilities block the library mutes talkback itself: a muted Speaker has the library write no talkback to a sink, and
   * a listener has nothing to do for the mute.
   * Each listener is called in turn and the library waits on none: a throw or a rejection is a `plugin-failure` problem on the channel of a camera with
   * the camera capabilities block and is logged on any other camera, and the next listener is still called.
   */
  SPEAKER_PROPERTIES_CHANGED = 'speaker-change',
  /**
   * Emitted once for each change of an operating-mode field, whichever characteristic carried it, with the field, its value and the reason, after the
   * field's side effects. A write or an update that leaves the value as it stands emits nothing. A restore and a factory reset store every field first and
   * then emit once for each, unchanged ones among them, in the order they write the fields, while a characteristic's own change event arrives as each field
   * is stored, which is why a plugin reads the camera's whole state at this event. A field a listener writes to another value while a restore or a reset
   * emits stands, emitted by that write alone. A field written from a characteristic's own change listener while a restore or a reset still stores is
   * emitted at once, the camera's state part restored, and a field later in their order then takes their value and is emitted again. Plugins keep writing a
   * field through its characteristic. A change of `recordingAudioActive` during a recording is emitted as it happens: where it turns off, a camera with
   * the camera capabilities block has ended that recording's sound by then, and a recording delegate must include no audio in the fragments it yields from
   * then on. Each listener is called in turn and the library waits on none: a throw or a rejection is a `plugin-failure` problem on the channel of a camera
   * with the camera capabilities block and is logged on any other camera, the next listener is still called, and the write is answered as it stands.
   */
  OPERATING_MODE_CHANGED = 'operating-mode-change',
  /**
   * Emitted once for each change of a video sensor's Camera Multi-Tier RTP Stream Management or Camera WebRTC Stream Management `StreamingEnabled`, with
   * a {@link StreamingEnabledChange} naming the sensor and whether the change is for views at home or from away, with its value and the reason, before the
   * state-change delegate. A write or an update that leaves the value as it stands emits nothing, and a restore and a factory reset emit the value they
   * write. Each listener is called in turn and the library waits on none: a throw or a rejection is a `plugin-failure` problem on the camera's channel and
   * the next listener is still called.
   */
  STREAMING_ENABLED_CHANGED = 'streaming-enabled-change',
  /**
   * Emitted with a {@link CameraRecordingStart} as a camera that records from its camera buffer begins to serve a hub's recording, and never for a
   * recording it declines: at the hub's open, before any segment and before the stream of any tier it records on demand is asked for. Each listener
   * is called in turn and the library waits on none: a throw or a rejection is a `plugin-failure` problem on the camera's channel and the next listener
   * is still called.
   */
  RECORDING_STARTED = 'recording-started',
  /**
   * Emitted once with a {@link CameraRecordingEnd} for each recording a `recording-started` event told of, as its end is decided and after that event
   * has reached every listener: an end decided inside a `recording-started` listener, a stop or a factory reset made there among them, is emitted as that
   * event returns. The end of a removal reaches its listeners before the controller drops them, which means one made inside a `recording-started`
   * listener is emitted at once, and the listeners of that event after the one that removes the camera hear the end first. Each listener is called in
   * turn and the library waits on none: a throw or a rejection is a `plugin-failure` problem on the camera's channel and the next listener is still
   * called.
   */
  RECORDING_ENDED = 'recording-ended',
  /**
   * Emitted with a {@link CameraLiveView} as a live view of a camera with the camera capabilities block starts: a view at home as its session's Start is
   * answered with success, and a view from away as the hub's answer to its session's offer is accepted, whether or not its media connects after. Each
   * listener is called in turn and the library waits on none: a throw or a rejection is a `plugin-failure` problem on the camera's channel and the next
   * listener is still called.
   */
  LIVE_VIEW_STARTED = 'live-view-started',
  /**
   * Emitted once with a {@link CameraLiveView} for each view a `live-view-started` event told of, naming the same view, as its session ends: the end of
   * a removal reaches its listeners before the controller drops them. Each listener is called in turn and the library waits on none: a throw or a rejection
   * is a `plugin-failure` problem on the camera's channel and the next listener is still called.
   */
  LIVE_VIEW_ENDED = 'live-view-ended',
  /**
   * Emitted with a {@link CameraLiveViewLoss} each time a receiver report of the viewer of a live view at home raises the video packets it counts as lost,
   * between the view's `live-view-started` and `live-view-ended` events. Each listener is called in turn and the library waits on none: a throw or a
   * rejection is a `plugin-failure` problem on the camera's channel and the next listener is still called.
   */
  LIVE_VIEW_LOSS = 'live-view-loss',
  /**
   * Emitted with a {@link CameraLiveViewBitrateRequest} each time the viewer of a live view at home asks for another highest video bitrate than the last
   * one it asked for, its first request among them, between the view's `live-view-started` and `live-view-ended` events. Each listener is called in turn
   * and the library waits on none: a throw or a rejection is a `plugin-failure` problem on the camera's channel and the next listener is still called.
   */
  LIVE_VIEW_BITRATE_REQUEST = 'live-view-bitrate-request',
  /**
   * Emitted with a {@link CameraLiveViewTierChange} each time the viewer of a view from away asks another video tier for a keyframe than the last one it
   * asked, its first request among them. Each listener is called in turn and the library waits on none: a throw or a rejection is a `plugin-failure`
   * problem on the camera's channel and the next listener is still called.
   */
  LIVE_VIEW_TIER_CHANGE = 'live-view-tier-change',
  /**
   * Emitted once with a {@link CameraSnapshotRefusal} for each snapshot a hub asks of a camera with the camera capabilities block that the library refuses
   * before its snapshot function is called, over the data stream and a resource request alike: while streaming is not allowed, while the user switched off
   * the kind of snapshot the request's reason names, while the camera is out of service, and for a width or a height that is not a positive whole number.
   * It is never emitted for a snapshot the library lets through, whatever the snapshot function then does. Each listener is called in turn and the library
   * waits on none: a throw or a rejection is a `plugin-failure` problem on the camera's channel and the next listener is still called.
   */
  SNAPSHOT_REFUSED = 'snapshot-refused',
}

/**
 * A recording a camera serves from its camera buffer, as the `recording-started` event tells of it.
 *
 * @group Camera
 */
export interface CameraRecordingStart {
  /**
   * The video sensor recorded, in lowercase.
   */
  readonly sensorUUID: string
  /**
   * The video tiers recorded, in the order their sensor lists them.
   */
  readonly tierIds: CameraRecordingTierIds
  /**
   * The identifier of the hub's recording stream.
   */
  readonly streamId: number
}

/**
 * How a recording from the camera buffer ended. At the camera's source stated away, a long gap, a changed description or the plugin's signal the
 * recording ends with its segment in progress closed as it stands, sent as its last fragment and marked as the end of the stream, and every other end
 * comes after its last whole segment.
 *
 * - `ended`: the hub acknowledged the recording's end or closed it normally.
 * - `cancelled`: the hub closed it as not allowed, or the camera ended it as recording stopped being allowed or the camera went out of service, at a
 *   factory reset, at the controller's removal or at its replacement. A close of the segment in progress that fails as the source is stated away still
 *   ends the recording `cancelled`, without that segment, its failure raised as a `library-failure` problem.
 * - `gap`: the served tier handed over no picture for the long-gap time of 10 seconds, or of 30 seconds from its source being stated reconnecting,
 *   the recording ending after its segment in progress.
 * - `failed`: a track the recording carries changed its codec description, the recording ending after its segment in progress, a ceiling of the camera
 *   buffer trimmed past the segment in progress, the recording ending after its last whole segment, the recorder failed as it read the camera buffer,
 *   the recording's packets waiting for the hub passed the camera's limit on recorded video, the hub closed the recording for any other reason, which
 *   {@link CameraRecordingEnd.reason} names, the library closed the recording's stream, its connection taking nothing for 12 seconds or the stream
 *   failing as it sent, or its connection closed, or a recording served from an on-demand tier still waited for its first keyframe 30 seconds after the
 *   hub's open. A close of the segment in progress that fails at a changed description still ends the recording `failed`, without that segment, its
 *   failure raised as a `library-failure` problem.
 * - `aborted`: the `AbortSignal` the plugin's `shouldRecord` answered aborted, the recording ending after its segment in progress, and with a close
 *   naming CANCELLED where it had sent no media segment.
 *
 * @group Camera
 */
export type CameraRecordingOutcome = 'ended' | 'cancelled' | 'gap' | 'failed' | 'aborted'

/**
 * The end of a recording from the camera buffer, as the `recording-ended` event tells of it.
 *
 * @group Camera
 */
export interface CameraRecordingEnd extends CameraRecordingStart {
  /**
   * How the recording ended.
   */
  readonly outcome: CameraRecordingOutcome
  /**
   * The reason the hub named as it closed the recording, absent where its connection closed, the library ended it or the plugin's signal did. A hub's
   * close with the reason TIMEOUT of a recording still open also raises a `recording-timed-out` problem on the camera's channel.
   */
  readonly reason?: HDSProtocolSpecificErrorReason
  /**
   * The media segments the recording sent, its initialization segment not counted.
   */
  readonly segments: number
}

/**
 * A live view, as the `live-view-started` and `live-view-ended` events tell of it, told apart by `where`: a view at home, which a session of the video
 * sensor's Camera Multi-Tier RTP Stream Management streams from the one video tier its Start names, or a view from away, which a session of the sensor's
 * Camera WebRTC Stream Management streams from every video tier the sensor offers to viewers.
 *
 * @group Camera
 */
export type CameraLiveView = {
  /**
   * The video sensor viewed, in lowercase.
   */
  readonly sensorUUID: string
  /**
   * The identifier of the view's session.
   */
  readonly sessionIdentifier: string
} & ({
  /**
   * A view at home.
   */
  readonly where: 'home'
  /**
   * The video tier the view streams.
   */
  readonly tierId: number
} | {
  /**
   * A view from away.
   */
  readonly where: 'away'
})

/**
 * What a live view sent its viewer and what the viewer reported back, as the `live-view-ended` event tells of it. Counts are of the view's video: at home
 * the one video stream its session sends, and from away every video tier its session sends, summed.
 *
 * @group Camera
 */
export interface CameraLiveViewStatistics {
  /**
   * How long the view ran, in seconds: at home from its Start's answer, from away from its offer.
   */
  readonly seconds: number
  /**
   * The milliseconds from that start to the view's first video packet, absent where none was sent.
   */
  readonly firstPicture?: number
  /**
   * The video packets sent to the viewer.
   */
  readonly packetsSent: number
  /**
   * The payload octets of those packets.
   */
  readonly octetsSent: number
  /**
   * The pictures those packets carried.
   */
  readonly framesSent: number
  /**
   * The keyframe requests the viewer sent on video, picture loss indications and full intra requests alike.
   */
  readonly keyframeRequests: number
  /**
   * The video tiers a view from away moved to, in order, as its keyframe requests named them, absent at home, where a view streams its one tier.
   */
  readonly tierIds?: readonly number[]
  /**
   * What a view from away sent on each video tier, in the order of its offer's sections, absent at home. The counts above are their sums.
   */
  readonly tiers?: readonly CameraLiveViewTierSent[]
  /**
   * What the viewer of a view at home reported back, absent from away: a home hub relays a view from away, and the receiver reports it passes on count
   * no packet received, which tells nothing of the viewer's own connection.
   */
  readonly reception?: CameraLiveViewReception
}

/**
 * What a view from away sent on one video tier.
 *
 * @group Camera
 */
export interface CameraLiveViewTierSent {
  /**
   * The tier.
   */
  readonly tierId: number
  /**
   * The video packets sent on it.
   */
  readonly packetsSent: number
  /**
   * The payload octets of those packets.
   */
  readonly octetsSent: number
  /**
   * The pictures those packets carried.
   */
  readonly framesSent: number
}

/**
 * What the viewer of a live view at home reported back, as the view's statistics tell of it. Its receiver reports (RFC 3550 6.4) state its losses, which
 * tell a poor connection apart from a stream that is sent badly.
 *
 * @group Camera
 */
export interface CameraLiveViewReception {
  /**
   * The video packets the viewer's latest receiver report counts as lost.
   */
  readonly packetsLost: number
  /**
   * The report blocks the viewer sent about the view's video. None means its RTCP never reached the camera, or it reported nothing.
   */
  readonly reports: number
  /**
   * The highest interarrival jitter the viewer reported on video, in milliseconds, 0 without a report.
   */
  readonly jitter: number
  /**
   * The mean round-trip time of the view's media, in milliseconds, from the report blocks about its video and its sound that echo a sender report of the
   * view's, absent without one.
   */
  readonly roundTrip?: number
  /**
   * The highest bitrate the viewer asked for on video, in kbit/s, by a temporary maximum media stream bitrate request (RFC 5104 4.2.1), absent where it
   * asked for none.
   */
  readonly requestedBitrate?: number
  /**
   * The RTCP packets the viewer sent on video, counted by kind: `sr`, `rr`, `sdes`, `bye`, `nack`, `tmmbr`, `twcc`, `pli`, `fir`, `remb` or the packet
   * type and format of another.
   */
  readonly rtcp: Readonly<Record<string, number>>
  /**
   * What the viewer reported about the view's sound, absent without a report: the packets sent, the packets its latest report counts as lost and the
   * report blocks.
   */
  readonly sound?: {
    readonly packetsSent: number
    readonly packetsLost: number
    readonly reports: number
  }
}

/**
 * The end of a live view, as the `live-view-ended` event tells of it: the view, and its statistics, which every view the library's own engines serve
 * carries.
 *
 * @group Camera
 */
export type CameraLiveViewEnd = CameraLiveView & {
  /**
   * What the view sent and what its viewer reported back.
   */
  readonly statistics?: CameraLiveViewStatistics
}

/**
 * A rise in the video packets the viewer of a live view at home reports lost, as the `live-view-loss` event tells of it.
 *
 * @group Camera
 */
export type CameraLiveViewLoss = CameraLiveView & {
  /**
   * The video packets the viewer's latest receiver report counts as lost.
   */
  readonly packetsLost: number
  /**
   * The rise since the viewer's previous report.
   */
  readonly lost: number
  /**
   * The fraction of packets the report that rose counts lost over its own interval, from 0 to 1.
   */
  readonly fractionLost: number
  /**
   * The interarrival jitter that report states, in milliseconds.
   */
  readonly jitter: number
}

/**
 * The viewer of a live view at home asking for another highest video bitrate by a temporary maximum media stream bitrate request (RFC 5104 4.2.1), as the
 * `live-view-bitrate-request` event tells of it.
 *
 * @group Camera
 */
export type CameraLiveViewBitrateRequest = CameraLiveView & {
  /**
   * The bitrate asked for, in kbit/s.
   */
  readonly bitrate: number
  /**
   * The bitrate the view's video was sent at since the viewer's previous request, in kbit/s, absent at its first request.
   */
  readonly sentBitrate?: number
}

/**
 * A view from away moving to another video tier, as the `live-view-tier-change` event tells of it. A viewer is sent every tier and tells the camera of
 * no move, but it asks a tier for a keyframe before it shows it: a keyframe request naming another tier than the last one asked is read as a move.
 *
 * @group Camera
 */
export interface CameraLiveViewTierChange {
  /**
   * The video sensor viewed, in lowercase.
   */
  readonly sensorUUID: string
  /**
   * The identifier of the view's session.
   */
  readonly sessionIdentifier: string
  /**
   * The video tier the viewer asked a keyframe of.
   */
  readonly tierId: number
  /**
   * The video tier it asked last, absent for its first request.
   */
  readonly previousTierId?: number
}

/**
 * A snapshot the library refused before the snapshot function was called, as the `snapshot-refused` event tells of it.
 *
 * @group Camera
 */
export interface CameraSnapshotRefusal {
  /**
   * Why the library refused the snapshot:
   *
   * - `not-allowed`: streaming is not allowed.
   * - `switched-off`: the user switched off the kind of snapshot the request's reason names.
   * - `out-of-service`: the camera is out of service.
   * - `size-refused`: the request names a width or a height that is not a positive whole number.
   */
  readonly cause: 'not-allowed' | 'out-of-service' | 'size-refused' | 'switched-off'
  /**
   * The reason the hub gave for the snapshot, as the snapshot function would have been handed it, absent where the hub gave none.
   */
  readonly reason?: ResourceRequestReason
}

export declare interface CameraController {
  on(event: 'microphone-change', listener: (muted: boolean, volume: number) => void): this
  on(event: 'speaker-change', listener: (muted: boolean, volume: number) => void): this
  on(event: 'operating-mode-change', listener: (change: OperatingModeChange) => void): this
  on(event: 'streaming-enabled-change', listener: (change: StreamingEnabledChange) => void): this
  on(event: 'recording-started', listener: (start: CameraRecordingStart) => void): this
  on(event: 'recording-ended', listener: (end: CameraRecordingEnd) => void): this
  on(event: 'live-view-started', listener: (view: CameraLiveView) => void): this
  on(event: 'live-view-ended', listener: (view: CameraLiveViewEnd) => void): this
  on(event: 'live-view-loss', listener: (loss: CameraLiveViewLoss) => void): this
  on(event: 'live-view-bitrate-request', listener: (request: CameraLiveViewBitrateRequest) => void): this
  on(event: 'live-view-tier-change', listener: (change: CameraLiveViewTierChange) => void): this
  on(event: 'snapshot-refused', listener: (refusal: CameraSnapshotRefusal) => void): this

  emit(event: 'microphone-change', muted: boolean, volume: number): boolean
  emit(event: 'speaker-change', muted: boolean, volume: number): boolean
  emit(event: 'operating-mode-change', change: OperatingModeChange): boolean
  emit(event: 'streaming-enabled-change', change: StreamingEnabledChange): boolean
  emit(event: 'recording-started', start: CameraRecordingStart): boolean
  emit(event: 'recording-ended', end: CameraRecordingEnd): boolean
  emit(event: 'live-view-started', view: CameraLiveView): boolean
  emit(event: 'live-view-ended', view: CameraLiveViewEnd): boolean
  emit(event: 'live-view-loss', loss: CameraLiveViewLoss): boolean
  emit(event: 'live-view-bitrate-request', request: CameraLiveViewBitrateRequest): boolean
  emit(event: 'live-view-tier-change', change: CameraLiveViewTierChange): boolean
  emit(event: 'snapshot-refused', refusal: CameraSnapshotRefusal): boolean
}

/**
 * Everything needed to expose a HomeKit Camera.
 *
 * Its options are read as it is constructed. A camera whose options change while it runs is constructed again with the new options and handed to
 * {@link Accessory.replaceController}, which keeps its pairing, its services and the user's settings.
 *
 * @group Camera
 */
export class CameraController extends EventEmitter implements SerializableController<CameraControllerServiceMap, CameraControllerState> {
  private stateChangeDelegate?: StateChangeDelegate

  /**
   * The legacy streaming of a camera without the camera capabilities block, kept for the controller's life: the plugin's streaming delegate and options,
   * and the count of its legacy streams. A camera with the block holds none, which is why every legacy read narrows on this one field.
   */
  private readonly legacy?: {
    readonly delegate: CameraStreamingDelegate
    readonly streamingOptions: CameraStreamingOptions
    readonly streamCount: number
  }

  /**
   * The camera's {@link CameraRecordingOptions} and {@link CameraRecordingDelegate}, kept for the controller's life as the multi-tier options are. A
   * controller removed and configured again rebuilds the same recording services. They stay the plugin's own objects, because nothing validates them, and
   * the management built from them is {@link CameraController.recordingManagement}.
   */
  private readonly recording?: {
    options: CameraRecordingOptions
    delegate: CameraRecordingDelegate
  }

  /**
   * The recording of a camera with the camera capabilities block, from its camera buffer, kept for the controller's life as the recording options are:
   * each recorded sensor, with its prebuffer and each recorded tier's, 0 for a tier on demand, its UUID in lowercase, its recorded tiers and its served
   * tier, and the plugin's shouldRecord, each validated and settled when the controller is constructed. It is absent for a camera that records nothing.
   */
  private readonly bufferRecording?: BufferRecording

  /**
   * The recorder of each sensor a camera that records from its camera buffer records, by the sensor's UUID in lowercase, in the sensors' order, made with
   * each configuration's recording management.
   */
  private readonly bufferRecorders = new Map<string, BufferRecorder>()

  /**
   * The Motion Detected the camera's one motion listener was added to at the configure, which each recorder reads as its recording ends where the camera
   * records a tier on demand: absent on a camera without the library's motion sensor, a doorbell with the block and none among them, which reads as no
   * motion.
   */
  private recordedMotion?: Characteristic

  /**
   * The keepers of a camera with the camera capabilities block, made at each configuration ahead of its recording management, one for each video tier the
   * library holds itself: every keeper; those of the tiers the camera records, whose recording reason its sensor's recorder drives, in that sensor's lists, each the
   * served tier's first where it stands in it: every recorded tier's, the buffered tiers' and the on-demand tiers'; and those of the tiers marked
   * `keepRunning`, which the controller raises while the user's switch allows streaming and the camera is in service, its accessory published and its
   * source not stated away.
   */
  private keepers: Keepers = NO_KEEPERS

  /**
   * The sensor option, kept for the controller's life as the recording options are. A controller removed and configured again rebuilds the same
   * sensors.
   */
  private readonly sensorOptions?: CameraSensorOptions

  /**
   * The video sensor inventory the plugin supplies, validated when the controller is constructed.
   */
  private readonly sensorRegistry?: SensorRegistry

  /**
   * The camera's multi-tier streaming: the plugin's delegate and session bound beside each sensor's tier set as the options boundary built it, `strict`
   * among what it carries, in the registry's order, which the constructor keeps for the controller's life. Every configuration builds its managements
   * from them, one after a removal included, and a later change to the plugin's entries never reaches one.
   */
  private readonly streaming?: Required<MultiTierStreamingOptions> & { readonly tiers: readonly SensorStreamTiers[] }

  /**
   * The snapshot function of a camera with the camera capabilities block, kept for the controller's life as the multi-tier options are, which every
   * snapshot of the camera calls.
   */
  private readonly snapshot?: (request: CameraSnapshotRequest, signal: AbortSignal) => Promise<Buffer>

  /**
   * The controller of each call of the snapshot function whose fetch has not settled, which the controller's removal aborts. A fetch adds its call before
   * the function is called and takes it out as it settles, whichever way: nothing aborts a call's signal once its snapshot is answered or refused.
   */
  private readonly snapshotCalls = new Set<AbortController>()

  /**
   * The multi-tier stream record the last restore read, which `serialize` writes each management's state over. A sensor missing from the plugin's
   * inventory keeps its state.
   */
  private restoredMultiTierStreamManagements?: Record<string, MultiTierStreamManagementState>

  /**
   * The camera's WebRTC streaming, which every camera with the camera capabilities block holds, kept for the controller's life as the multi-tier options
   * are: the camera's one engine, which answers every sensor's WebRTC service from the stream tiers that service advertises and holds the voice setting,
   * and the bound the constructor validated, never the plugin's own object.
   */
  private readonly webrtc?: { readonly engine: WebRTCEngine, readonly options: Required<Pick<WebRTCStreamingOptions, 'maxSessions'>> }

  /**
   * The WebRTC stream record the last restore read, which `serialize` writes each management's state over. A sensor missing from the plugin's inventory
   * keeps its state.
   */
  private restoredWebRTCStreamManagements?: Record<string, WebRTCStreamManagementState>

  /**
   * The camera's motion zones, kept for the controller's life as the multi-tier options are: each zoned sensor's `motionZones` function by its UUID in
   * lowercase, taken apart from its entry as the camera was constructed. A later change to the plugin's entries reaches no configuration.
   */
  private readonly motionZones?: ValidatedVideoSensors['motionZones']

  /**
   * The motion zones record the last restore read, which `serialize` writes each management's state over. A sensor missing from the plugin's list keeps
   * its state.
   */
  private restoredMotionZonesManagements?: Record<string, MotionZonesManagementState>

  private readonly legacyMode: boolean = false

  /**
   * @private
   */
  streamManagements: RTPStreamManagement[] = []
  /**
   * The {@link RecordingManagement} which is responsible for handling HomeKit Secure Video.
   * This property is present on a camera that records, one that gives the `recording` option or the camera capabilities block whose own `recording`
   * option is not `false`, and its `options` read undefined on a camera with the block, which records from its camera buffer.
   */
  recordingManagement?: RecordingManagement

  /**
   * Each video sensor's multi-tier stream management, keyed by its sensor UUID in lowercase, in the registry's order.
   */
  private readonly multiTierStreamManagements = new Map<string, MultiTierStreamManagement>()

  /**
   * Each video sensor's tier table, keyed by its sensor UUID in lowercase, as its multi-tier management takes it. The WebRTC engine joins a sensor's tiers
   * through it for a view from away, each keeper holds its tier through it, and each sensor's recorder reads its served tier's camera buffer through it.
   */
  private readonly tierTables = new Map<string, TierTable>()

  /**
   * Each video sensor's WebRTC stream management, keyed by its sensor UUID in lowercase, in the registry's order.
   */
  private readonly webRTCStreamManagements = new Map<string, WebRTCStreamManagement>()

  /**
   * Each listed video sensor's motion zones management, keyed by its sensor UUID in lowercase, in the registry's order.
   */
  private readonly motionZonesManagements = new Map<string, MotionZonesManagement>()

  /**
   * The recordings a camera with the camera capabilities block serves, one feed per configuration, which its recording stream adds to and its clips upload
   * from.
   */
  private servedRecordings?: ServedRecordings

  /**
   * The HKSV3 recording management of a camera with the camera capabilities block. It is built and dropped with the policy it subscribes, and it is reset
   * before the feed at every reset and dropped before it at every removal, the order the camera's lifecycle keeps.
   */
  private cmafRecordingManagement?: CMAFRecordingManagement

  /**
   * Every part the controller creates or adopts and releases at its removal, released in reverse order. The policy is registered first: it is
   * released last, after every part that queries it.
   */
  private ownership = new DisposableStack()

  /**
   * The owner of the operating mode, which every gate queries. A removed controller disposes it and starts over with a new one.
   */
  private operatingMode = this.createOperatingModePolicy()

  private microphoneService?: Microphone
  private speakerService?: Speaker

  private microphoneMuted = false
  private microphoneVolume = 100
  private speakerMuted = false
  private speakerVolume = 100

  motionService?: MotionSensor
  private motionServiceExternallySupplied = false
  /**
   * The owner of the motion sensor's Contributing Sensors on a camera with the camera capabilities block.
   */
  private motionAttribution?: MotionAttribution
  occupancyService?: OccupancySensor
  private occupancyServiceExternallySupplied = false

  /**
   * The context of the accessory the controller is configured on, as the accessory last handed it, and none once the controller is removed.
   */
  private accessoryContext?: ControllerAccessoryContext

  /**
   * How this configuration of a camera with the camera capabilities block reports, reading the camera's accessory from the context the controller holds,
   * and none on a camera without the block. A removal retires it, which means the parts its configuration built keep their camera for their last lines. The
   * removal also makes the next configuration's.
   */
  private reporter?: CameraReporter

  /**
   * Whether the plugin last stated the camera's source away, held for the controller's life, through every factory reset, unpublish and removal, since
   * the plugin's source does not change with them.
   */
  private sourceAway = false

  /**
   * Whether this configuration's restore has completed, which the first context carrying a username marks: the recording management reports an adopted
   * recording state once per configuration.
   */
  private restoreCompleted = false

  /**
   * Builds a camera's controller in the form its options take, which the camera capabilities block decides, and throws a `TypeError` naming the member
   * for options that do not hold that form. A camera with the block is refused first for each of the block's own members its documentation names, its
   * `recording` read in the order of its shape, its sensor, its `prebuffer` and each tier's use, before the block's snapshot function and its
   * `shouldRecord` after it, then for a top-level `recording`, `delegate`, `streamingOptions` or `cameraStreamCount` beside the block, then for a
   * `legacyMode` of `true`, and last for a `sensors.motion` that is missing or `false`, unless the camera is a doorbell, and once every refusal has passed
   * it tells of each tier used for nothing and then reads the specification's minimums, as the block's `strict` says. A camera without the block is
   * refused for a missing `delegate`, then a missing `streamingOptions`, then a top-level `recording` without its legacy recording options.
   *
   * @param options - The camera's options, in the form the camera capabilities block decides.
   * @param legacyMode - Whether the accessory carries its own audio services, which keeps a camera without the block from publishing its Microphone and
   * its Speaker. A camera with the block always publishes its Microphone and takes none.
   */
  constructor(options: CameraControllerOptions, legacyMode = false) {
    super()
    this.sensorOptions = options.sensors

    // The options boundary validates the sensors first and answers the specification's minimums they fall below, which the constructor reads last, and
    // builds every value the camera keeps from copies of the entries, never the plugin's objects: a later change inside them reaches no configuration,
    // while the delegate stays the plugin's own object. The registry encodes the configurations it answers, and the WebRTC services advertise the tier sets
    // it built.
    const capabilities = options.cameraCapabilities
    if (capabilities) {
      const strict = capabilities.strict ?? false
      const sensors = validateVideoSensors(capabilities.videoSensors, capabilities.streaming, strict, capabilities.recording)

      if (typeof capabilities.snapshot !== 'function') {
        throw new TypeError('The camera capabilities block has no snapshot function, which answers every snapshot a hub asks for.')
      }

      this.snapshot = capabilities.snapshot
      this.sensorRegistry = new SensorRegistry(sensors.configurations)
      this.streaming = {
        delegate: capabilities.streaming.delegate,
        maxSessions: sensors.maxSessions,
        tiers: sensors.tierSets,
      }
      this.motionZones = sensors.motionZones
      this.reporter = this.createReporter()

      // A camera with the block always answers views from away, which is why its engine is built whether or not the block gives its WebRTC settings. The engine
      // reaches each sensor's current tier table, ends a session through the sensor's own management, which calls the engine back, reads the Speaker's mute
      // as it stands, and checks the voice setting as it is made.
      const webrtc = capabilities.webrtc ?? {}
      this.webrtc = {
        engine: new WebRTCEngine({
          endSession: async (sensorUUID, sessionIdentifier) => {
            await this.webRTCStreamManagements.get(sensorUUID)?.endSession(sessionIdentifier)
          },
          speakerMuted: () => this.speakerMuted,
          tierTable: sensorUUID => this.tierTables.get(sensorUUID),
          voice: webrtc.voice,
        }),
        options: {
          maxSessions: webRTCMaxSessions(webrtc.maxSessions),
        },
      }

      // The boundary settled each recorded sensor's tiers and their supply above, and the shouldRecord every sensor's recorder asks is read here. A camera
      // whose recording option is false records nothing: the boundary settled no recorded sensor for it, and no buffer recording is settled.
      const { recording } = capabilities
      this.bufferRecording = (recording === false) || (sensors.recorded.length === 0)
        ? undefined
        : validateBufferRecordingOptions(recording, sensors.recorded)

      // The block's own members are validated first, which is why each member's error names that member whatever else the options lack. Every member of
      // the other form an untyped caller can still give beside the block is validated after them, each by its presence, a top-level recording of false
      // among them.
      if (options.recording !== undefined) {
        throw new TypeError('A camera with the camera capabilities block states its recording in the block and takes no top-level recording option.')
      }

      for (const member of ['delegate', 'streamingOptions', 'cameraStreamCount'] as const) {
        if (options[member] !== undefined) {
          throw new TypeError(`A camera with the camera capabilities block streams through the block and takes no ${member} option.`)
        }
      }

      if (legacyMode) {
        throw new TypeError('A camera with the camera capabilities block takes no legacyMode, since it always publishes its Microphone.')
      }

      // A hub starts a camera's recordings at motion, which is why only a camera that records needs a motion sensor.
      const motion = options.sensors?.motion

      if ((this.bufferRecording !== undefined) && this.motionSensorRequired() && ((motion === undefined) || (motion === false))) {
        throw new TypeError('A camera with the camera capabilities block that records needs a motion sensor in its sensors option, since a hub starts its recordings at '
          + 'motion.')
      }

      // A tier whose use is 'record' on a camera that records nothing is used for nothing, its stream never asked for, and nothing refuses it, since turning
      // recording off leaves the plugin's tiers as they are. Each is told once every refusal has passed and before the minimums are read, which means each
      // is told before strict throws the first minimum.
      for (const { sensorUUID, tierId } of sensors.unused) {
        this.reporter.debug(CONTROLLER_DEBUG, 'tier-unused', () => ({
          sensorUUID,
          sentence: `The tier ${tierId} of the video sensor "${sensorUUID}" is used for nothing: its use is 'record' and the camera records nothing.`,
          tierId,
        }))
      }

      /* The specification's minimums are read once every refusal has passed: a refusal always names its own member, whatever minimum the camera also
       * falls below. A configuration below a minimum still runs: a hub takes such a configuration and a plugin states what its camera has,
       * which is why each minimum is a debug event, and strict throws the first instead.
       */
      const { maxSessions } = this.webrtc.options
      const minimums = (maxSessions < WEBRTC_MINIMUM_SESSIONS)
        ? [...sensors.minimums, `The WebRTC streaming holds at most ${counted(maxSessions, 'session')} per video sensor, but the specification requires at least six.`]
        : sensors.minimums

      if (strict && (minimums.length > 0)) {
        throw new TypeError(minimums[0])
      }

      for (const sentence of minimums) {
        this.reporter.debug(CONTROLLER_DEBUG, 'below-minimum', () => ({ sentence }))
      }
    } else {
      for (const member of ['delegate', 'streamingOptions'] as const) {
        if (options[member] === undefined) {
          throw new TypeError(`A camera without the camera capabilities block needs its ${member} option, since it streams through its legacy stream `
            + 'management.')
        }
      }

      if (options.recording && !options.recording.options) {
        throw new TypeError('A camera without the camera capabilities block needs the recording option\'s options, because it records through them alone.')
      }

      this.legacy = {
        delegate: options.delegate,
        streamingOptions: options.streamingOptions,
        streamCount: Math.max(1, options.cameraStreamCount || 1),
      }
      this.recording = options.recording
    }

    // Legacy mode keeps a legacy camera's Microphone and Speaker out, since the accessory carries its own audio services there.
    this.legacyMode = legacyMode
  }

  /**
   * Whether the user's switches allow the camera to record: recording is active, the camera is on and it is not manually disabled, through the recording
   * management's Active, HomeKit Camera Active and Manually Disabled. HomeKit Camera Active and Manually Disabled read as allowing it where the camera
   * does not carry them, and the recording management's Active reads off where the camera carries none. A camera that does not record reads `false`.
   * It reads those switches alone, on a camera with the camera capabilities block and on one without it, and never whether the camera is in service, its
   * accessory published and its source not stated away, which means a camera with the block that is out of service reads `true` where its switches allow recording
   * while the library records nothing for it. Inside an `operating-mode-change` listener it reads the camera's whole state at each change, a restore's and
   * a factory reset's among them, since those store every switch before they raise the event for any.
   */
  get recordingAllowed(): boolean {
    return this.operatingMode.recordingAllowed()
  }

  /**
   * Whether the user's switches allow the camera to stream: the camera is on, streaming as a whole is on and the camera is not manually disabled, through
   * HomeKit Camera Active, the global Streaming Enabled and Manually Disabled, a switch the camera does not carry reading as allowing it. It reads those
   * switches alone, on a camera with the camera capabilities block and on one without it, and never whether the camera is in service, its accessory
   * published and its source not stated away, which means a camera with the block that is out of service reads `true` where its switches allow streaming while the
   * library runs none of its own streams. Inside an `operating-mode-change` listener it reads the camera's whole state at each change, a restore's and a
   * factory reset's among them, since those store every switch before they raise the event for any.
   */
  get streamingAllowed(): boolean {
    return this.operatingMode.streamingAllowed()
  }

  /**
   * Whether a camera with the camera capabilities block that records needs a motion sensor, which the constructor reads before any subclass field is set: a
   * hub starts a camera's recordings at motion, and a doorbell, whose press starts them, overrides this to answer `false`. A camera with the block that
   * records nothing needs none, whatever this answers.
   *
   * @returns Whether the constructor refuses a camera with the block that records and gives no motion sensor.
   */
  protected motionSensorRequired(): boolean {
    return true
  }

  /**
   * @private
   */
  controllerId(): ControllerIdentifier {
    return DefaultControllerType.CAMERA
  }

  // ----------------------------------- STREAM API ------------------------------------

  /**
   * Call this method if you want to forcefully suspend an ongoing streaming session.
   * On a camera without the camera capabilities block, call it where the RTP server or the media encoding meets an unexpected error. On a camera with the
   * block, a failing tier is told through `TierStream.fail`, and this method ends the one view a `live-view-started` event named.
   * The legacy stream holding the identifier tells its delegate STOP for it, a multi-tier or WebRTC session under it ends, and an identifier no session
   * holds is ignored.
   *
   * @param sessionId - id of the current ongoing streaming session
   */
  public forceStopStreamingSession(sessionId: SessionIdentifier): void {
    for (const management of this.streamManagements) {
      if (management.sessionIdentifier === sessionId) {
        management.forceStop()
      }
    }

    for (const management of this.multiTierStreamManagements.values()) {
      void management.endSession(sessionId)
    }

    for (const management of this.webRTCStreamManagements.values()) {
      void management.endSession(sessionId)
    }
  }

  /**
   * The newest keyframe of a video sensor's best running tier on a camera with the camera capabilities block, as a movie of that one picture with its
   * width, height and age, for a snapshot a plugin takes on its own. Nothing is started for it: a tier that is not running keeps no keyframe, and a plugin
   * that wants a keyframe at every call marks a tier `keepRunning`. The movie's bytes are the library's, handed again while that keyframe is the newest.
   * A plugin reads them and never changes them. A tier whose newest keyframe lacks any of HEVC's video, sequence and picture parameter sets, in the
   * keyframe and in its stream's description alike, answers none, and so does a tier whose newest keyframe is a recording's lead-up, and the next tier
   * that runs answers in its place.
   *
   * @param sensorUUID - The video sensor's UUID, in any case, or none for the camera's first sensor.
   * @returns The keyframe, or `undefined` for a camera without the block, a sensor the camera does not have, a camera not configured and a sensor none of
   * whose tiers runs with a newest keyframe a decoder can read that is no recording's lead-up.
   */
  public latestKeyframe(sensorUUID?: string): CameraKeyframe | undefined {
    const sensor = sensorUUID?.toLowerCase() ?? this.sensorRegistry?.sensorUUIDs[0]

    return (sensor === undefined)
      ? undefined
      : this.tierTables.get(sensor)?.latestKeyframe()
  }

  public static generateSynchronisationSource(): number {
    const ssrc = crypto.randomBytes(4) // the first byte is set to zero below, so the range is 0 to 16777215
    ssrc[0] = 0
    return ssrc.readInt32BE(0)
  }

  /**
   * Raises or clears motion on the camera's motion sensor. On a camera with the camera capabilities block it is the way to name the video sensors that saw
   * the motion on a camera of several: it writes the motion sensor's {@link Characteristic.ContributingSensors} before
   * {@link Characteristic.MotionDetected}, the same Motion Detected a plugin may write itself, and motion that names none, a direct write's among it,
   * belongs to every video sensor. On a camera without the block it writes Motion Detected alone, because such a camera has no video sensors to name. A
   * camera with no motion sensor changes nothing and tells of each call once: a camera with the block raises a `value-refused` problem on its channel,
   * printed where nothing subscribes, and any other camera warns.
   *
   * On a camera with the block the motion it reports passes the same guard as any write of Motion Detected, which holds motion back while the motion
   * sensor's {@link Characteristic.MotionEnabled} is off. Raising motion then writes nothing while clearing it always passes, and the library clears
   * standing motion itself as Motion Enabled turns off.
   *
   * @param detected - Whether motion is detected.
   * @param sensorUUIDs - The UUIDs of the video sensors that saw the motion, read only on a camera with the capabilities block.
   */
  public updateMotionDetected(detected: boolean, sensorUUIDs?: readonly string[]): void {
    if (this.motionAttribution) {
      this.motionAttribution.report(detected, sensorUUIDs)
      return
    }

    if (this.motionService) {
      guardedUpdate(this.motionService.getCharacteristic(Characteristic.MotionDetected), detected)
      return
    }

    const sentence = 'The camera has no motion sensor, which means the motion update reaches nothing.'

    // A camera with the capabilities block reports the refusal through its reporter, and a legacy camera, which holds none, warns.
    if (this.reporter) {
      this.reporter.problem({ kind: 'value-refused', level: 'warning', sentence })
    } else {
      console.warn(sentence)
    }
  }

  /**
   * States, for the camera as a whole, that its source is away, back or reconnecting, as {@link CameraSourceState} words it. The statement may come before
   * the controller is configured, holds through every factory reset, unpublish and removal, and does nothing on a camera without the camera capabilities
   * block, whose streams are its plugin's own.
   *
   * While the source is away the camera is out of service: the library asks the plugin for no stream and raises no `tier-failed` problem, ends every view and
   * recording and withdraws every start still pending, refuses every snapshot without calling the snapshot function, a resource request's with the
   * communication failure and one over the data stream as busy, refuses every recording a hub asks for in the answer to its open, as busy, and fails a
   * view's Setup Endpoints at home and its Solicit Offer from away with the communication failure, while each multi-tier stream service's Status Active
   * follows the user's switches alone. The recording serves its segment in progress before it ends. A clip a hub is uploading finishes with the segments
   * its recording served, and a hub's Start for a recording already served opens a clip while the source is away; the recording's own end is told as
   * `cancelled`, an event of the recording stream and not of the clip, while the user's switches, an unpublish, a reset and a removal end every clip. The
   * source's state moves no motion or occupancy sensor's Status Active, which follows HomeKit Camera Active alone. A plugin shows a camera it cannot
   * reach in its own way. Stated available, the camera is in service again while its accessory is published, and each tier the library holds is raised at
   * once: each tier marked keepRunning, and each buffered tier the camera records, a tier on demand raised at a hub's next open. Stated
   * recovering while away, the source is back.
   *
   * Stated recovering while not away, the source is reconnecting and its streams fall silent meanwhile: every tier whose stream is running is held through
   * the reconnect for up to 30 seconds, whoever holds it, a tier the library holds raising no `tier-stalled` problem, its views and an open recording
   * waiting on it, and the tier's next picture ends the wait. A tier that hands over no picture by then fails with one `stream-failed` problem, an open
   * recording told of the gap, each view on it staying open and asking for it again, and a tier the library holds raises `tier-failed` and is asked for
   * again. A tier that has handed over no picture yet is left to the bound on its first picture, and a second statement during the wait stretches nothing.
   * A value that is none of the source's states throws a `TypeError`, on every camera.
   *
   * @param state - The source's state.
   */
  public updateSourceState(state: CameraSourceState): void {
    if (!SOURCE_STATES.includes(state)) {
      throw new TypeError(`The source state ${String(state)} is none of 'available', 'recovering' and 'away'.`)
    }

    if (this.legacy) {
      return
    }

    // A source reconnecting while it is not away holds each running tier through the reconnect, and one stated reconnecting while away is back. Every
    // keeper is told before any table, which keeps a keeper's gap clock ahead of its demand's at the deadline they share: an open recording is told of
    // the gap before the demand's end empties the tier's buffer.
    if ((state === 'recovering') && !this.sourceAway) {
      for (const keeper of this.keepers.every) {
        keeper.sourceRecovering()
      }

      for (const table of this.tierTables.values()) {
        table.sourceRecovering()
      }

      return
    }

    const away = state === 'away'

    if (away === this.sourceAway) {
      return
    }

    const inService = this.operatingMode.inService()

    this.sourceAway = away
    this.serviceChanged(inService)
  }

  // ----------------------------- MICROPHONE/SPEAKER API ------------------------------

  /**
   * Mutes or unmutes the camera's Microphone, writing its Mute, and raises no `microphone-change` event, since the plugin made the change. A camera that
   * publishes no Microphone ignores the call.
   *
   * On a camera with the camera capabilities block the library mutes the camera's live sound itself, whether the plugin or a HomeKit controller muted it:
   * a muted Microphone sends a view at home or from away no sound, while a recording keeps its sound as Recording Audio Active says, and the camera keeps
   * the mute across a restart. Mute is written there only where it holds another value. A camera without the block writes Mute at each call, and its
   * plugin mutes its own streams.
   *
   * @param muted - Whether the Microphone is muted.
   */
  public setMicrophoneMuted(muted = true): void {
    if (!this.microphoneService) {
      return
    }

    if (!this.legacy) {
      this.muteMicrophone(muted)
      return
    }

    this.microphoneMuted = muted
    guardedUpdate(this.microphoneService.getCharacteristic(Characteristic.Mute), muted)
  }

  public setMicrophoneVolume(volume: number): void {
    if (!this.microphoneService) {
      return
    }

    this.microphoneVolume = volume
    guardedUpdate(this.microphoneService.getCharacteristic(Characteristic.Volume), volume)
  }

  /**
   * Mutes or unmutes the camera's Speaker, writing its Mute, and raises no `speaker-change` event, since the plugin made the change. A camera that publishes
   * no Speaker ignores the call.
   *
   * On a camera with the camera capabilities block the library mutes talkback itself, whether the plugin or a HomeKit controller muted it: a muted Speaker
   * has the library write no talkback packet to a sink and start none, at home and from away, a sink already started stays started, and the camera keeps
   * the mute across a restart. Mute is written there only where it holds another value. A camera without the block writes Mute at each call, and its
   * plugin mutes its own talkback.
   *
   * @param muted - Whether the Speaker is muted.
   */
  public setSpeakerMuted(muted = true): void {
    if (!this.speakerService) {
      return
    }

    if (!this.legacy) {
      this.muteSpeaker(muted)
      return
    }

    this.speakerMuted = muted
    guardedUpdate(this.speakerService.getCharacteristic(Characteristic.Mute), muted)
  }

  public setSpeakerVolume(volume: number): void {
    if (!this.speakerService) {
      return
    }

    this.speakerVolume = volume
    guardedUpdate(this.speakerService.getCharacteristic(Characteristic.Volume), volume)
  }

  /* The one setter of a camera with the block's Microphone mute, which a HomeKit write, the plugin's setter, a restore and a factory reset each call, and a
   * legacy camera never does: it assigns the field, writes Mute where it holds another value and sets every tier table's flag, and each running demand's sound
   * follows from its next release. The setter also tells the state-change delegate where the field moved, which is how the mute is stored.
   */
  private muteMicrophone(muted: boolean): void {
    const moved = this.microphoneMuted !== muted

    this.microphoneMuted = muted
    writeMute(this.microphoneService, muted)

    for (const table of this.tierTables.values()) {
      table.muteMicrophone(muted)
    }

    if (moved) {
      this.stateChangeDelegate?.()
    }
  }

  /* The one setter of a camera with the block's Speaker mute, which a HomeKit write, the plugin's setter, a restore and a factory reset each call, and a
   * legacy camera never does: it assigns the field, which every talkback reads at each packet, writes Mute where it holds another value, and tells the
   * state-change delegate where the field moved, which is how the mute is stored.
   */
  private muteSpeaker(muted: boolean): void {
    const moved = this.speakerMuted !== muted

    this.speakerMuted = muted
    writeMute(this.speakerService, muted)

    if (moved) {
      this.stateChangeDelegate?.()
    }
  }

  private emitMicrophoneChange(): void {
    dispatchEvent(this, CameraControllerEvents.MICROPHONE_PROPERTIES_CHANGED, this.reporter, this.microphoneMuted, this.microphoneVolume)
  }

  private emitSpeakerChange(): void {
    dispatchEvent(this, CameraControllerEvents.SPEAKER_PROPERTIES_CHANGED, this.reporter, this.speakerMuted, this.speakerVolume)
  }

  // -----------------------------------------------------------------------------------
  /**
   * @private
   */
  constructServices(): CameraControllerServiceMap {
    for (let i = 0; i < (this.legacy?.streamCount ?? 0); i++) {
      this.createStreamManagement(i)
    }

    if (this.microphoneWanted()) {
      this.microphoneService = this.createMicrophoneService()
    }

    if (this.speakerWanted()) {
      this.speakerService = this.createSpeakerService()
    }

    if (this.sensorOptions?.motion) {
      if (typeof this.sensorOptions.motion === 'boolean') {
        this.motionService = activeSensor(new Service.MotionSensor('', ''))
      } else {
        this.motionService = this.sensorOptions.motion
        this.motionServiceExternallySupplied = true
      }
    }

    if (this.sensorOptions?.occupancy) {
      if (typeof this.sensorOptions.occupancy === 'boolean') {
        this.occupancyService = activeSensor(new Service.OccupancySensor('', ''))
      } else {
        this.occupancyService = this.sensorOptions.occupancy
        this.occupancyServiceExternallySupplied = true
      }
    }

    const serviceMap: CameraControllerServiceMap = {
      microphone: this.microphoneService,
      speaker: this.speakerService,
      motionService: !this.motionServiceExternallySupplied
        ? this.motionService
        : undefined,
      occupancyService: !this.occupancyServiceExternallySupplied
        ? this.occupancyService
        : undefined,
    }

    // The recording reconciler builds the recording services after the sensors, over a map that holds none of them, and each sensor then links to the
    // recording service, after the data stream service the recording management links itself.
    this.reconcileRecordingServices(serviceMap)

    for (const sensor of [this.motionService, this.occupancyService]) {
      if (sensor) {
        this.recordingManagement?.recordingManagementService.addLinkedService(sensor)
      }
    }

    for (const [index, management] of this.streamManagements.entries()) {
      serviceMap[RTPStreamManagement.serviceKey(index)] = management.getService()
    }

    // The block's reconcilers build its services the same way, the surface after the recording services, which is why the camera state it shares with them takes the
    // recording service's value. Each video sensor's multi-tier stream service is built after the advertisement, in the registry's order, then each sensor's
    // WebRTC stream service and each listed sensor's motion zones service, family by family in the same order, and the map leads with the block's keys.
    for (const reconcile of this.capabilityReconcilers()) {
      reconcile(serviceMap)
    }

    orderServiceMap(serviceMap, this.capabilityServiceKeys())

    return serviceMap
  }

  /**
   * @private
   */
  initWithServices(serviceMap: CameraControllerServiceMap): void | CameraControllerServiceMap {
    const result = this._initWithServices(serviceMap)

    if (result.updated) { // serviceMap must only be returned if anything actually changed
      return result.serviceMap
    }
  }

  /**
   * The services the plugin supplies as its own, which a restored map leaves out even where one is a saved service the plugin handed back: each
   * sensor the plugin supplied. The accessory keeps these at a restore, and removes every other service the map drops.
   * @private
   */
  pluginSuppliedServices(): Service[] {
    const services: Service[] = []

    if (this.motionServiceExternallySupplied && this.motionService) {
      services.push(this.motionService)
    }

    if (this.occupancyServiceExternallySupplied && this.occupancyService) {
      services.push(this.occupancyService)
    }

    return services
  }

  /**
   * The keys of the services the camera keeps from a run with the capabilities block, which its accessory removes once a paired controller has read them:
   * the Camera Capabilities key, for a camera without the block whose map holds a service under it, and none for a camera with the block or a map without
   * one. The camera holds no reference to such a service, which is why its accessory can remove it outside a configure.
   * @param serviceMap - The camera's service map, as its accessory holds it.
   * @private
   */
  keptCapabilityKeys(serviceMap: CameraControllerServiceMap): string[] {
    return (!this.sensorRegistry && (serviceMap[SensorRegistry.SERVICE_KEY] !== undefined))
      ? [SensorRegistry.SERVICE_KEY]
      : []
  }

  /**
   * Builds the Camera Capabilities service a camera without the capabilities block keeps from a run with the block, for an accessory whose last run served
   * one and that holds none at its publish, as one the start built anew holds none: for a camera without the block whose map holds no service under that
   * service's key, the service listing no video sensors, put under the key in the map handed, which is then ordered to lead with it as every map the
   * camera builds does. The accessory adds the service, and removes it once a paired controller has read it, as it removes the one a restore keeps.
   * @param serviceMap - The camera's service map, as its accessory holds it, changed in place.
   * @returns The service, or `undefined` for a camera with the block and for a map that holds one.
   * @private
   */
  buildKeptCapabilities(serviceMap: CameraControllerServiceMap): CameraCapabilities | undefined {
    if (this.sensorRegistry || (serviceMap[SensorRegistry.SERVICE_KEY] !== undefined)) {
      return undefined
    }

    const service = SensorRegistry.buildWithoutSensors()

    serviceMap[SensorRegistry.SERVICE_KEY] = service
    orderServiceMap(serviceMap, this.capabilityServiceKeys())

    return service
  }

  /**
   * The type of every service the camera builds with an empty subtype, by the rules its construct and its restore share: each sensor its options build, its
   * Microphone and Speaker where it publishes them, the recording services where it records, the capabilities block's own services where it has the block,
   * and the HKSV3 recording services where it records with the block. A camera without the block builds a Camera Capabilities service only at its
   * accessory's publish, where the accessory's last run served one, and otherwise adopts the one a run with the block saved: a replacement builds none. The
   * accessory refuses a replacement that would add one of these beside a service of the same type it already holds, before the running camera leaves.
   * @private
   */
  serviceTypesWithoutSubtype(): WithUUID<typeof Service>[] {
    const { bufferRecording, recording, sensorOptions, sensorRegistry } = this
    const records = (recording !== undefined) || (bufferRecording !== undefined)
    const built: readonly (readonly [boolean, readonly WithUUID<typeof Service>[]])[] = [
      [
        sensorOptions?.motion === true,
        [Service.MotionSensor],
      ],
      [
        sensorOptions?.occupancy === true,
        [Service.OccupancySensor],
      ],
      [
        this.microphoneWanted(),
        [Service.Microphone],
      ],
      [
        this.speakerWanted(),
        [Service.Speaker],
      ],
      [
        records,
        [Service.CameraRecordingManagement, Service.CameraOperatingMode, Service.DataStreamTransportManagement],
      ],
      [
        sensorRegistry !== undefined,
        [Service.CameraCapabilities, Service.CameraGlobalOperatingMode],
      ],
      [
        (sensorRegistry !== undefined) && (bufferRecording !== undefined),
        [Service.CameraBufferManagement, Service.CameraClientCertificateManagement, Service.CameraKeyManagement],
      ],
    ]

    return built.flatMap(([builds, types]) => builds
      ? types
      : [])
  }

  protected _initWithServices(serviceMap: CameraControllerServiceMap): { serviceMap: CameraControllerServiceMap, updated: boolean } {
    // Each capability reconciles its own keys, in this order: the sensor reconcilers link their services to the recording service the recording reconciler
    // adopts or creates, the recording service then drops the links to sensors that are no longer the camera's, and the capability key sweep follows every
    // reconciler that claims a prefixed key, the multi-tier and WebRTC stream services' among them. The class that owns a capability's keys walks them, and the
    // controller hands it the factory that wires what it builds. Every reconciler runs, whatever an earlier one answered.
    const reconcilers: ServiceMapReconciler[] = [
      map => RTPStreamManagement.reconcile(map, this.legacy?.streamCount ?? 0, (index, service) => this.createStreamManagement(index, service)),
      map => this.reconcileMicrophone(map),
      map => this.reconcileSpeaker(map),
      map => this.reconcileRecordingServices(map),
      map => this.reconcileMotionSensor(map),
      map => this.reconcileOccupancySensor(map),
      () => this.unlinkReplacedSensors(),
      ...this.capabilityReconcilers(),
      map => this.reconcileCapabilityKeys(map),
      map => this.migrateFromDoorbell(map),
    ]

    let updated = false
    for (const reconcile of reconcilers) {
      if (reconcile(serviceMap)) {
        updated = true
      }
    }

    // A map the reconcilers changed leaves with the block's keys first, and an unchanged one as it was saved. The order is applied here rather than in
    // initWithServices, because the doorbell's restore reaches the base through this method alone.
    if (updated) {
      orderServiceMap(serviceMap, this.capabilityServiceKeys())
    }

    return { serviceMap, updated }
  }

  // The recording services are one set, which the recording management's reconciler adopts or builds while the camera records, through its delegate or
  // from its camera buffer, and deletes from a camera that does not record. A camera with the capabilities block makes its keepers first, whether or not it
  // records: a construct and a restore each run this reconciler once for each configuration, and each sensor's recorder is handed its keepers as it is made.
  private reconcileRecordingServices(serviceMap: CameraControllerServiceMap): boolean {
    if (this.sensorRegistry) {
      this.createKeepers()
    }

    const { bufferRecording, recording } = this
    const create = recording
      ? (services?: RecordingManagementServices) => this.createRecordingManagement(recording.delegate, recording.options, services)
      : bufferRecording && ((services?: RecordingManagementServices) => this.createBufferRecordingManagement(bufferRecording, services))

    return RecordingManagement.reconcile(serviceMap, create)
  }

  // The reconcilers of the capability keys the camera claims, in the order they run. A camera with the block reconciles the surface, the advertisement,
  // then every video sensor's multi-tier stream service, WebRTC stream service and motion zones service, family by family, each family in the registry's
  // order, and last, on a camera that records, the HKSV3 recording management's services, after the recording reconciler has made the feed it uploads from.
  // A camera that records nothing leaves that reconciler out, and the capability key sweep deletes those services where a restored map holds them. A camera
  // without the block reconciles the Camera Capabilities service alone, keeping a saved one with no video sensors listed until its accessory removes it, and
  // building none at a construct or a restore.
  private capabilityReconcilers(): ServiceMapReconciler[] {
    const { bufferRecording, sensorRegistry } = this

    if (!sensorRegistry) {
      return [
        map => SensorRegistry.reconcileWithoutSensors(map),
      ]
    }

    const recording: ServiceMapReconciler[] = bufferRecording
      ? [
          map => CMAFRecordingManagement.reconcile(map, services => this.createCMAFRecordingManagement(services)),
        ]
      : []

    return [
      map => GlobalOperatingMode.reconcile(map, service => this.createGlobalOperatingMode(service)),
      map => sensorRegistry.reconcile(map, service => this.bindCameraCapabilities(service)),
      map => MultiTierStreamManagement.reconcile(
        map,
        this.multiTierStreamManagementOptions(),
        (options, service) => this.createMultiTierStreamManagement(options, service),
      ),
      map => WebRTCStreamManagement.reconcile(
        map,
        this.webRTCStreamManagementOptions(),
        (options, service) => this.createWebRTCStreamManagement(options, service),
      ),
      map => MotionZonesManagement.reconcile(
        map,
        this.motionZonesManagementOptions(),
        (options, service) => this.createMotionZonesManagement(options, service),
      ),
      ...recording,
    ]
  }

  /* The capability keys the camera claims, in the order every map this controller builds, and every restored map its reconcilers change, leads with them.
   * A camera with the block claims Camera Capabilities, Camera Global Operating Mode, then each video sensor's multi-tier stream service, WebRTC stream
   * service and motion zones service, family by family, each family in the registry's order, then the HKSV3 recording management's services on a camera
   * that records. A camera without the block claims the Camera Capabilities key alone, the key of the service it keeps where a restored map holds one or its
   * accessory's publish gave it one, until its accessory removes that service. The accessory adds the services a configure adds in map order and numbers each
   * new service above every number it holds. The block's new services take lower numbers than any other service the same configure adds.
   * Reordering alone is no update: a restored service keeps its number wherever its key stands, and a restore that changes nothing leaves the map as saved.
   */
  private capabilityServiceKeys(): string[] {
    if (!this.sensorRegistry) {
      return [SensorRegistry.SERVICE_KEY]
    }

    return [
      SensorRegistry.SERVICE_KEY,
      GlobalOperatingMode.SERVICE_KEY,
      ...Array.from(this.multiTierStreamManagements.values(), management => management.serviceKey),
      ...Array.from(this.webRTCStreamManagements.values(), management => management.serviceKey),
      ...Array.from(this.motionZonesManagements.values(), management => management.serviceKey),
      ...(this.bufferRecording
        ? CMAFRecordingManagement.SERVICE_KEY_ORDER
        : []),
    ]
  }

  /* Whether the camera publishes its Microphone, the one rule a construct and a restore share: a camera with the block always, since it always states one
   * audio tier, and a legacy camera while it streams audio, which legacy mode keeps out, because the accessory carries its own audio services there.
   */
  private microphoneWanted(): boolean {
    return this.legacy
      ? !this.legacyMode && !!this.legacy.streamingOptions.audio
      : true
  }

  /* Whether the camera publishes its Speaker, the one rule a construct and a restore share: a camera with the block publishes it exactly where its multi-tier delegate
   * has talkbackStarted, which means a controller offers talkback to a camera that takes it. A legacy camera publishes it while it streams two-way audio, which legacy
   * mode keeps out for the same reason it keeps out the Microphone.
   */
  private speakerWanted(): boolean {
    return this.legacy
      ? !this.legacyMode && !!this.legacy.streamingOptions.audio?.twoWayAudio
      : typeof this.streaming?.delegate.talkbackStarted === 'function'
  }

  private reconcileMicrophone(serviceMap: CameraControllerServiceMap): boolean {
    const { service, modified } = reconcileAudioService(serviceMap, 'microphone', this.microphoneWanted(), () => this.createMicrophoneService())
    this.microphoneService = service
    return modified
  }

  private reconcileSpeaker(serviceMap: CameraControllerServiceMap): boolean {
    const { service, modified } = reconcileAudioService(serviceMap, 'speaker', this.speakerWanted(), () => this.createSpeakerService())
    this.speakerService = service
    return modified
  }

  private reconcileMotionSensor(serviceMap: CameraControllerServiceMap): boolean {
    const option = this.sensorOptions?.motion
    const { service, modified } = this.reconcileSensor(serviceMap, 'motionService', option, () => activeSensor(new Service.MotionSensor('', '')))

    if (service) {
      this.motionService = service

      if (typeof option !== 'boolean') {
        this.motionServiceExternallySupplied = true
      }
    }

    /* A camera restored without the capabilities block whose saved map carries a capability key the camera does not claim, which the capability key sweep
     * deletes, returns from a run with the block, when the controller added Contributing Sensors and Motion Enabled to its motion sensor. They leave the
     * motion sensor in use at that restore, whoever built it, a plugin's own among them. A later restore finds the kept Camera Capabilities key alone, or no
     * capability key once its accessory has removed that service, as a camera that never had the block finds none: each keeps whatever the plugin gave its
     * sensor.
     */
    if (!this.sensorRegistry && service && this.unclaimedCapabilityKeys(serviceMap).length > 0) {
      for (const type of [Characteristic.ContributingSensors, Characteristic.MotionEnabled]) {
        const characteristic = service.characteristics.find(candidate => candidate.UUID === type.UUID)

        if (characteristic) {
          service.removeCharacteristic(characteristic)
        }
      }
    }

    return modified
  }

  private reconcileOccupancySensor(serviceMap: CameraControllerServiceMap): boolean {
    const option = this.sensorOptions?.occupancy
    const { service, modified } = this.reconcileSensor(serviceMap, 'occupancyService', option, () => activeSensor(new Service.OccupancySensor('', '')))

    if (service) {
      this.occupancyService = service

      if (typeof option !== 'boolean') {
        this.occupancyServiceExternallySupplied = true
      }
    }

    return modified
  }

  /* The rule the motion and the occupancy sensor share. A sensor its option leaves out is deleted from the map. A boolean option adopts the saved sensor or
   * creates one and inserts it under its key, which is why the accessory adds it through the map as it adds any service a restore inserts. A service option is the
   * plugin's own sensor, which the plugin restores itself, and a saved sensor it replaces is deleted from the map. A deleted sensor is unlinked from the
   * recording service first, and the wanted sensor is linked to it, its Status Active written here only where the reconciler creates it. An external sensor
   * an earlier run linked is not in the map, which is why unlinkReplacedSensors unlinks it once both sensors are reconciled.
   */
  private reconcileSensor(
    serviceMap: CameraControllerServiceMap,
    key: 'motionService' | 'occupancyService',
    option: Service | boolean | undefined,
    create: () => Service,
  ): { service?: Service, modified: boolean } {
    const saved = serviceMap[key]
    const recordingService = this.recordingManagement?.recordingManagementService

    if (!option) {
      if (!saved) {
        return { modified: false }
      }

      recordingService?.removeLinkedService(saved)
      delete serviceMap[key]
      return { modified: true }
    }

    let service: Service
    let modified = false
    if (typeof option === 'boolean') {
      if (saved) {
        service = saved
      } else {
        service = create()
        serviceMap[key] = service
        modified = true
      }
    } else {
      service = option

      if (saved) {
        recordingService?.removeLinkedService(saved)
        delete serviceMap[key]
        modified = true
      }
    }

    recordingService?.addLinkedService(service)
    return { service, modified }
  }

  /* A restored recording service keeps the links it was saved with. A sensor the plugin supplied in an earlier run is not in the map, so when the plugin has
   * replaced or dropped it since, it is still linked and still triggers recordings beside the camera's current sensors. The controller owns the recording
   * service's sensor links, which is why every motion or occupancy sensor linked to it that is not the camera's own sensor of that type is unlinked, one the
   * plugin linked there itself among them. The service stays on the accessory, and the map is unchanged.
   */
  private unlinkReplacedSensors(): boolean {
    const recordingService = this.recordingManagement?.recordingManagementService
    if (!recordingService) {
      return false
    }

    for (const linked of [...recordingService.linkedServices]) {
      if ((linked.UUID === Service.MotionSensor.UUID && linked !== this.motionService)
        || (linked.UUID === Service.OccupancySensor.UUID && linked !== this.occupancyService)) {
        recordingService.removeLinkedService(linked)
      }
    }

    return false
  }

  // Every key under the capability prefix that the configured camera does not claim is deleted, whichever run of the camera saved it. A camera with the
  // block claims the surface's key, the advertisement's and the key of each per-sensor management the reconcile built, the WebRTC and motion zones
  // managements among them, and the HKSV3 recording management's keys on a camera that records. The services of a video sensor missing from the plugin's
  // inventory are deleted, as is every zones key of a sensor whose entry gives no motionZones function and every HKSV3 recording key of a camera that
  // records nothing. A camera without the block claims the advertisement's key alone, which keeps a saved Camera Capabilities service, until its accessory
  // removes it, and deletes every other service of the block, its WebRTC services among them.
  private reconcileCapabilityKeys(serviceMap: CameraControllerServiceMap): boolean {
    const unclaimed = this.unclaimedCapabilityKeys(serviceMap)

    for (const key of unclaimed) {
      delete serviceMap[key]
    }

    return unclaimed.length > 0
  }

  // The keys under the capability prefix the camera does not claim, which the capability key sweep deletes. A camera with the block claims each per-sensor
  // key as its reconcilers build the sensor's management, which is why the sweep reads these after every reconciler that claims a key.
  private unclaimedCapabilityKeys(serviceMap: CameraControllerServiceMap): string[] {
    const claimed = this.capabilityServiceKeys()

    return Object.keys(serviceMap).filter(key => key.startsWith(CAPABILITY_KEY_PREFIX) && !claimed.includes(key))
  }

  // overwritten in DoorbellController (to avoid cyclic dependencies, I hate typescript for that)
  protected migrateFromDoorbell(serviceMap: ControllerServiceMap): boolean {
    if (serviceMap.doorbell) { // See NOTICE in DoorbellController
      delete serviceMap.doorbell
      return true
    }

    return false
  }

  protected retrieveEventTriggerOptions(): Set<EventTriggerOption> {
    if (!this.recording) {
      return new Set()
    }

    const triggerOptions = new Set<EventTriggerOption>()

    if (this.recording.options.overrideEventTriggerOptions) {
      for (const option of this.recording.options.overrideEventTriggerOptions) {
        triggerOptions.add(option)
      }
    }

    if (this.sensorOptions?.motion) {
      triggerOptions.add(EventTriggerOption.MOTION)
    }

    // this method is overwritten by the `DoorbellController` to automatically configure EventTriggerOption.DOORBELL

    return triggerOptions
  }

  /**
   * @private
   */
  configureServices(): void {
    /* A HomeKit write of Mute on a camera with the block answers first, since the characteristic takes the written value inside the callback, and then
     * calls the mute's one setter, which finds the characteristic holding the value and writes nothing: the write fires its one change before its one
     * event. A legacy camera's write assigns the field and answers. The ownership stack releases each handler at a removal, since a controller built later
     * over the same services adds its own.
     */
    if (this.microphoneService) {
      const mute = this.microphoneService.getCharacteristic(Characteristic.Mute)
      const volume = this.microphoneService.getCharacteristic(Characteristic.Volume)

      this.ownership.use(onCharacteristic(mute, CharacteristicEventTypes.GET, (callback) => {
        callback(undefined, this.microphoneMuted)
      }))
      this.ownership.use(onCharacteristic(mute, CharacteristicEventTypes.SET, (value, callback) => {
        if (this.legacy) {
          this.microphoneMuted = value as boolean
          callback()
        } else {
          callback()
          this.muteMicrophone(value as boolean)
        }

        this.emitMicrophoneChange()
      }))
      this.ownership.use(onCharacteristic(volume, CharacteristicEventTypes.GET, (callback) => {
        callback(undefined, this.microphoneVolume)
      }))
      this.ownership.use(onCharacteristic(volume, CharacteristicEventTypes.SET, (value, callback) => {
        this.microphoneVolume = value as number
        callback()
        this.emitMicrophoneChange()
      }))
    }

    if (this.speakerService) {
      const mute = this.speakerService.getCharacteristic(Characteristic.Mute)
      const volume = this.speakerService.getCharacteristic(Characteristic.Volume)

      this.ownership.use(onCharacteristic(mute, CharacteristicEventTypes.GET, (callback) => {
        callback(undefined, this.speakerMuted)
      }))
      this.ownership.use(onCharacteristic(mute, CharacteristicEventTypes.SET, (value, callback) => {
        if (this.legacy) {
          this.speakerMuted = value as boolean
          callback()
        } else {
          callback()
          this.muteSpeaker(value as boolean)
        }

        this.emitSpeakerChange()
      }))
      this.ownership.use(onCharacteristic(volume, CharacteristicEventTypes.GET, (callback) => {
        callback(undefined, this.speakerVolume)
      }))
      this.ownership.use(onCharacteristic(volume, CharacteristicEventTypes.SET, (value, callback) => {
        this.speakerVolume = value as number
        callback()
        this.emitSpeakerChange()
      }))
    }

    /* The sensors' Status Active follows HomeKit Camera Active: through the recording management, which holds the sensors, on a camera that records, and
     * through this configuration's own policy on a camera with the block that records nothing, whose global service carries HomeKit Camera Active alone.
     * The policy tells its subscriber of every value a restore and a factory reset write, unchanged values among them, which means the subscription
     * alone keeps the sensors in step at a change, a restore and a factory reset.
     */
    const sensors = [this.motionService, this.occupancyService].filter(sensor => sensor !== undefined)

    if (this.recordingManagement) {
      this.recordingManagement.sensorServices.push(...sensors)
    } else if (this.sensorRegistry) {
      this.operatingMode.subscribe('homeKitCameraActive', active => writeSensorStatusActive(sensors, active))
    }

    // On a camera with the capabilities block the motion sensor, whoever built it, projects the policy's Motion Enabled, and the attribution keeps its
    // Contributing Sensors in step with Motion Detected.
    const { motionService, sensorRegistry } = this
    if (sensorRegistry && motionService) {
      this.operatingMode.bindMotionSensor(motionService)

      const attribution = new MotionAttribution(motionService, sensorRegistry.sensorUUIDs, this.reporter!)
      this.motionAttribution = attribution

      /* One listener takes each edge of Motion Detected, a report's and a direct write's alike, and hands it to every consumer of motion, the attribution,
       * the HKSV3 recording management's event queue and each sensor's recorder, whose hold of a tier on demand also reads the value this characteristic
       * holds. No consumer listens on its own. The listener skips a write that leaves the value as it stands and is registered ahead of the service's own
       * listener: the attribution writes its list before the service forwards the motion change. The ownership stack releases it at a removal.
       */
      const motionDetected = motionService.getCharacteristic(Characteristic.MotionDetected)
      const recordingManagement = this.cmafRecordingManagement
      const recorders = Array.from(this.bufferRecorders.values())
      const motionChanged = ({ newValue, oldValue }: CharacteristicChange): void => {
        if (!!newValue !== !!oldValue) {
          attribution.motionChanged(!!newValue)
          recordingManagement?.motionChanged(!!newValue)

          for (const recorder of recorders) {
            recorder.motionChanged(!!newValue)
          }
        }
      }

      this.recordedMotion = motionDetected
      motionDetected.prependListener(CharacteristicEventTypes.CHANGE, motionChanged)
      this.ownership.defer(() => motionDetected.removeListener(CharacteristicEventTypes.CHANGE, motionChanged))

      /* Motion Detected stores no motion while Motion Enabled reads off, whoever writes it and by whichever call, and a clear is stored as written. The
       * guard sits in the characteristic's own value path rather than a listener, since a hub has been told a value before any listener can answer it. It
       * reads this configuration's policy at each value, and the ownership stack removes it at a removal, as it releases the listener above.
       */
      const policy = this.operatingMode

      this.ownership.use(guardValues(motionDetected, value => (value && !policy.motionEnabled)
        ? false
        : value))

      /* Motion Enabled turned off clears standing motion through the report's own path. The attribution empties its list and every consumer hears the
       * clear: at each write of off, a restore's among them, through the subscription on this configuration's policy, and once here where it reads off
       * already, since the sensor's first projection is no write and tells no subscriber.
       */
      this.operatingMode.subscribe('motionEnabled', (enabled) => {
        if (!enabled) {
          this.updateMotionDetected(false)
        }
      })

      if (!this.operatingMode.motionEnabled) {
        this.updateMotionDetected(false)
      }
    }

    for (const management of this.multiTierStreamManagements.values()) {
      management.configureServices()
    }

    /* The controller binds each WebRTC service's Streaming Enabled into the policy under its key, and the key's stream gate, which its Solicit Offer
     * queries, reads it. The controller also subscribes the key's streamOpen derivation, the gate read open, which means a camera that stops allowing the service's
     * sessions, or goes out of service, releases its answers and ends them. The controller makes the bind and the subscription because the class takes its gate as a
     * function and holds no policy. The session end runs ahead of every hook and state-change delegate, because the policy tells its derivations before the
     * field-change hook and the state-change delegate.
     */
    for (const management of this.webRTCStreamManagements.values()) {
      this.operatingMode.bindStreamingEnabled(management.serviceKey, management.getService().getCharacteristic(Characteristic.StreamingEnabled))
      this.operatingMode.subscribeDerivation('streamOpen', (open) => {
        if (!open) {
          void management.endAllSessions()
        }
      }, management.serviceKey)
    }

    /* A camera that records from its camera buffer holds each recorded tier of every sensor it records, a buffered tier while the user's switch allows
     * recording and the camera is in service, its accessory published and its source not stated away, and a tier on demand from a hub's open, and each tier
     * marked keepRunning while the user's switch allows streaming and the camera is in service, from this configure on, the tier tables standing. Each
     * sensor's recorder is configured in the sensors' order. The plugin's tierDemandStarted runs here for each tier a reason holds already, and otherwise
     * once the camera is in service or, for a recorded tier on demand, at a hub's open.
     */
    for (const recorder of this.bufferRecorders.values()) {
      recorder.configure()
    }

    this.operatingMode.subscribeDerivation('streamingInService', () => this.keepRunning())
    this.keepRunning()
  }

  /* Raises or releases the keepRunning reason of each listed tier's keeper, as streaming is allowed and the camera is in service or not: at a configure,
   * at each move of the policy's streamingInService through the subscription on this configuration's policy, which handleControllerRemoved disposes, and
   * once a reset has run. A keeper's raise calls the plugin's tierDemandStarted in the same turn, and a release calls what a start registered, which means the
   * plugin can change whether the camera is in service inside such a call: a start that states its source away has the policy tell every subscriber,
   * this one among them, before this loop reaches its next keeper. The loop reads the policy at each keeper rather than once before it: it raises
   * nothing once the camera is out of service and releases nothing once it is back.
   */
  private keepRunning(): void {
    for (const keeper of this.keepers.listed) {
      if (this.operatingMode.streamingInService()) {
        keeper.raise('keepRunning')
      } else {
        keeper.release('keepRunning')
      }
    }
  }

  /* Each factory below wires what it builds into this controller and registers it on the ownership stack, the one place a removal releases it from. A
   * legacy stream is a legacy camera's alone, since a camera with the block counts none: this factory reads the legacy streaming every such camera holds.
   */
  private createStreamManagement(index: number, service?: CameraRTPStreamManagement): RTPStreamManagement {
    const operatingMode = this.operatingMode
    const { delegate, streamingOptions } = this.legacy!
    const management = new RTPStreamManagement(index, streamingOptions, delegate, service, () => operatingMode.legacyStreamingDisabled(index))
    operatingMode.bindStream(index, management.getService())

    /* The camera's half of the disable transition: the stream hears its own Active, and the camera's state, which this controller owns, moves through the
     * policy. A camera that stops allowing streams releases every answer the stream's Setup Endpoints holds. The subscription lives on this policy,
     * which handleControllerRemoved disposes, and it ends with this controller's managements.
     */
    operatingMode.subscribeDerivation('streamingAllowed', (allowed) => {
      if (!allowed) {
        management.service.getCharacteristic(Characteristic.SetupEndpoints).releaseTransientAnswers()
      }
    })

    this.streamManagements.push(this.ownership.adopt(management, stream => stream.destroy()))
    return management
  }

  private createMicrophoneService(): Microphone {
    const microphone = new Service.Microphone('', '')
    microphone.setCharacteristic(Characteristic.Volume, this.microphoneVolume)
    return microphone
  }

  private createSpeakerService(): Speaker {
    const speaker = new Service.Speaker('', '')
    speaker.setCharacteristic(Characteristic.Volume, this.speakerVolume)
    return speaker
  }

  /* The recording management reads the event triggers from the recording and sensor options the controller keeps. On a camera with the capabilities block
   * it takes the configuration's feed, which turns on the producer reference time box its recordings carry and serves those recordings to the HKSV3
   * recording management's clips, the recorder of each sensor the camera records, which each of that sensor's streams calls and whose decision it asks
   * before it answers a recording open of that sensor, and every sensor the camera lists, and it answers the snapshots a hub asks over the data stream
   * through this controller's snapshot gate, whose cause of a refusal it maps to its own reason, its fetch, and the route that tells this controller's
   * `snapshot-refused` event of a size the management refuses. The feed goes on the ownership stack before that management: a removal drops the
   * management first. The feed's `store-full` problem names the sensor of the recording that gave up its bytes first and goes through this
   * configuration's reporter, as each failed call of a recorder does.
   */
  private createRecordingManagement(
    delegate: CameraRecordingDelegate,
    options: CameraRecordingOptions | undefined,
    services?: RecordingManagementServices,
    recorders?: ReadonlyMap<string, BufferRecorder>,
  ): RecordingManagement {
    const { bufferRecording } = this
    const feed = bufferRecording && this.ownership.use(new ServedRecordings({
      reporter: this.reporter!,
      sensors: bufferRecording.sensors.map(({ sensorUUID }) => sensorUUID),
    }))
    const capabilities = feed && {
      feed,
      recorders: recorders!,
      reporter: this.reporter!,
      sensors: this.sensorStreamTiers().map(({ sensorUUID }) => sensorUUID),
      snapshot: {
        refusal: (reason: ResourceRequestReason | undefined): SnapshotRefusal | undefined => this.snapshotGate(this.reporter!.name, reason),
        fetch: async (request: SnapshotFetch): Promise<Buffer> => await this.fetchSnapshot(request),
        sizeRefused: (reason: ResourceRequestReason | undefined): void => this.snapshotRefused('size-refused', reason),
      },
    }
    const management = new RecordingManagement(options, delegate, this.retrieveEventTriggerOptions(), services, this.operatingMode, capabilities)
    this.servedRecordings = feed
    this.recordingManagement = this.ownership.adopt(management, recordingManagement => recordingManagement.destroy())
    return management
  }

  /* One keeper for each video tier the library holds itself, made at each configuration of a camera with the capabilities block ahead of its recording
   * management, whether or not the camera records: each tier the camera records, whose recording reason its sensor's recorder drives, and each tier
   * marked keepRunning, whose keepRunning reason the controller drives. A recorded tier marked keepRunning takes one keeper, which raises one demand and
   * one set of problems. A recorded tier's keeper spans that tier's own settled prebuffer while its recording reason stands, nothing for a tier on
   * demand, whose settled prebuffer is 0, and a keeper of a tier the camera does not record is given a prebuffer of 0, which it never reads, since its
   * recording reason never stands. Each recorded sensor's keepers go into its recorder's lists here, every recorded tier's, the buffered tiers' and the
   * on-demand tiers', each the served tier's first where it stands in it and then in the sensor's order, a tier no viewer is offered among them, which
   * means no later call site works out a tier's supply again. The served tier's keeper alone tells its sensor's recorder of this configuration of a long
   * gap: a sensor's served tier alone decides its recording, and nothing another recorded tier's stream does ends one. Each keeper reaches its tier's
   * buffer through the sensor's tier table by a lookup, since the tables are built after the recording reconciler, reports through this configuration's
   * reporter, and goes on the ownership stack ahead of the recording management. A removal closes every keeper and releases its reasons before it
   * disposes of the stack, which is why the stack's order of the keepers and the management changes nothing.
   */
  private createKeepers(): void {
    const { bufferRecording } = this
    const reporter = this.reporter!
    const tierTable = (sensorUUID: string): TierTable | undefined => this.tierTables.get(sensorUUID)
    const keepers = new Map<string, TierKeeper>()
    const recorded = new Map<string, RecordedKeepers>()

    for (const { prebuffers, sensorUUID, served, tierIds } of bufferRecording?.sensors ?? []) {
      const lists: { buffered: TierKeeper[], every: TierKeeper[], onDemand: TierKeeper[] } = { buffered: [], every: [], onDemand: [] }
      const order = [
        served,
        ...tierIds.filter(id => id !== served),
      ]

      for (const tierId of order) {
        const prebuffer = prebuffers.get(tierId)!
        const keeper = new TierKeeper({
          gap: (tierId === served)
            ? () => this.bufferRecorders.get(sensorUUID)?.lapsed()
            : undefined,
          prebuffer,
          reporter,
          sensorUUID,
          tierId,
          tierTable,
        })

        keepers.set(`${sensorUUID} ${tierId}`, keeper)
        lists.every.push(keeper)

        if (prebuffer > 0) {
          lists.buffered.push(keeper)
        } else {
          lists.onDemand.push(keeper)
        }
      }

      recorded.set(sensorUUID, lists)
    }

    const marked = this.sensorStreamTiers().flatMap(({ tiers }) => Array.from(tiers.values()).filter(tier => tier.keepRunning))
    const listed = marked.map(({ id: tierId, sensorUUID }) => {
      const key = `${sensorUUID} ${tierId}`
      const made = keepers.get(key) ?? new TierKeeper({
        prebuffer: 0,
        reporter,
        sensorUUID,
        tierId,
        tierTable,
      })

      keepers.set(key, made)

      return made
    })
    const every = Array.from(keepers.values())

    for (const made of every) {
      this.ownership.use(made)
    }

    this.keepers = { every, listed, recorded }
  }

  /* A camera with the camera capabilities block that records does so from its camera buffer, through one recorder for each sensor it records, made in
   * the sensors' order: its recording management takes the recorders, each the delegate of its own sensor's streams, whose decision on each open of that
   * sensor it asks before it answers the open, the first its public delegate, and no legacy options. Each recorder is this configuration's, handed its
   * sensor's keepers in the lists the keepers' factory made and the one consent every recorder of the configuration asks, which reports a wrong answer of
   * the plugin's shouldRecord once for the configuration, and goes on the ownership stack after the management: a removal drops them first, in no promised
   * order. Each reaches its served tier's buffer through its sensor's tier table, by a lookup, since the tables are built after the recording reconciler,
   * and reads the Motion Detected the configure's one listener was added to. Every problem goes through this configuration's reporter and every recording
   * event through the guarded dispatch.
   */
  private createBufferRecordingManagement(recording: BufferRecording, services?: RecordingManagementServices): RecordingManagement {
    const consent = recordingConsent(recording.shouldRecord, this.reporter!)
    const recorders = new Map(recording.sensors.map(sensor => [
      sensor.sensorUUID,
      new BufferRecorder({
        ...sensor,
        consent,
        ended: end => dispatchEvent(this, CameraControllerEvents.RECORDING_ENDED, this.reporter, end),
        keepers: this.keepers.recorded.get(sensor.sensorUUID)!,
        motion: () => !!this.recordedMotion?.value,
        policy: this.operatingMode,
        reporter: this.reporter!,
        started: start => dispatchEvent(this, CameraControllerEvents.RECORDING_STARTED, this.reporter, start),
        tierTable: sensorUUID => this.tierTables.get(sensorUUID),
      }),
    ]))
    const [first] = recorders.values()
    const management = this.createRecordingManagement(first, undefined, services, recorders)

    for (const [sensorUUID, recorder] of recorders) {
      this.bufferRecorders.set(sensorUUID, this.ownership.use(recorder))
    }

    return management
  }

  /* The HKSV3 recording management takes the policy that gates its clips, the feed they upload from, each recorded sensor's tiers and the longest segment
   * its recording can cut, and this configuration's reporter, and the accessory's context once one is held. Each sensor's recorded tiers are the settled
   * answer's, each with its quality and its stated bit rates from the sensor's tier set, in bits per second where the tier states kbps, beside its served
   * tier, its stated sound and, where the block lists more than one video sensor, its UUID, which each clip of its recording names in its playlist because
   * the Home app on iOS 27.3 shows "No Recording" for such a camera's clip that names none. A camera of one sensor gives no UUID, and a hub's open for it
   * names none. That segment is the camera buffer's longest reach at the sensor's settled prebuffer, in whole seconds rounded up, since its recorder cuts
   * none longer, at a keyframe or as it stands: that prebuffer is its served tier's and the longest any of its recorded tiers keeps, every buffered tier
   * sharing the one length the camera states and a tier on demand keeping none.
   */
  private createCMAFRecordingManagement(services: Partial<CMAFRecordingServices>): CMAFRecordingManagement {
    const sets = this.sensorStreamTiers()
    const management = new CMAFRecordingManagement({
      feed: this.servedRecordings!,
      policy: this.operatingMode,
      recorded: new Map(this.bufferRecording!.sensors.map(({ prebuffer, sensorUUID, served, tierIds }) => {
        const { audioStreamTiers, tiers } = sets.find(set => set.sensorUUID === sensorUUID)!

        return [
          sensorUUID,
          {
            sensorUUID: (sets.length > 1)
              ? sensorUUID
              : undefined,
            served,
            sound: audioStreamTiers.tiers[0].targetAverageBitrate,
            targetDuration: Math.ceil(longestReach(prebuffer) / 1000),
            tiers: new Map(tierIds.map((tierId) => {
              const { bitrate, peakBitrate, quality } = tiers.get(tierId)!

              return [
                tierId,
                { average: bitrate * 1000, peak: peakBitrate * 1000, quality },
              ]
            })),
          },
        ]
      })),
      reporter: this.reporter!,
    }, services)
    this.cmafRecordingManagement = this.ownership.adopt(management, cmafRecordingManagement => void cmafRecordingManagement.destroy())

    if (this.accessoryContext) {
      management.handleAccessoryContext(this.accessoryContext)
    }

    return management
  }

  private createGlobalOperatingMode(service?: CameraGlobalOperatingMode): GlobalOperatingMode {
    return new GlobalOperatingMode(this.operatingMode, service)
  }

  private bindCameraCapabilities(service: CameraCapabilities): void {
    this.operatingMode.bindCameraCapabilities(service)
  }

  private createMultiTierStreamManagement(options: MultiTierStreamManagementOptions, service?: CameraMultiTierRTPStreamManagement): MultiTierStreamManagement {
    const management = new MultiTierStreamManagement(options, this.operatingMode, service)
    this.multiTierStreamManagements.set(options.table.sensorUUID, this.ownership.adopt(management, multiTier => void multiTier.destroy()))
    this.tierTables.set(options.table.sensorUUID, options.table)
    return management
  }

  // The WebRTC management's gate queries the policy it was built with, as the legacy stream's does. A removed controller's management never reads its
  // successor's. The engine's werift load starts here: a camera without the block never loads werift, and a first offer finds it loaded.
  private createWebRTCStreamManagement(options: WebRTCStreamManagementOptions, service?: CameraWebRTCStreamManagement): WebRTCStreamManagement {
    const operatingMode = this.operatingMode
    const sensorUUID = options.sensorUUID.toLowerCase()
    const key = WebRTCStreamManagement.serviceKey(options.sensorUUID)
    const management = new WebRTCStreamManagement(options, () => operatingMode.streamGate(key), service)
    this.webRTCStreamManagements.set(sensorUUID, this.ownership.adopt(management, webRTC => void webRTC.destroy()))
    this.webrtc?.engine.preload()

    /* A hub asks for a remote view over WebRTC once a video sensor's Camera Multi-Tier RTP Stream Management and Camera WebRTC Stream Management services
     * link each other, which is why each links the other here. A restore that adopts a standing link leaves it as it is. The WebRTC reconciler runs after the
     * multi-tier one at a construct and at a restore alike: the sensor's multi-tier management stands here, and a reconciler order that reached this
     * factory first throws at the lookup rather than dropping the link.
     */
    const multiTier = this.multiTierStreamManagements.get(sensorUUID)!.getService()
    const webRTC = management.getService()
    multiTier.addLinkedService(webRTC)
    webRTC.addLinkedService(multiTier)

    return management
  }

  /* A video sensor's Camera Motion Zones service links the sensor's Camera Multi-Tier RTP Stream Management service one way, which ties the zones to the
   * sensor whose coordinates they use, and the multi-tier service's own links are left as they are. The zones reconciler runs after the multi-tier one at a
   * construct and at a restore alike: the sensor's multi-tier management stands here, and a reconciler order that reached this factory first throws at
   * the lookup rather than dropping the link.
   */
  private createMotionZonesManagement(options: MotionZonesManagementOptions, service?: CameraMotionZones): MotionZonesManagement {
    const management = new MotionZonesManagement(options, service)
    this.motionZonesManagements.set(options.sensorUUID, this.ownership.adopt(management, zones => zones.destroy()))
    management.getService().addLinkedService(this.multiTierStreamManagements.get(options.sensorUUID)!.getService())

    return management
  }

  // Each video sensor's tier set, as the options boundary built it in the registry's order, and none without the camera capabilities block.
  private sensorStreamTiers(): readonly SensorStreamTiers[] {
    return this.streaming?.tiers ?? []
  }

  /* One set of multi-tier options per video sensor, each management reporting its Streaming Enabled changes and its live views' starts and ends as this
   * controller's events and reading the Speaker's mute as it stands. Each sensor's tier table is built here, the composition root, from the camera's
   * delegate and the very tier set the sensor's WebRTC service is handed. Every tier the table holds carries its encoding, each offered tier's the stream
   * tier object the sensor's services advertise, and with it each video tier's buffer, which the tier holds for the table's life. Each table takes the
   * Microphone's mute as it stands as it is made, and the mute's one setter sets every table from then on. Each table, its buffers and each management
   * report through this configuration's reporter.
   */
  private multiTierStreamManagementOptions(): MultiTierStreamManagementOptions[] {
    const { streaming } = this

    if (!streaming) {
      return []
    }

    const reporter = this.reporter!

    return this.sensorStreamTiers().map((tiers) => {
      const table = new TierTable(streaming.delegate, tiers, tier => new TierBuffer(tier), reporter)

      table.muteMicrophone(this.microphoneMuted)

      return {
        delegate: streaming.delegate,
        table,
        maxSessions: streaming.maxSessions,
        onLiveViewBitrateRequest: this.liveViewBitrateRequested,
        onLiveViewEnded: this.liveViewEnded,
        onLiveViewLoss: this.liveViewLoss,
        onLiveViewStarted: this.liveViewStarted,
        onStreamingEnabledChange: this.streamingEnabledChanged,
        reporter,
        speakerMuted: () => this.speakerMuted,
      }
    })
  }

  // One set of WebRTC options per video sensor, none without the camera capabilities block: the camera's engine, this configuration's reporter, the bound,
  // the sensor's lowercase UUID and the video and audio tiers of its tier set, each management reporting its Streaming Enabled changes and its live views'
  // starts and ends as this controller's events.
  private webRTCStreamManagementOptions(): WebRTCStreamManagementOptions[] {
    const { webrtc } = this

    if (!webrtc) {
      return []
    }

    const reporter = this.reporter!

    return this.sensorStreamTiers().map(({ audioStreamTiers, sensorUUID, videoStreamTiers }) => ({
      engine: webrtc.engine,
      reporter,
      maxSessions: webrtc.options.maxSessions,
      videoStreamTiers,
      audioStreamTiers,
      sensorUUID: sensorUUID.toLowerCase(),
      onLiveViewEnded: this.liveViewEnded,
      onLiveViewStarted: this.liveViewStarted,
      onLiveViewTierChange: this.liveViewTierChanged,
      onStreamingEnabledChange: this.streamingEnabledChanged,
    }))
  }

  // One set of zones options per video sensor whose entry gives a motionZones function, in the registry's order, each with that function, the sensor's
  // dimensions as the registry kept them and this configuration's reporter, and none without the block.
  private motionZonesManagementOptions(): MotionZonesManagementOptions[] {
    const { motionZones, reporter, sensorRegistry } = this

    if (!motionZones || !sensorRegistry) {
      return []
    }

    return sensorRegistry.sensorUUIDs
      .filter(sensorUUID => motionZones.has(sensorUUID))
      .map(sensorUUID => ({
        motionZones: motionZones.get(sensorUUID)!,
        reporter: reporter!,
        sensorUUID,
        sensorDimensions: sensorRegistry.sensorDimensions(sensorUUID)!,
      }))
  }

  /* The hook every stream management reports a change of its Streaming Enabled through, which makes each change this controller's event for a plugin and a
   * debug event for a tool. The debug event is written first: the channel tells each change before anything a listener does in answer to it. The event
   * goes through the guarded dispatch, and a listener's throw never reaches the write that carried the change.
   */
  private readonly streamingEnabledChanged = (change: StreamingEnabledChange): void => {
    const { reason, sensorUUID, value, where } = change

    this.reporter?.debug(CONTROLLER_DEBUG, 'streaming-enabled-change', () => ({
      reason,
      sensorUUID,
      sentence: `Streaming Enabled for views ${(where === 'home')
        ? 'at home'
        : 'from away'} of the video sensor ${sensorUUID} reads ${String(value)}, its reason ${reason}.`,
      value,
      where,
    }))
    dispatchEvent(this, CameraControllerEvents.STREAMING_ENABLED_CHANGED, this.reporter, change)
  }

  // The hooks the stream managements tell of a live view's start and its end, a view at home's losses and bitrate requests and a view from away's moves
  // through, which makes each this controller's event. Each goes through the guarded dispatch, and a listener's throw never reaches the session's Start,
  // its answer, its RTCP or its exit.
  private readonly liveViewStarted = (view: CameraLiveView): void => {
    dispatchEvent(this, CameraControllerEvents.LIVE_VIEW_STARTED, this.reporter, view)
  }

  private readonly liveViewEnded = (view: CameraLiveViewEnd): void => {
    dispatchEvent(this, CameraControllerEvents.LIVE_VIEW_ENDED, this.reporter, view)
  }

  private readonly liveViewLoss = (loss: CameraLiveViewLoss): void => {
    dispatchEvent(this, CameraControllerEvents.LIVE_VIEW_LOSS, this.reporter, loss)
  }

  private readonly liveViewBitrateRequested = (request: CameraLiveViewBitrateRequest): void => {
    dispatchEvent(this, CameraControllerEvents.LIVE_VIEW_BITRATE_REQUEST, this.reporter, request)
  }

  private readonly liveViewTierChanged = (change: CameraLiveViewTierChange): void => {
    dispatchEvent(this, CameraControllerEvents.LIVE_VIEW_TIER_CHANGE, this.reporter, change)
  }

  /* The one construction of the policy, at the controller's creation and at its removal: each policy announces its field changes, recording turned on
   * or off among them, as this controller's event for a plugin, through the guarded dispatch, and as a debug event for a tool, the debug event written
   * first so the channel tells each change before anything a listener does in answer to it. Each policy reads whether the camera's accessory is
   * published, from the context the controller holds, and whether its source is away, from the fact the controller holds, each as it stands at each
   * query, the policy a removal makes among them. It goes on the ownership stack first, which is why a removal disposes it after every part that queries it.
   */
  private createOperatingModePolicy(): OperatingModePolicy {
    return this.ownership.use(new OperatingModePolicy({
      fieldChanged: (change) => {
        const { field, reason, value } = change

        this.reporter?.debug(CONTROLLER_DEBUG, 'operating-mode-change', () => ({
          field,
          reason,
          sentence: `The camera's ${field} reads ${String(value)}, its reason ${reason}.`,
          value,
        }))
        dispatchEvent(this, CameraControllerEvents.OPERATING_MODE_CHANGED, this.reporter, change)
      },
      published: () => this.accessoryContext?.published === true,
      sourceAway: () => this.sourceAway,
    }))
  }

  // The one construction of a configuration's reporter, at the controller's creation and at its removal, as the policy's, reading the camera's accessory
  // from the context the controller holds as it stands at each report.
  private createReporter(): CameraReporter {
    return new CameraReporter(() => this.accessoryContext)
  }

  /**
   * @private
   */
  handleControllerRemoved(): void {
    // Every pending call of the snapshot function is aborted before anything else: its plugin hears that no hub waits on the picture before any part of
    // the camera it might read ends, and each fetch settles as failed.
    for (const call of this.snapshotCalls) {
      call.abort()
    }

    // Every keeper is closed next, which raises no tier whatever the policy reads while the teardown below runs. The accessory's factory reset ran before
    // this call, the controller handed a context reading not published first, which is why that reset raised no tier, and a caller of this method alone
    // runs no reset: the close holds the same for it.
    for (const keeper of this.keepers.every) {
      keeper.close()
    }

    // The state-change delegate is taken off before the teardown, since a removal reports no change: a part that told the delegate as it is released would
    // queue a save of a controller that is leaving. An accessory that removes a controller has untracked it before its reset, and a caller of this method
    // alone meets the same silence. A controller configured again is handed its delegate afresh.
    this.setupStateChangeDelegate(undefined)

    // The stack releases every part in reverse order, the policy last, and a new stack and policy follow. A controller configured again starts over.
    this.ownership.dispose()

    // Every tier's demand then ends in this turn, after the parts told each view's end, which means each stream's cleanup comes before a camera configured
    // over the same services in this turn starts the tier, and before a removal returns.
    for (const table of this.tierTables.values()) {
      table.close()
    }

    this.ownership = new DisposableStack()
    this.operatingMode = this.createOperatingModePolicy()

    // The removed configuration's reporter keeps the context it reads at this point, before the clear below: the teardown its parts run after this call
    // names this accessory, and the next configuration reports through a reporter of its own.
    if (this.reporter) {
      this.reporter.retire()
      this.reporter = this.createReporter()
    }

    this.streamManagements.splice(0, this.streamManagements.length)
    this.multiTierStreamManagements.clear()
    this.tierTables.clear()
    this.webRTCStreamManagements.clear()
    this.motionZonesManagements.clear()
    this.cmafRecordingManagement = undefined
    this.servedRecordings = undefined
    this.bufferRecorders.clear()
    this.keepers = NO_KEEPERS
    this.motionAttribution = undefined
    this.recordedMotion = undefined

    this.microphoneService = undefined
    this.speakerService = undefined
    this.recordingManagement = undefined
    this.motionService = undefined
    this.motionServiceExternallySupplied = false
    this.occupancyService = undefined
    this.occupancyServiceExternallySupplied = false
    this.accessoryContext = undefined
    this.restoreCompleted = false

    this.removeAllListeners()
  }

  /**
   * @private
   */
  handleAccessoryContext(context: ControllerAccessoryContext): void {
    const held = this.accessoryContext

    // The accessory hands its context again at every later publish and its end, unpublish, link, unlink, configure and destroy, which is why one naming the
    // accessory, the username and the published state already held is no change.
    if (held !== undefined && held.accessoryUUID === context.accessoryUUID && held.username === context.username && held.published === context.published) {
      return
    }

    const inService = this.operatingMode.inService()

    // The problems a restore held before this context are reported as it arrives, before anything it sets off reports: they keep the order raised.
    this.accessoryContext = context
    this.reporter?.releaseProblems()
    this.cmafRecordingManagement?.handleAccessoryContext(context)
    this.serviceChanged(inService)

    /* A configure writes no Status Active to a service it adopts or the plugin supplies, and no zones to a zones service it adopts, since the accessory
     * hands its first context after the configure and the restore. The first context of each configuration writes each multi-tier service's Status Active
     * from the policy as it stands, every motion and occupancy sensor's from HomeKit Camera Active and each zones service's zones in force, and the
     * subscriptions and a later restore carry each later move. A switched-off camera configured after its accessory is published then moves nothing to on
     * and back.
     */
    if (held === undefined) {
      for (const management of this.multiTierStreamManagements.values()) {
        management.writeStatusActive()
      }

      for (const management of this.motionZonesManagements.values()) {
        management.project()
      }

      writeSensorStatusActive([this.motionService, this.occupancyService].filter(sensor => sensor !== undefined), this.operatingMode.homeKitCameraActive)
      this.warnOfUnreadResolutions(context)
    }

    // The accessory hands a context carrying a username only once its controller storage has restored this controller, which means the first one is where the
    // restore completed, whether it read a stored record or found none.
    if (context.username !== undefined && !this.restoreCompleted) {
      this.restoreCompleted = true
      this.recordingManagement?.handleRestoreComplete()

      /* A camera that starts publishing no HKSV3 recording services, one without the capabilities block or one whose block's recording option is false,
       * clears its own entry of the recording provisioning record to its marks. The credentials and the Camera Key a run that recorded with the block left
       * go, and a later run that records with the block reads Needs Update, while the marks stay, which keeps any number from being used twice. It names
       * its own accessory, since a bridged camera's username is its bridge's, which every camera of the bridge shares. The clear follows the restore's mark
       * and report and is saved in the background, nothing waiting on it: a write that fails is the store's to warn of.
       */
      if (this.bufferRecording === undefined) {
        void RecordingProvisioning.clearProvisioning(context.username, context.accessoryUUID)
      }
    }
  }

  /* Warns once of each video list of a legacy camera, the streams' and the recording's, that holds sizes no Apple device reads, naming the camera by its
   * Accessory Information. Every stream sends the one list the streaming options give, which is why the first stream's tells of them all, and a camera
   * with the capabilities block sends neither list.
   */
  private warnOfUnreadResolutions(context: ControllerAccessoryContext): void {
    const name = context.accessoryInformation.getCharacteristic(Characteristic.Name).value
    const lists: readonly (readonly [list: string, unread: readonly Resolution[]])[] = [
      ['streaming', this.streamManagements[0]?.unreadVideoResolutions ?? []],
      ['recording', this.recordingManagement?.unreadVideoResolutions ?? []],
    ]

    for (const [list, unread] of lists) {
      if (unread.length > 0) {
        const sizes = RESOLUTION_LIST.format(unread.map(([width, height, frameRate]) => `${width}x${height} at ${frameRate} fps`))

        console.warn(`[${name}] Apple's devices read only the first part of the camera's list of ${list} video resolutions, and no device reads ${sizes}.`)
      }
    }
  }

  /* A cause of whether the camera is in service has changed, the camera in service before it as given. The policy recomputes every derivation, which as
   * the camera leaves service releases the keepers, ends the recording, ends the clips where recording stops being allowed or the accessory is
   * unpublished, and ends every session, in that order, a source stated away leaving each clip to finish, and as it returns raises each tier the library
   * holds, of the recorded tiers each buffered tier alone, a tier on demand raised at a hub's next open. Where the camera left service, every
   * start still pending on any of its tables is then withdrawn with a debug event and no problem, since the plugin did nothing wrong: its signal aborts
   * and what it registered is released at once. The sessions' ends began in the recompute's turn, which is why a view from away whose join waits on such
   * a start reads no answer from it and asks for the tier no more. A user's switch-off ends the sessions through the same derivations and withdraws nothing.
   */
  private serviceChanged(inService: boolean): void {
    this.operatingMode.serviceChanged()

    if (!inService || this.operatingMode.inService()) {
      return
    }

    for (const table of this.tierTables.values()) {
      table.withdraw(OUT_OF_SERVICE)
    }
  }

  /**
   * @private
   */
  handleFactoryReset(): void {
    // Each sensor's recorder, in the sensors' order, ends its open recording, a waiting one among them, as cancelled and releases every recorded keeper's
    // recording reason, buffered and on demand alike, and every keeper's keepRunning reason is released, all first: the sessions' reset below withdraws no
    // demand a keeper still waits on.
    for (const recorder of this.bufferRecorders.values()) {
      recorder.reset()
    }

    for (const keeper of this.keepers.every) {
      keeper.release('keepRunning')
    }

    for (const management of this.streamManagements) {
      management.handleFactoryReset()
    }

    for (const management of this.multiTierStreamManagements.values()) {
      management.handleFactoryReset()
    }

    for (const management of this.webRTCStreamManagements.values()) {
      management.handleFactoryReset()
    }

    for (const management of this.motionZonesManagements.values()) {
      management.handleFactoryReset()
    }

    // The HKSV3 recording management ends every clip by the reset's path, their events emptied with its queue, before the feed ends and drops every served
    // recording, the order the camera's lifecycle keeps.
    this.cmafRecordingManagement?.handleFactoryReset()
    this.servedRecordings?.clear()

    // The recording management resets the operating mode beside the recording state it owns, and a camera without it resets the policy directly.
    if (this.recordingManagement) {
      this.recordingManagement.handleFactoryReset()
    } else {
      this.operatingMode.reset()
    }

    /* The reset tells the policy's listeners only of a value it moved. The keepRunning reason is read again here, and a listed tier is held again while
     * the user's switch allows streaming and the camera is in service, its accessory published and its source not stated away, as at a configure. The
     * recorded tiers stay released, recording's default being off for a buffered tier and a tier on demand raised at a hub's open alone, and a keeper a
     * removal closed raises nothing.
     */
    this.keepRunning()

    // A camera with the block unmutes through each mute's one setter, and its services and its tier tables follow. A legacy camera assigns its fields
    // alone, writing no characteristic.
    if (this.legacy) {
      this.microphoneMuted = false
      this.speakerMuted = false
    } else {
      this.muteMicrophone(false)
      this.muteSpeaker(false)
    }

    this.microphoneVolume = 100
    this.speakerVolume = 100
    this.restoredMultiTierStreamManagements = undefined
    this.restoredWebRTCStreamManagements = undefined
    this.restoredMotionZonesManagements = undefined
  }

  /**
   * @private
   */
  serialize(): CameraControllerState | undefined {
    const state: CameraControllerState = {
      streamManagements: this.streamManagements.map(management => management.serialize()),
      recordingManagement: this.recordingManagement?.serialize(),
      operatingMode: this.operatingMode.serialize(),
    }

    const multiTierStreamManagements = serializeSlices(this.multiTierStreamManagements, this.restoredMultiTierStreamManagements)
    const webRTCStreamManagements = serializeSlices(this.webRTCStreamManagements, this.restoredWebRTCStreamManagements)
    const motionZonesManagements = serializeSlices(this.motionZonesManagements, this.restoredMotionZonesManagements)

    if (multiTierStreamManagements) {
      state.multiTierStreamManagements = multiTierStreamManagements
    }

    if (webRTCStreamManagements) {
      state.webRTCStreamManagements = webRTCStreamManagements
    }

    if (motionZonesManagements) {
      state.motionZonesManagements = motionZonesManagements
    }

    // A camera with the block stores its mutes, the Speaker's where it has one, and a legacy camera's state carries neither.
    if (!this.legacy) {
      state.microphoneMuted = this.microphoneMuted

      if (this.speakerService) {
        state.speakerMuted = this.speakerMuted
      }
    }

    return state
  }

  /**
   * @private
   */
  deserialize(serialized: CameraControllerState): void {
    // A restore before the camera's first context runs inside the accessory's configure, which hands that context later in the same call: each problem
    // the restore raises is held until it arrives and is reported named by it, or bare at the end of the step where it never does.
    if (this.accessoryContext === undefined) {
      this.reporter?.holdProblems()
    }

    for (const streamManagementState of serialized.streamManagements) {
      const streamManagement = this.streamManagements[streamManagementState.id]
      if (streamManagement) {
        streamManagement.deserialize(streamManagementState)
      }
    }

    this.restoredMultiTierStreamManagements = deserializeSlices(this.multiTierStreamManagements, serialized.multiTierStreamManagements)
    this.restoredWebRTCStreamManagements = deserializeSlices(this.webRTCStreamManagements, serialized.webRTCStreamManagements)
    this.restoredMotionZonesManagements = deserializeSlices(this.motionZonesManagements, serialized.motionZonesManagements)

    if (serialized.recordingManagement && this.recordingManagement) {
      this.recordingManagement.deserialize(serialized.recordingManagement, serialized.operatingMode)
    } else {
      /* A camera that recorded saved either its recording state or, when it gave no legacy recording options, only the operating mode slice, whose
       * recording Active every camera with the recording services writes. A camera without those services keeps carrying a slice that holds the
       * capabilities block's fields, and each later restore forces the streams on again, which leaves them as they already are.
       */
      if (!this.recordingManagement && (serialized.recordingManagement || serialized.operatingMode?.recordingActive !== undefined)) {
        // Active characteristic cannot be controlled if removing HSV, ensure they are all active!
        for (const streamManagement of this.streamManagements) {
          guardedUpdate(streamManagement.service.getCharacteristic(Characteristic.Active), true)
        }

        this.stateChangeDelegate?.()
      }

      // The policy writes only a field a characteristic projects: on a camera with neither the recording services nor the global service every gate
      // keeps its default, and the policy carries a slice that holds a field none of the camera's services projects.
      if (serialized.operatingMode) {
        this.operatingMode.restore(serialized.operatingMode)
      }
    }

    // A camera with the block restores each mute it stored through that mute's one setter: the stored value wins over the Mute the accessory cache
    // restored, and a value that is no boolean restores nothing.
    if (!this.legacy) {
      if (typeof serialized.microphoneMuted === 'boolean') {
        this.muteMicrophone(serialized.microphoneMuted)
      }

      if (typeof serialized.speakerMuted === 'boolean') {
        this.muteSpeaker(serialized.speakerMuted)
      }
    }
  }

  /**
   * @private
   */
  setupStateChangeDelegate(delegate?: StateChangeDelegate): void {
    this.stateChangeDelegate = delegate

    for (const streamManagement of this.streamManagements) {
      streamManagement.setupStateChangeDelegate(delegate)
    }

    for (const management of this.multiTierStreamManagements.values()) {
      management.setupStateChangeDelegate(delegate)
    }

    for (const management of this.webRTCStreamManagements.values()) {
      management.setupStateChangeDelegate(delegate)
    }

    for (const management of this.motionZonesManagements.values()) {
      management.setupStateChangeDelegate(delegate)
    }

    this.recordingManagement?.setupStateChangeDelegate(delegate)
    this.operatingMode.setupStateChangeDelegate(delegate)
  }

  /**
   * @private
   */
  handleSnapshotRequest(height: number, width: number, accessoryName?: string, reason?: ResourceRequestReason, signal?: AbortSignal): Promise<Buffer> {
    // A camera with the capabilities block passes its snapshot gate, handed the request's reason, its refusal answered with the status of its cause, and
    // then refuses a size no picture has, before its snapshot function is called, and every other camera meets the legacy gate alone.
    const cause = this.snapshot && this.snapshotGate(accessoryName, reason)

    if (cause !== undefined) {
      return Promise.reject(SNAPSHOT_STATUSES[cause])
    }

    const refusal = this.snapshot
      ? this.pictureSizeGate(height, width, accessoryName, reason)
      : this.legacySnapshotGate(accessoryName, reason)

    if (refusal !== undefined) {
      return Promise.reject(refusal)
    }

    return this.fetchSnapshot({
      accessoryName,
      height,
      reason,
      signal,
      width,
    })
  }

  /* The one gate a snapshot over the data stream passes on a camera with the capabilities block, and the first gate a resource request's snapshot passes
   * there. It answers the cause of its refusal, which each path maps to a status of its own: not allowed while streaming is not allowed and then while the
   * user switched off the kind the request's reason names, the user's switches read first, and then out of service while the camera is out of service.
   * Each refusal is told as the `snapshot-refused` event before the gate answers it. The snapshot function is never called for a camera out of service.
   */
  private snapshotGate(accessoryName?: string, reason?: ResourceRequestReason): SnapshotRefusal | undefined {
    if (!this.operatingMode.streamingAllowed()) {
      this.reporter!.debug(CONTROLLER_DEBUG, 'snapshot-not-allowed', () => ({
        accessoryName,
        sentence: `[${accessoryName}] Rejecting snapshot as streaming is not allowed.`,
      }))
      this.snapshotRefused('not-allowed', reason)
      return 'not allowed'
    }

    const switchedOff = this.snapshotKindOff(reason)

    if (switchedOff !== undefined) {
      this.reporter!.debug(CONTROLLER_DEBUG, 'snapshot-switched-off', () => ({
        accessoryName,
        sentence: `[${accessoryName}] Rejecting snapshot as ${switchedOff} snapshots are switched off.`,
        switchedOff,
      }))
      this.snapshotRefused('switched-off', reason)
      return 'not allowed'
    }

    if (!this.operatingMode.inService()) {
      this.reporter!.debug(CONTROLLER_DEBUG, 'snapshot-out-of-service', () => ({
        accessoryName,
        sentence: `[${accessoryName}] Rejecting snapshot as the camera is out of service.`,
      }))
      this.snapshotRefused('out-of-service', reason)
      return 'out of service'
    }

    return undefined
  }

  // Tells the snapshot-refused event of a snapshot a gate refused before the snapshot function was called, with the request's reason where it names one.
  private snapshotRefused(cause: CameraSnapshotRefusal['cause'], reason: ResourceRequestReason | undefined): void {
    const named = (reason === undefined)
      ? {}
      : { reason }

    dispatchEvent(this, CameraControllerEvents.SNAPSHOT_REFUSED, this.reporter, { cause, ...named })
  }

  /* The kind of snapshot the user switched off that a request's reason asks for, the one reading of the switches the camera's snapshot gate and the legacy
   * gate share: an event snapshot while Event Snapshots Active is off, a periodic one while Periodic Snapshots Active is off, and one naming no reason
   * while either is off. A reason that names neither kind reads as none, as the data stream reads its request's reason. A request answers alike over a
   * resource request and the data stream.
   */
  private snapshotKindOff(reason?: ResourceRequestReason): 'event' | 'periodic' | undefined {
    if (!this.operatingMode.eventSnapshotsActive && (reason !== ResourceRequestReason.PERIODIC)) {
      return 'event'
    }

    if (!this.operatingMode.periodicSnapshotsActive && (reason !== ResourceRequestReason.EVENT)) {
      return 'periodic'
    }

    return undefined
  }

  // The size a resource request's snapshot names on a camera with the capabilities block, checked as the data stream's open checks it, a refusal told as
  // the `snapshot-refused` event with the request's reason. The snapshot function is handed only a size a picture can have.
  private pictureSizeGate(height: number, width: number, accessoryName?: string, reason?: ResourceRequestReason): HAPStatus | undefined {
    if (!isPictureSize(width, height)) {
      this.reporter!.debug(CONTROLLER_DEBUG, 'snapshot-size-refused', () => ({
        accessoryName,
        sentence: `[${accessoryName}] Rejecting snapshot as it names no valid picture size.`,
      }))
      this.snapshotRefused('size-refused', reason)
      return HAPStatus.INVALID_VALUE_IN_REQUEST
    }

    return undefined
  }

  // The legacy gate: at least one legacy stream Active, then on a recording camera HomeKit Camera Active and the snapshot switches by the request's reason.
  private legacySnapshotGate(accessoryName?: string, reason?: ResourceRequestReason): HAPStatus | undefined {
    // first step is to verify that the reason is applicable to our current policy
    // disabled if every stream is switched off. Without any stream (e.g. after the controller was removed) nothing is
    // switched off, and a reduce() without a start value would throw.
    const streamingDisabled = this.streamManagements.length > 0
      && this.streamManagements.every((_management, index) => !this.operatingMode.streamActive(index))
    if (streamingDisabled) {
      debug('[%s] Rejecting snapshot as streaming is disabled.', accessoryName)
      return HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE
    }

    if (this.recordingManagement) {
      if (!this.operatingMode.homeKitCameraActive) {
        debug('[%s] Rejecting snapshot as HomeKit camera is disabled.', accessoryName)
        return HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE
      }

      const switchedOff = this.snapshotKindOff(reason)

      if (switchedOff !== undefined) {
        debug('[%s] Rejecting snapshot as %s snapshots are disabled.', accessoryName, switchedOff)
        return HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE
      }
    }

    return undefined
  }

  // The fetch of one picture, which every gate has let through: from the block's snapshot function on a camera with the camera capabilities block, and
  // from the streaming delegate's handler on any other camera.
  private fetchSnapshot(fetch: SnapshotFetch): Promise<Buffer> {
    return this.snapshot
      ? this.fetchFromFunction(this.snapshot, fetch)
      : this.fetchFromHandler(this.legacy!.delegate, fetch)
  }

  /* Arms the bound of one snapshot's fetch and answers its release, which reports whether the bound still ran: the first of the fetch's answer, its
   * failure and the bound's expiry settles it. One bound, its warnings and its expiry, serves the block's snapshot function and a legacy handler alike,
   * because a hub waits on the picture the same way whichever form the plugin answers it through, and its warnings name the form it waits on. A
   * plugin's author reads the function or the handler it wrote. Each warning goes through the writer its caller hands, a `plugin-failure` problem of the
   * camera's for the function and a console warning opened by the camera's name for a handler, and it names the camera as that form's other lines do.
   */
  private snapshotBound(warn: (sentence: string) => void, form: 'function' | 'handler', expire: () => void): () => boolean {
    let timeout: NodeJS.Timeout | undefined = setTimeout(() => {
      warn(`The image snapshot ${form} for the given accessory is slow to respond! See https://homebridge.io/w/JtMGR for more info.`)

      timeout = setTimeout(() => {
        timeout = undefined

        warn(`The image snapshot ${form} for the given accessory didn't respond at all! See https://homebridge.io/w/JtMGR for more info.`)

        expire()
      }, 17000)
      timeout.unref()
    }, 8000)
    timeout.unref()

    return () => {
      if (timeout === undefined) {
        return false
      }

      clearTimeout(timeout)
      timeout = undefined

      return true
    }
  }

  /* The fetch of one picture from the block's snapshot function, for the video sensor the fetch names or the camera's first where it names none, handed
   * the newest keyframe the library holds of that sensor and a signal of the call's own, which the bound's expiry, the asker's signal, through one
   * registration and before the function is called where it has aborted already, and the controller's removal abort, and nothing else does. The call's
   * settlement, its answer or its error, is awaited through settleWithin over that signal: the fetch settles at the first of the answer, the error and the
   * abort, and an outcome of `undefined` is the abort alone.
   * A rejection is a `plugin-failure` problem of the camera's unless the call's signal was aborted first.
   * Every settle releases the bound, the registration on the asker's signal and the call's place among the pending calls, which means nothing aborts the
   * function's signal once the fetch has settled.
   */
  private async fetchFromFunction(
    snapshot: (request: CameraSnapshotRequest, signal: AbortSignal) => Promise<Buffer>,
    { height, reason, sensorUUID = this.sensorRegistry!.sensorUUIDs[0], signal, width }: SnapshotFetch,
  ): Promise<Buffer> {
    const reporter = this.reporter!
    const request: CameraSnapshotRequest = {
      height,
      keyframe: this.latestKeyframe(sensorUUID),
      reason,
      sensorUUID,
      width,
    }
    const call = new AbortController()
    let expired = false
    const warn = (sentence: string): void => reporter.problem({
      kind: 'plugin-failure',
      level: 'warning',
      sensorUUID,
      sentence,
    })
    const release = this.snapshotBound(warn, 'function', () => {
      expired = true
      call.abort()
    })
    using asker = (signal === undefined)
      ? undefined
      : onAbort(signal, () => call.abort())

    this.snapshotCalls.add(call)

    try {
      const pending = (async () => snapshot(request, call.signal))()

      reporter.rejection('plugin-failure', pending, 'The snapshot function failed', call.signal, { sensorUUID })

      const outcome = await settleWithin(pending.then(answer => ({ answer }), (error: unknown) => ({ error })), call.signal)

      if (outcome === undefined) {
        return await Promise.reject(expired
          ? HAPStatus.OPERATION_TIMED_OUT
          : HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      }

      if ('error' in outcome.value) {
        return await Promise.reject(outcome.value.error instanceof HapStatusError
          ? outcome.value.error.hapStatus
          : HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      }

      const { answer } = outcome.value

      if (!Buffer.isBuffer(answer) || (answer.length === 0)) {
        reporter.problem({
          kind: 'plugin-failure',
          level: 'error',
          sensorUUID,
          sentence: 'The snapshot function answered no picture, and the snapshot failed.',
        })

        return await Promise.reject(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      }

      return answer
    } finally {
      release()
      this.snapshotCalls.delete(call)
    }
  }

  // The fetch of one picture from a legacy camera's streaming delegate under the snapshot's bound, its handler handed the request's size and reason alone.
  private fetchFromHandler(delegate: CameraStreamingDelegate, { accessoryName, height, reason, width }: SnapshotFetch): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const release = this.snapshotBound(sentence => console.warn(`[${accessoryName}] ${sentence}`), 'handler', () => reject(HAPStatus.OPERATION_TIMED_OUT))
      const failure = `[${accessoryName}] Unhandled error thrown inside snapshot request handler`
      // A failure while the request still waits fails the snapshot at once, warned of under the failure sentence with the status a HapStatusError names.
      const fail = (error: unknown): void => {
        console.warn(`${failure}: ${(error as { stack?: string } | undefined)?.stack ?? String(error)}`)
        reject(error instanceof HapStatusError
          ? error.hapStatus
          : HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      }

      /* A throw from the handler and the rejection of the promise an async handler returns are each answered while the request still waits, the snapshot
       * failing at once rather than at its bound. A rejection that comes once the callback has answered, or once the bound has failed the snapshot, is
       * logged under the same sentence, and the answer stands.
       */
      try {
        const answer = delegate.handleSnapshotRequest({
          height,
          width,
          reason,
        }, (error, buffer) => {
          if (!release()) {
            return
          }

          if (error) {
            if (typeof error === 'number') {
              reject(error)
            } else {
              debug('[%s] Error getting snapshot: %s', accessoryName, error.stack)
              reject(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
            }
            return
          }

          if (!buffer || buffer.length === 0) {
            console.warn(`[${accessoryName}] Snapshot request handler provided empty image buffer!`)
            reject(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
          } else {
            resolve(buffer)
          }
        })

        if (isThenable(answer)) {
          answer.then(undefined, (error: unknown) => {
            if (release()) {
              fail(error)
            } else {
              logDelegateFailure(failure, error)
            }
          })
        }
      } catch (error) {
        if (release()) {
          fail(error)
        }
      }
    })
  }
}
