import type { MockInstance } from 'vitest'

import type { ScriptedTierDelegate } from '../../../test-utils/cameraFixtures.js'
import type { MockIngestAnswer, MockIngestRequest, MockIngestServerOptions } from '../../../test-utils/MockIngestServer.js'
import type { SampleFixture, SampleRunFixture, TrackFixture } from '../../../test-utils/mp4Fixtures.js'
import type { SealedStart } from '../../../test-utils/sealedValues.js'
import type { CharacteristicChange, Characteristic as CharacteristicType } from '../../Characteristic.js'
import type { CameraBufferRecordingOptions, CameraRecordingTierIds, ControllerAccessoryContext } from '../../controller/index.js'
import type { AccessoryInformation, CameraOperatingMode, CameraRecordingManagement } from '../../definitions/index.js'
import type { ServiceCharacteristicChange } from '../../Service.js'
import type { HAPConnection } from '../../util/eventedhttp.js'
import type { BufferUploadCommandRequest, CameraBufferEvent, CameraRecordingPublishingPointPayload } from '../capabilities/cameraBuffer.js'
import type { CameraClientCertificateRequest, CameraClientCSRResponse, CameraKeyPayload } from '../capabilities/provisioning.js'
import type { CameraReporter } from '../diagnostics/CameraReporter.js'
import type { RecordingPacket } from '../RecordingManagement.js'
import type { TierStream } from '../StreamingOptions.js'
import type { PlaylistSegment } from './clipPackaging.js'
import type { CMAFRecordingManagementOptions } from './CMAFRecordingManagement.js'
import type { IngestObject } from './IngestSession.js'
import type { ServedRecording, ServedRecordingsOptions } from './ServedRecording.js'

import { Buffer } from 'node:buffer'
import { randomBytes, verify, X509Certificate } from 'node:crypto'
import http2 from 'node:http2'
import process from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'
import v8 from 'node:v8'
import vm from 'node:vm'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  bufferCamera,
  createCameraControllerOptions,
  FIRST_VIDEO_SENSOR,
  frames,
  handPublishedContext,
  keptRunning,
  MockDelegate,
  mockRecordingOptions,
  mockStreamingOptions,
  motionZonesFunction,
  recordedAlone,
  recordingUses,
  savedMapOf,
  SECOND_VIDEO_SENSOR,
  streamsOf,
  twoSensorCameraOptions,
} from '../../../test-utils/cameraFixtures.js'
import { CertificateAuthority, signingRequestKey } from '../../../test-utils/certificateAuthority.js'
import { buildEmitterConnection } from '../../../test-utils/connectionFixtures.js'
import { DataStreamClient } from '../../../test-utils/dataStreamClient.js'
import { captureDebug, captureDebugEvents } from '../../../test-utils/engineDebug.js'
import { INGEST_CERTIFICATES, MockIngestServer } from '../../../test-utils/MockIngestServer.js'
import {
  avc1SampleEntry,
  hvc1SampleEntry,
  initializationSegment,
  mediaFragment,
  opusSampleEntry,
  sampleFragment,
  skeletonPackets,
  TIER_STREAM_PARAMETER_SETS,
  tierStreamInitialization,
} from '../../../test-utils/mp4Fixtures.js'
import { detachedReporter, namedReporter, problemsOf } from '../../../test-utils/reporterFixtures.js'
import { openSealedSegment, openSealedStart } from '../../../test-utils/sealedValues.js'
import { deferred, settle } from '../../../test-utils/settle.js'
import { failedWriteWarning, failWrites, holdWrites, storedText } from '../../../test-utils/storeFixtures.js'
import { Accessory, AccessoryEventTypes, Categories, MDNSAdvertiser } from '../../Accessory.js'
import { Bridge } from '../../Bridge.js'
import { Access, Characteristic, CharacteristicEventTypes } from '../../Characteristic.js'
import { CameraController } from '../../controller/index.js'
import { HDSProtocolSpecificErrorReason, Protocols, Topics } from '../../datastream/index.js'
import { HAPStatus } from '../../HAPServer.js'
import { PermissionTypes } from '../../model/AccessoryInfo.js'
import { HAPStorage } from '../../model/HAPStorage.js'
import { RecordingProvisioning } from '../../model/RecordingProvisioning.js'
import { Service, ServiceEventTypes } from '../../Service.js'
import { EventedHTTPServer } from '../../util/eventedhttp.js'
import { libraryVersion } from '../../util/libraryVersion.js'
import { ntpTime } from '../../util/ntp.js'
import * as uuid from '../../util/uuid.js'
import {
  BufferActivity,
  BufferEventCommandType,
  BufferUploadCommandType,
  BufferUploadStopAction,
  CameraBufferEventType,
  CMAFError,
  decodeBufferEventCommandResponse,
  decodeBufferUploadCommandResponse,
  encodeBufferActivityCommandRequest,
  encodeBufferEventCommandRequest,
  encodeBufferUploadCommandRequest,
  encodeCameraRecordingPublishingPoint,
} from '../capabilities/cameraBuffer.js'
import {
  decodeCameraClientCertificateRequest,
  decodeCameraClientCertificateStatus,
  decodeCameraClientCSRResponse,
  decodeCameraKeyID,
  encodeCameraClientCertificateRequest,
  encodeCameraClientCSRRequest,
  encodeCameraKey,
  encodeCameraKeyID,
} from '../capabilities/provisioning.js'
import { CameraVideoQuality } from '../capabilities/streamTiers.js'
import { MotionAttribution } from '../MotionAttribution.js'
import { readProducerReferenceTime, readTrackSamples, walkBoxes } from '../mp4/mp4Boxes.js'
import { splitInitialization } from '../mp4/mp4TrackSplit.js'
import { box } from '../mp4/mp4Writer.js'
import { OperatingModePolicy } from '../OperatingModePolicy.js'
import { EventTriggerOption, PacketDataType } from '../RecordingManagement.js'
import { BufferRecorder } from './BufferRecorder.js'
import { SKIP_AHEAD } from './CameraEventQueue.js'
import { ClipTrack, closingMediaPlaylist } from './clipPackaging.js'
import { contentKeyOf, keyAttributes } from './clipSealing.js'
import { CMAFRecordingManagement } from './CMAFRecordingManagement.js'
import { IngestError, IngestSession } from './IngestSession.js'
import { ProducerReferenceTimeWriter } from './ProducerReferenceTimeWriter.js'
import { SERVED_RECORDING_GRACE, SERVED_RECORDINGS_CEILING, ServedReader, ServedRecordings } from './ServedRecording.js'

const USERNAME = '0E:AE:FC:45:7B:93'
const OTHER_USERNAME = '0E:AE:FC:45:7B:94'
const CAMERA = 'b1b2c3d4-0000-4000-8000-000000000001'

// The longest segment a management's camera can cut in these rows, in whole seconds, which each clip's media playlist states in its opening and its
// closing form.
const TARGET_DURATION = 15

// The recorded sensor of the management rows' camera, a synthetic one, which each recording of their feed is of.
const QUIET_SENSOR = 'b1b2c3d4-0000-4000-8000-00000000000a'

// The options of a feed whose problems no row here reads, its reporter of no camera and its one recorded sensor the synthetic one.
const QUIET_FEED: ServedRecordingsOptions = {
  reporter: detachedReporter(),
  sensors: [QUIET_SENSOR],
}
const DAY = 24 * 60 * 60 * 1000
// The warning a change listener's throw under one of the library's own updates raises, for a listener that throws `The listener failed.`
const LISTENER_FAILURE = 'Unhandled error thrown inside change listener for characteristic: The listener failed.'
const HOUR = 60 * 60 * 1000
const NONCE = Buffer.alloc(32, 0x4E)
const POINT = {
  serverCACertificates: [
    {
      certificate: Buffer.from('3082a1', 'hex'),
    },
  ],
  url: 'https://ingest.example/v1/token/',
}
const CAMERA_KEY = {
  key: Buffer.alloc(32, 0x5A),
  keyNumber: 7n,
}

// A Camera Key a byte short, which no content key derives from, and the reason a camera holding it warns with.
const SHORT_KEY = {
  key: Buffer.alloc(31, 0x5A),
  keyNumber: 7n,
}
const SHORT_KEY_REASON = 'the camera cannot encrypt its video and audio with the Camera Key it holds: A Camera Key must be thirty-two bytes long.'
const authority = new CertificateAuthority()

// An accessory's context, which reads published where it carries a username and not published where it carries none, this helper's own choice for these
// rows, since the clip path reads no published state.
function context(username?: string, accessoryUUID = CAMERA): ControllerAccessoryContext {
  return {
    accessoryInformation: new Service.AccessoryInformation() as AccessoryInformation,
    accessoryUUID,
    published: username !== undefined,
    username,
  }
}

// The bit rates a recorded tier of each quality states in these rows, in bits per second as a clip states them: the fixture sensor's High, Medium and Low
// tiers' kbps times 1000, each tier's peak its resolution class's maximum, and a Highest tier at the 4K class's maximum.
const STATED: Readonly<Record<CameraVideoQuality, { readonly average: number, readonly peak: number }>> = {
  [CameraVideoQuality.HIGHEST]: { average: 4500000, peak: 5000000 },
  [CameraVideoQuality.HIGH]: { average: 1700000, peak: 1800000 },
  [CameraVideoQuality.MEDIUM]: { average: 768000, peak: 800000 },
  [CameraVideoQuality.LOW]: { average: 180000, peak: 190000 },
}

// The fixture sensor's stated sound, 24 kbps, in bits per second.
const STATED_SOUND = 24000

// The recorded tiers a management takes, of its one recorded sensor, the synthetic one: each tier given by its identifier and quality with the bit rates
// its quality states, the first given served unless another is named, the fixture sensor's sound, and the target duration of these rows. A camera of one
// sensor names none in its clips.
function recordedOf(tiers: readonly (readonly [number, CameraVideoQuality])[], served = tiers[0][0]): CMAFRecordingManagementOptions['recorded'] {
  return new Map([
    [
      QUIET_SENSOR,
      {
        served,
        sound: STATED_SOUND,
        targetDuration: TARGET_DURATION,
        tiers: new Map(tiers.map(([tierId, quality]) => [
          tierId,
          { ...STATED[quality], quality },
        ])),
      },
    ],
  ])
}

// The recorded tiers of a camera that records one High tier, the clip rows' served tier.
const RECORDED_HIGH = recordedOf([
  [1, CameraVideoQuality.HIGH],
])

// The served recordings, the policy, the tiers recorded with their target duration and the reporter a management takes, the policy bound to no service
// and allowing no recording, one High tier recorded, and the reporter one of no camera, which means each problem prints its bare sentence.
function options(): CMAFRecordingManagementOptions {
  return {
    feed: new ServedRecordings(QUIET_FEED),
    policy: new OperatingModePolicy(),
    recorded: RECORDED_HIGH,
    reporter: detachedReporter(),
  }
}

// A management published under a username, as the camera's accessory hands it its context.
function published(username = USERNAME): CMAFRecordingManagement {
  const management = new CMAFRecordingManagement(options())

  management.handleAccessoryContext(context(username))

  return management
}

function characteristic(management: CMAFRecordingManagement, type: typeof Characteristic.CameraKey): CharacteristicType {
  const { buffer, certificate, key } = management.services

  return [buffer, certificate, key].find(service => service.testCharacteristic(type))!.getCharacteristic(type)
}

async function write(management: CMAFRecordingManagement, type: typeof Characteristic.CameraKey, value: string, connection: HAPConnection): Promise<unknown> {
  return await characteristic(management, type).handleSetRequest(value, connection)
}

async function writeCertificate(management: CMAFRecordingManagement, request: CameraClientCertificateRequest, connection: HAPConnection): Promise<unknown> {
  return await write(management, Characteristic.CameraClientCertificate, encodeCameraClientCertificateRequest(request), connection)
}

async function writeKey(management: CMAFRecordingManagement, cameraKey: CameraKeyPayload, connection: HAPConnection): Promise<unknown> {
  return await write(management, Characteristic.CameraKey, encodeCameraKey(cameraKey), connection)
}

async function writePoint(management: CMAFRecordingManagement, point: CameraRecordingPublishingPointPayload, connection: HAPConnection): Promise<unknown> {
  return await write(management, Characteristic.CameraRecordingPublishingPoint, encodeCameraRecordingPublishingPoint(point), connection)
}

async function signingRequest(management: CMAFRecordingManagement, connection: HAPConnection): Promise<CameraClientCSRResponse> {
  return decodeCameraClientCSRResponse(await write(management, Characteristic.CameraClientCSR, encodeCameraClientCSRRequest({ nonce: NONCE }), connection) as string)
}

async function read(management: CMAFRecordingManagement, type: typeof Characteristic.CameraKey, connection: HAPConnection): Promise<string> {
  return await characteristic(management, type).handleGetRequest(connection) as string
}

async function needsUpdate(management: CMAFRecordingManagement, connection: HAPConnection): Promise<boolean> {
  return decodeCameraClientCertificateStatus(await read(management, Characteristic.CameraClientCertificateStatus, connection)).needsUpdate
}

// A signing request through Camera Client CSR, and a certificate the test authority issues for its key, valid for the days given.
async function certify(management: CMAFRecordingManagement, connection: HAPConnection, days = 60): Promise<{ ca: Buffer, clientCertificate: Buffer }> {
  const { csr } = await signingRequest(management, connection)

  return {
    ca: authority.certificate,
    clientCertificate: authority.issue(csr, new Date(Date.now() - DAY), new Date(Date.now() + days * DAY)),
  }
}

// A whole provisioning: the signing request, the certificate, the Camera Key and the publishing point, as a hub writes them.
async function provision(management: CMAFRecordingManagement, connection: HAPConnection, days = 60): Promise<{ ca: Buffer, clientCertificate: Buffer }> {
  const credential = await certify(management, connection, days)

  await writeCertificate(management, credential, connection)
  await writeKey(management, CAMERA_KEY, connection)
  await writePoint(management, POINT, connection)

  return credential
}

// Every event a Query from the first number answers, read back through Buffer Event Command.
async function queried(management: CMAFRecordingManagement, connection: HAPConnection, sequenceNumber = 0n): Promise<CameraBufferEvent[]> {
  const request = encodeBufferEventCommandRequest({ command: BufferEventCommandType.QUERY, sequenceNumber })

  return decodeBufferEventCommandResponse(await write(management, Characteristic.BufferEventCommand, request, connection) as string).events
}

// The clip rows' video track and its fragments: an H.264 track whose every fragment lasts a whole number of seconds, which is why each segment's duration reads exactly.
const VIDEO: TrackFixture = {
  handler: 'vide',
  id: 1,
  sampleEntry: avc1SampleEntry(1920, 1080, 0x4D, 0x00, 0x28),
  timescale: 90000,
}
const SAMPLES = 120
const SAMPLE_DURATION = 3000
const FRAGMENT_TICKS = 360000n
const FRAGMENT = 4n << 32n
const WALL_CLOCK = Date.parse('2026-11-12T00:00:00.000Z')

// The sound of a clip camera with sound: an Opus track beside the video at 48 kHz, its fragments' runs each of 20 ms packets lasting 4.02 seconds.
const SOUND: TrackFixture = {
  handler: 'soun',
  id: 2,
  sampleEntry: opusSampleEntry(),
  timescale: 48000,
}
const SOUNDS = 201
const SOUND_DURATION = 960
const SOUND_TICKS = 192960n
const SOUND_SECONDS = 192960 / 48000

// A few milliseconds as an NTP time span, for a Start or a Stop just off a boundary.
const A_FEW_MILLISECONDS = (3n << 32n) / 1000n

const POINT_PATH = '/point/'
const SESSION = 101n

// The User-Agent a clip's requests carry for the Accessory Information the clip camera names.
const USER_AGENT = `HKSV/3.0 HAP-NodeJS-${libraryVersion()} (Acme Labs Inc.; Cam ra 2; Unknown)`

// A camera whose management is provisioned against a mock publishing point, its policy allowing recording, with a recording begun on its feed.
interface ClipCamera extends AsyncDisposable {
  readonly connection: HAPConnection
  readonly feed: ServedRecordings
  readonly information: AccessoryInformation
  readonly management: CMAFRecordingManagement
  readonly mock: MockIngestServer
  readonly operatingMode: CameraOperatingMode
  readonly policy: OperatingModePolicy
  readonly recordingService: CameraRecordingManagement
  // The recording the camera's stream is serving, its writer and wall clock, and each of its fragments' bytes as served.
  recording: ServedRecording
  served: Buffer[]
  wallClock: number
  writer: ProducerReferenceTimeWriter
}

// What a clip camera is made with beside its mock's options: the UUID of its accessory, which names its record, whether it holds a Camera Key, the tiers
// it records, the reporter its management reports through, whether its recording carries sound, and the sensors it records, its recording the first's.
interface ClipCameraOptions {
  accessoryUUID?: string
  key?: boolean
  recorded?: CMAFRecordingManagementOptions['recorded']
  reporter?: CameraReporter
  sensors?: readonly string[]
  sound?: boolean
}

// The tracks a clip camera's recording states: the video given, the clip rows' H.264 track unless named, and the sound beside it for a recording with
// sound.
function tracksOf(sound: boolean, video = VIDEO): TrackFixture[] {
  return sound
    ? [video, SOUND]
    : [video]
}

// A clip camera, its accessory CAMERA unless it is given its own, recording one High tier unless it is given its tiers, its management reporting through
// the reporter given, by default one of no camera, which means each problem prints its bare sentence, and its recording stating the video alone unless it
// has sound.
async function clipCamera({
  accessoryUUID = CAMERA,
  key = true,
  recorded = RECORDED_HIGH,
  reporter = detachedReporter(),
  sensors = [QUIET_SENSOR],
  sound = false,
  ...mockOptions
}: MockIngestServerOptions & ClipCameraOptions = {}): Promise<ClipCamera> {
  const connection = buildEmitterConnection()
  const feed = new ServedRecordings({ ...QUIET_FEED, sensors })
  const recording = feed.begin(sensors[0])
  const policy = new OperatingModePolicy()
  const recordingService = new Service.CameraRecordingManagement('', '')
  const operatingMode = new Service.CameraOperatingMode('', '')
  const information = new Service.AccessoryInformation() as AccessoryInformation

  // Each User-Agent field is made printable and free of the colons, semicolons and parentheses a field may not hold, and an empty one reads Unknown.
  information.setCharacteristic(Characteristic.Manufacturer, 'Acme:Labs (Inc.);')
  information.setCharacteristic(Characteristic.Model, 'Caméra\t2')
  information.setCharacteristic(Characteristic.FirmwareRevision, '')
  policy.bindRecording(recordingService, operatingMode)
  recordingService.updateCharacteristic(Characteristic.Active, true)
  operatingMode.updateCharacteristic(Characteristic.HomeKitCameraActive, true)

  const mock = await MockIngestServer.start({ clientCAs: authority.pem, ...mockOptions })
  const management = new CMAFRecordingManagement({
    feed,
    policy,
    recorded,
    reporter,
  })

  management.handleAccessoryContext({
    accessoryInformation: information,
    accessoryUUID,
    published: true,
    username: USERNAME,
  })
  await writeCertificate(management, await certify(management, connection), connection)

  if (key) {
    await writeKey(management, CAMERA_KEY, connection)
  }

  await writePoint(management, {
    serverCACertificates: [
      {
        certificate: new X509Certificate(INGEST_CERTIFICATES.serverCA).raw,
      },
    ],
    url: mock.url,
  }, connection)

  const camera: ClipCamera = {
    async [Symbol.asyncDispose]() {
      await management.destroy()
      feed[Symbol.dispose]()
      policy[Symbol.dispose]()
      await mock[Symbol.asyncDispose]()
    },
    connection,
    feed,
    information,
    management,
    mock,
    operatingMode,
    policy,
    recording,
    recordingService,
    served: [],
    wallClock: WALL_CLOCK,
    writer: new ProducerReferenceTimeWriter(recording.offset),
  }

  camera.recording.add(camera.writer.writePacket(initializationSegment(...tracksOf(sound)), camera.wallClock))

  return camera
}

// Begins the camera's next recording, a stream whose first fragment the wall clock given places, stating the video given, the clip rows' H.264 track
// unless named, alone unless it has sound.
function begin(camera: ClipCamera, wallClock: number, sound = false, video = VIDEO): void {
  camera.recording = camera.feed.begin(QUIET_SENSOR)
  camera.served = []
  camera.wallClock = wallClock
  camera.writer = new ProducerReferenceTimeWriter()
  camera.recording.add(camera.writer.writePacket(initializationSegment(...tracksOf(sound, video)), wallClock))
}

// Serves fragments live on the camera's recording, each lasting the ticks given on the video's timescale, four seconds unless named, and each decode
// time counting on from the last.
function serve(camera: ClipCamera, count = 1, ticks = FRAGMENT_TICKS): void {
  for (let fragment = 0; fragment < count; fragment++) {
    const written = camera.writer.writePacket(mediaFragment({
      decodeTime: BigInt(camera.served.length) * ticks,
      defaultDuration: Number(ticks) / SAMPLES,
      samples: SAMPLES,
      trackId: 1,
    }), camera.wallClock)

    camera.recording.add(written)
    camera.served.push(written.fragments[0].bytes)
  }
}

// A served fragment's pictures and sounds, each sample's synthetic octets its own, as the fragment at an index of its recording carries them.
function picturesOf(index: number): SampleFixture[] {
  return Array.from({ length: SAMPLES }, (_, sample) => ({
    data: Buffer.alloc(16, (index * 7) + sample),
    duration: SAMPLE_DURATION,
  }))
}

function soundsOf(index: number): SampleFixture[] {
  return Array.from({ length: SOUNDS }, (_, sample) => ({
    data: Buffer.alloc(8, (index * 11) + sample + 128),
    duration: SOUND_DURATION,
  }))
}

// Serves fragments of picture and sound live on the camera's recording, laid out as the recorder writes them, each track's decode time counting on with
// the fragment's index, and a fragment served without sound carrying its picture alone.
function serveWithSound(camera: ClipCamera, count = 1, { sound = true }: { sound?: boolean } = {}): void {
  for (let fragment = 0; fragment < count; fragment++) {
    const index = camera.served.length
    const runs: SampleRunFixture[] = [
      {
        decodeTime: BigInt(index) * FRAGMENT_TICKS,
        samples: picturesOf(index),
        trackId: VIDEO.id,
      },
    ]

    if (sound) {
      runs.push({
        decodeTime: BigInt(index) * SOUND_TICKS,
        samples: soundsOf(index),
        trackId: SOUND.id,
      })
    }

    const written = camera.writer.writePacket(sampleFragment(...runs), camera.wallClock)

    camera.recording.add(written)
    camera.served.push(written.fragments[0].bytes)
  }
}

// A video level's picture track as every writer names its picture, track 1 at 90 kHz: HEVC at the size given, its hvcC head naming the HEVC level given,
// 3.1 unless named, which its codec string then names.
function levelTrack(width: number, height: number, level = 93): TrackFixture {
  return {
    handler: 'vide',
    id: 1,
    sampleEntry: hvc1SampleEntry(width, height, Buffer.concat([
      Buffer.from('010160000000900000000000', 'hex'),
      Buffer.from([level]),
    ])),
    timescale: 90000,
  }
}

// Opens a video level's run on the camera's recording through the served recording's own level path, as the recorder's packets reach it: its
// initialization segment stamped by the camera's writer.
function openLevel(camera: ClipCamera, tierId: number, track: TrackFixture): void {
  camera.recording.add(camera.writer.writeLevel(tierId, initializationSegment(track)), { tierId })
}

// A level fragment's pictures, each lasting the seconds given on the level's timescale and of synthetic octets of its own, longer than any served
// picture's.
function levelPicturesOf(tierId: number, hangsFrom: number, seconds: readonly number[]): SampleFixture[] {
  return seconds.map((length, sample) => ({
    data: Buffer.alloc(24, (tierId * 37) + (hangsFrom * 3) + sample),
    duration: length * 90000,
  }))
}

// Adds a fragment of a level's run, its first picture at the decode time given on the served timeline, which the recording hangs it by, and its pictures
// lasting the seconds given, four of a second each unless named, their synthetic octets those of the served fragment its row names it for. Answers the
// fragment's bytes as its stamp wrote them, which a release takes from the recording, and its pictures.
function serveLevel(
  camera: ClipCamera,
  tierId: number,
  { decodeTime, hangsFrom, seconds = [1, 1, 1, 1] }: { decodeTime: bigint, hangsFrom: number, seconds?: readonly number[] },
): { bytes: Buffer, pictures: SampleFixture[] } {
  const pictures = levelPicturesOf(tierId, hangsFrom, seconds)
  const written = camera.writer.writeLevel(tierId, sampleFragment({ decodeTime, samples: pictures, trackId: 1 }))

  camera.recording.add(written, { tierId })

  return { bytes: written.fragments[0].bytes, pictures }
}

// Ends a level's latest run with a packet that carries no bytes, as the recorder queues one, naming the end of the newest fragment the recording placed in it.
function endLevel(camera: ClipCamera, tierId: number): void {
  const newest = camera.recording.levels.get(tierId)!.at(-1)!.fragments.at(-1)
  const end = (newest === undefined)
    ? 0n
    : newest.decodeTime + newest.timescaleDuration

  camera.recording.add(camera.writer.writeLevel(tierId, Buffer.alloc(0)), { end, tierId })
}

// The bytes of each fragment of a level's latest run on the camera's recording, as its stamp wrote them.
function levelBytesOf(camera: ClipCamera, tierId: number): (Buffer | undefined)[] {
  return camera.recording.levels.get(tierId)!.at(-1)!.fragments.map(({ bytes }) => bytes)
}

// The debug events of the kind given a row heard of a level's video a clip leaves out, each as its clip, its level's tier, and its cause or its seconds.
function leftOutOf(events: readonly Partial<Record<string, unknown>>[], kind: 'clip-level-ended' | 'clip-level-fragment-passed'): unknown[][] {
  return events.filter(event => event.kind === kind).map(({ cause, clipID, seconds, tierId }) => [clipID, tierId, cause ?? seconds])
}

// Waits for the answer to the last object the camera's clips put and for the turn that takes it, after which a clip that drained to a Pause has paused:
// the mock lists a request as it reads it, before its answer.
async function lastAnswered(put: MockInstance<IngestSession['put']>): Promise<void> {
  await (await put.mock.results.at(-1)!.value).answer
  await settle()
}

// Waits for the camera's clips to put an object at a path, then for the answer to the last such put and for the turn that takes it.
async function answeredAt(put: MockInstance<IngestSession['put']>, path: string): Promise<void> {
  await eventually(() => expect(put.mock.calls.some(([sent]) => sent === path)).toBe(true))
  await (await put.mock.results[put.mock.calls.findLastIndex(([sent]) => sent === path)].value).answer
  await settle()
}

// The octets of each sample of a track an uploaded segment holds, opened, read at its offset from the segment's moof.
function samplesIn(segment: Buffer, trackId: number): Buffer[] {
  const moof = walkBoxes(segment).boxes.find(({ type }) => type === 'moof')!

  return readTrackSamples(segment, moof, { limit: 4096, trackId }).samples.map(({ offset, size }) => segment.subarray(moof.start + offset, moof.start + offset + size))
}

function placeOf(camera: Pick<ClipCamera, 'recording'>, index: number, recording = camera.recording): bigint {
  return recording.fragment(index)!.place
}

function endOf(camera: Pick<ClipCamera, 'recording'>, index: number, recording = camera.recording): bigint {
  return BigInt.asUintN(64, placeOf(camera, index, recording) + FRAGMENT)
}

// Which of a recording's fragments still hold their bytes.
function held(recording: ServedRecording): boolean[] {
  return Array.from({ length: recording.length }, (_, index) => recording.fragment(index)?.bytes !== undefined)
}

// A hub's verdict on a fragment through Buffer Activity Command.
async function judge(camera: Pick<ClipCamera, 'connection' | 'management' | 'recording'>, index: number, record = true, recording = camera.recording): Promise<void> {
  const request = encodeBufferActivityCommandRequest({
    activity: record
      ? BufferActivity.SHOULD_RECORD
      : BufferActivity.SHOULD_NOT_RECORD,
    duration: FRAGMENT,
    start: placeOf(camera, index, recording),
  })

  await characteristic(camera.management, Characteristic.BufferActivityCommand).handleSetRequest(request, camera.connection)
}

// A hub's Buffer Upload Command, answered with its Clip ID.
async function command(camera: Pick<ClipCamera, 'connection' | 'management'>, request: BufferUploadCommandRequest): Promise<bigint> {
  const upload = characteristic(camera.management, Characteristic.BufferUploadCommand)

  return decodeBufferUploadCommandResponse(await upload.handleSetRequest(encodeBufferUploadCommandRequest(request), camera.connection) as string).clipID
}

async function startAt(camera: Pick<ClipCamera, 'connection' | 'management'>, start: bigint, sessionID = SESSION): Promise<bigint> {
  return await command(camera, { command: BufferUploadCommandType.START, sessionID, start })
}

async function stopAt(
  camera: Pick<ClipCamera, 'connection' | 'management'>,
  stop: bigint,
  stopAction: BufferUploadStopAction = BufferUploadStopAction.FINALIZE,
  sessionID = SESSION,
): Promise<bigint> {
  return await command(camera, {
    command: BufferUploadCommandType.STOP,
    sessionID,
    stop,
    stopAction,
  })
}

// Waits for a condition the upload reaches on its own, checking often and for longer than any repeat's wait.
async function eventually<T>(check: () => T | Promise<T>): Promise<T> {
  return await vi.waitFor(check, { interval: 10, timeout: 8000 })
}

// The events a clip queued, in order.
async function clipEvents(camera: Pick<ClipCamera, 'connection' | 'management'>, clipID: bigint): Promise<CameraBufferEvent[]> {
  return (await queried(camera.management, camera.connection)).filter(event => 'cmafSessionID' in event && event.cmafSessionID === clipID)
}

// The event that ended a clip, Session Stop or a CMAF error, once the clip has queued it.
async function ended(camera: Pick<ClipCamera, 'connection' | 'management'>, clipID: bigint): Promise<CameraBufferEvent> {
  return await eventually(async () => {
    const end = (await clipEvents(camera, clipID)).find(({ type }) => type !== CameraBufferEventType.CMAF_SESSION_START)

    expect(end).toBeDefined()

    return end!
  })
}

// Each object's path beneath the publishing point, in the order the mock read them.
function paths(camera: Pick<ClipCamera, 'mock'>): string[] {
  return camera.mock.requests.map(({ path }) => path.slice(POINT_PATH.length))
}

// Each value given, each path unless named, grouped by the folder of the path at its place, the clip's own folder or a track's, each group in the order
// given: a clip's tracks go in parallel, each in its own order and in none across tracks, which is why a row reads a clip's objects by folder.
function foldersOf<T = string>(list: readonly string[], values: readonly T[] = list as readonly T[]): Record<string, T[]> {
  const folders: Record<string, T[]> = {}

  for (const [index, path] of list.entries()) {
    (folders[path.slice(0, path.lastIndexOf('/'))] ??= []).push(values[index])
  }

  return folders
}

// The bytes of the last request the mock read at a path, as the camera sent them.
function sent(camera: Pick<ClipCamera, 'mock'>, path: string): Buffer {
  return camera.mock.requests.findLast(request => request.path === `${POINT_PATH}${path}`)!.body
}

// The body of the last request the mock read at a path, a segment's body, an initialization segment's or a media segment's, opened under the content key
// of the Camera Key given, which throws for a segment that does not open under it, and a playlist's as it was sent. A row reads a segment's bytes through
// this one reader.
function body(camera: Pick<ClipCamera, 'mock'>, path: string, cameraKey: CameraKeyPayload = CAMERA_KEY): Buffer {
  const bytes = sent(camera, path)

  if (path.endsWith('.m3u8')) {
    return bytes
  }

  return openSealedSegment(contentKeyOf(cameraKey).key, bytes)
}

// The start a clip's multivariant playlist states in its date line, opened under the content key of the Camera Key given, as the text it seals.
function startOf(camera: Pick<ClipCamera, 'mock'>, path: string, cameraKey: CameraKeyPayload = CAMERA_KEY): string {
  const value = /^#EXT-X-SESSION-DATA:DATA-ID="com\.apple\.encrypted-datetime\.timestamp",VALUE="([^"]+)"$/m.exec(body(camera, path).toString())![1]

  return openSealedStart(contentKeyOf(cameraKey).key, JSON.parse(Buffer.from(value, 'base64').toString('utf8')) as SealedStart).toString('utf8')
}

// A mock's answers by path: each path's sends answered in turn from its list, and 201 once a list runs out.
function answers(script: Readonly<Record<string, MockIngestAnswer[]>>): (request: MockIngestRequest) => MockIngestAnswer {
  const sends = new Map<string, number>()

  return ({ path }) => {
    const object = path.slice(POINT_PATH.length)
    const send = sends.get(object) ?? 0

    sends.set(object, send + 1)

    return script[object]?.[send] ?? { status: 201 }
  }
}

// The segment paths of a folder, from the first.
function segmentsOf(clip: bigint, count: number): string[] {
  return Array.from({ length: count }, (_, index) => `session_${clip}/high/segment_${1001 + index}.m4s`)
}

// The segment paths of a folder of a clip with sound, each number's video segment before its sound's, from the first.
function trackSegmentsOf(clip: bigint, count: number): string[] {
  return Array.from({ length: count }, (_, index) => [
    `session_${clip}/high/segment_${1001 + index}.m4s`,
    `session_${clip}/audio1/segment_${1001 + index}.m4s`,
  ]).flat()
}

// A track's closing playlist of a clip camera, its segments' durations, the order of the initialization segment each follows and each gap given.
function closingOf(track: ClipTrack, segments: readonly PlaylistSegment[]): string {
  return closingMediaPlaylist({
    keyAttributes: keyAttributes(contentKeyOf(CAMERA_KEY)),
    segments,
    targetDuration: TARGET_DURATION,
    track,
  })
}

// The closing playlist of a clip whose segments each last one fragment and follow its first initialization segment, its key lines naming the clip
// camera's content key and its target the one the clip camera's management is made with.
function closing(count: number): string {
  return closingMediaPlaylist({
    keyAttributes: keyAttributes(contentKeyOf(CAMERA_KEY)),
    segments: Array.from({ length: count }, () => ({ initialization: 1, seconds: 4 })),
    targetDuration: TARGET_DURATION,
    track: ClipTrack.high,
  })
}

// A track's segments as its closing playlist lists them, each of the seconds given under the track's first initialization segment, those at the indexes
// given listed as gaps.
function entriesOf(seconds: readonly number[], gaps: readonly number[]): PlaylistSegment[] {
  return seconds.map((length, index) => (gaps.includes(index)
    ? { gap: true, initialization: 1, seconds: length }
    : { initialization: 1, seconds: length }))
}

// Every rejection no handler took while a call ran, as the process reports one once the turn that made it ends unhandled.
async function unhandledRejections(call: () => Promise<void>): Promise<unknown[]> {
  const rejections: unknown[] = []
  const collect = (reason: unknown): void => {
    rejections.push(reason)
  }

  process.on('unhandledRejection', collect)

  try {
    await call()
    await sleep(100)
  } finally {
    process.off('unhandledRejection', collect)
  }

  return rejections
}

describe('cMAFRecordingManagement', () => {
  // Each row's records are removed on disk before the next row begins, which leaves no write of one row to meet another row's stand-ins.
  afterEach(async () => {
    vi.restoreAllMocks()
    vi.useRealTimers()
    await Promise.all([
      RecordingProvisioning.remove(USERNAME),
      RecordingProvisioning.remove(OTHER_USERNAME),
    ])
  })

  describe('provisioning', () => {
    it('answers Camera Client CSR with a request whose key signs the nonce in the fixed-width form', async () => {
      const management = published()
      const answer = await write(management, Characteristic.CameraClientCSR, encodeCameraClientCSRRequest({ nonce: NONCE }), buildEmitterConnection())
      const { csr, nonceSignature } = decodeCameraClientCSRResponse(answer as string)

      expect(nonceSignature).toHaveLength(64)
      expect(verify('sha256', NONCE, {
        dsaEncoding: 'ieee-p1363',
        key: signingRequestKey(csr),
      }, nonceSignature)).toBe(true)
      await management.destroy()
    })

    it('saves a certificate issued for the pending key, the status reading Needs Update until the Camera Key and the publishing point are saved too', async () => {
      const connection = buildEmitterConnection()
      const management = published()
      const credential = await certify(management, connection)

      await writeCertificate(management, credential, connection)

      expect(RecordingProvisioning.load(USERNAME, CAMERA)?.credential?.certificate).toEqual(credential.clientCertificate)
      expect(await needsUpdate(management, connection)).toBe(true)

      await writeKey(management, CAMERA_KEY, connection)

      expect(await needsUpdate(management, connection)).toBe(true)

      await writePoint(management, POINT, connection)

      expect(await needsUpdate(management, connection)).toBe(false)
      await management.destroy()
    })

    it('refuses a certificate for another key, one not under its CA and one that does not read, saving nothing', async () => {
      const connection = buildEmitterConnection()
      const management = published()
      const { csr: other } = await signingRequest(management, connection)
      const credential = await certify(management, connection)
      const refused = [
        {
          ca: authority.certificate,
          clientCertificate: authority.issue(other, new Date(Date.now() - DAY), new Date(Date.now() + DAY)),
        },
        { ca: new CertificateAuthority('Another Authority').certificate, clientCertificate: credential.clientCertificate },
        {
          ca: authority.certificate,
          clientCertificate: Buffer.from('3082', 'hex'),
        },
      ]

      for (const request of refused) {
        await expect(writeCertificate(management, request, connection)).rejects.toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
      }

      expect(RecordingProvisioning.load(USERNAME, CAMERA)?.credential).toBeUndefined()
      await management.destroy()
    })

    it('saves the Camera Key and serves its number as Camera Key ID', async () => {
      const connection = buildEmitterConnection()
      const management = published()

      expect(await read(management, Characteristic.CameraKeyID, connection)).toBe('')

      await writeKey(management, CAMERA_KEY, connection)

      expect(decodeCameraKeyID(await read(management, Characteristic.CameraKeyID, connection)).keyID).toBe(7n)
      expect(RecordingProvisioning.load(USERNAME, CAMERA)?.cameraKey).toEqual(CAMERA_KEY)
      await management.destroy()
    })

    it('saves a publishing point and serves it to a read, never in its value or the accessory cache, and refuses one it cannot use', async () => {
      const connection = buildEmitterConnection()
      const management = published()
      const point = characteristic(management, Characteristic.CameraRecordingPublishingPoint)

      await writePoint(management, POINT, connection)

      expect(await read(management, Characteristic.CameraRecordingPublishingPoint, connection)).toBe(encodeCameraRecordingPublishingPoint(POINT))
      expect(point.value).not.toContain(encodeCameraRecordingPublishingPoint(POINT))
      expect(JSON.stringify(CharacteristicSerialize(point))).not.toContain(encodeCameraRecordingPublishingPoint(POINT))

      for (const refused of [
        { ...POINT, url: 'http://ingest.example/v1/token/' },
        { ...POINT, serverCACertificates: [] },
      ]) {
        await expect(writePoint(management, refused, connection)).rejects.toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
      }

      expect(RecordingProvisioning.load(USERNAME, CAMERA)?.publishingPoint).toEqual(POINT)
      await management.destroy()
    })

    it('marks the publishing point, the Camera Key and the client certificate admin-only, the point transient and sensitive', async () => {
      const management = published()
      const point = characteristic(management, Characteristic.CameraRecordingPublishingPoint).props
      const cameraKey = characteristic(management, Characteristic.CameraKey).props
      const certificate = characteristic(management, Characteristic.CameraClientCertificate).props

      expect([point.transient, point.sensitive]).toEqual([true, true])
      expect([point.adminOnlyAccess, cameraKey.adminOnlyAccess, certificate.adminOnlyAccess]).toEqual([
        [Access.READ, Access.WRITE],
        [Access.WRITE],
        [Access.READ, Access.WRITE],
      ])
      await management.destroy()
    })

    it('clears the credential and the Camera Key, or the point, at a write of no bytes, keeping the marks, and writes nothing for a no-change clear', async () => {
      const connection = buildEmitterConnection()

      RecordingProvisioning.save(USERNAME, CAMERA, { clipMark: 9n, sequenceMark: 5n })

      // The context saves the restored sequence mark past the skip-ahead and the restored clip mark past its margin, and no provisioning write moves a mark
      // from there.
      const management = published()

      await provision(management, connection)
      await write(management, Characteristic.CameraClientCertificate, '', connection)

      expect(RecordingProvisioning.load(USERNAME, CAMERA)).toStrictEqual({ clipMark: 25n, publishingPoint: POINT, sequenceMark: 5n + SKIP_AHEAD })

      await write(management, Characteristic.CameraRecordingPublishingPoint, '', connection)

      expect(RecordingProvisioning.load(USERNAME, CAMERA)).toStrictEqual({ clipMark: 25n, sequenceMark: 5n + SKIP_AHEAD })

      const setItem = vi.spyOn(HAPStorage.storage(), 'setItem')

      await write(management, Characteristic.CameraRecordingPublishingPoint, '', connection)
      await write(management, Characteristic.CameraClientCertificate, '', connection)

      expect(setItem).not.toHaveBeenCalled()
      expect(await needsUpdate(management, connection)).toBe(true)
      expect(await read(management, Characteristic.CameraKeyID, connection)).toBe('')
      await management.destroy()
    })

    it('reads the record again at a factory reset, serving what was edited behind it and dropping the pending key', async () => {
      const connection = buildEmitterConnection()
      const management = published()
      const credential = await certify(management, connection)

      RecordingProvisioning.save(USERNAME, CAMERA, { cameraKey: CAMERA_KEY })
      management.handleFactoryReset()

      expect(decodeCameraKeyID(await read(management, Characteristic.CameraKeyID, connection)).keyID).toBe(7n)
      await expect(writeCertificate(management, credential, connection)).rejects.toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
      await management.destroy()
    })

    it('refuses a provisioning write before the camera knows its username, and after its destroy began', async () => {
      const connection = buildEmitterConnection()
      const unpublished = new CMAFRecordingManagement(options())
      const destroyed = published()

      await destroyed.destroy()

      for (const management of [unpublished, destroyed]) {
        await expect(writeKey(management, CAMERA_KEY, connection)).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
      }

      expect(RecordingProvisioning.load(USERNAME, CAMERA)?.cameraKey).toBeUndefined()
      await unpublished.destroy()
    })
  })

  describe('reads and contexts', () => {
    it('answers a read of Camera Client Certificate with the held certificate and its CA in the write\'s form, empty with none, never in its value', async () => {
      const connection = buildEmitterConnection()
      const reader = buildEmitterConnection()
      const management = published()
      const certificate = characteristic(management, Characteristic.CameraClientCertificate)

      expect(await read(management, Characteristic.CameraClientCertificate, reader)).toBe('')

      const credential = await provision(management, connection)
      const answer = decodeCameraClientCertificateRequest(await read(management, Characteristic.CameraClientCertificate, reader))

      expect(answer).toEqual(credential)
      expect(new X509Certificate(answer.clientCertificate).checkIssued(new X509Certificate(answer.ca))).toBe(true)
      expect(await read(management, Characteristic.CameraClientCertificate, connection)).toBe(encodeCameraClientCertificateRequest(credential))
      expect(certificate.value).toBe('')
      expect(JSON.stringify(CharacteristicSerialize(certificate))).not.toContain(encodeCameraClientCertificateRequest(credential))
      await management.destroy()
    })

    it('changes nothing at a context naming the identity held, drops the package at one with no username, and loads its own at another', async () => {
      const connection = buildEmitterConnection()

      RecordingProvisioning.save(OTHER_USERNAME, CAMERA, {
        cameraKey: {
          key: Buffer.alloc(32, 1),
          keyNumber: 3n,
        },
      })

      const management = published()

      await provision(management, connection)

      const load = vi.spyOn(RecordingProvisioning, 'load')
      const setItem = vi.spyOn(HAPStorage.storage(), 'setItem')

      management.handleAccessoryContext(context(USERNAME))

      expect(load).not.toHaveBeenCalled()
      expect(setItem).not.toHaveBeenCalled()
      expect(await needsUpdate(management, connection)).toBe(false)

      const credential = await certify(management, connection)

      management.handleAccessoryContext(context())

      expect(await needsUpdate(management, connection)).toBe(true)
      expect(await read(management, Characteristic.CameraRecordingPublishingPoint, connection)).toBe('')

      management.handleAccessoryContext(context(OTHER_USERNAME))

      expect(decodeCameraKeyID(await read(management, Characteristic.CameraKeyID, connection)).keyID).toBe(3n)
      await expect(writeCertificate(management, credential, connection)).rejects.toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
      expect(setItem.mock.calls.map(([key]) => key)).toEqual([
        RecordingProvisioning.persistKey(OTHER_USERNAME),
      ])
      await management.destroy()
    })

    it.each([
      [
        'nothing where its record stands',
        false,
        [],
        { keyID: 7n, needsUpdate: false },
      ],
      [
        'of one move of each where its record was cleared',
        true,
        ['Camera Key ID', 'Camera Client Certificate Status'],
        { keyID: undefined, needsUpdate: true },
      ],
    ] as const)('tells a subscriber to Camera Key ID and the certificate status of a provisioned camera\'s adopted services %s, at the first context and none '
      + 'before it', async (_, cleared, told, reads) => {
      const connection = buildEmitterConnection()
      const first = published()
      const moves: string[] = []

      await provision(first, connection)
      await first.destroy()

      if (cleared) {
        await RecordingProvisioning.clearProvisioning(USERNAME, CAMERA)
      }

      for (const type of [Characteristic.CameraKeyID, Characteristic.CameraClientCertificateStatus]) {
        characteristic(first, type).on(CharacteristicEventTypes.CHANGE, ({ newValue, oldValue }: CharacteristicChange) => {
          if (newValue !== oldValue) {
            moves.push(characteristic(first, type).displayName)
          }
        })
      }

      const adopting = new CMAFRecordingManagement(options(), first.services)
      const adopted = [...moves]

      adopting.handleAccessoryContext(context(USERNAME))

      const keyID = await read(adopting, Characteristic.CameraKeyID, connection)

      expect([adopted, moves]).toEqual([[], told])
      expect({
        keyID: keyID === ''
          ? undefined
          : decodeCameraKeyID(keyID).keyID,
        needsUpdate: await needsUpdate(adopting, connection),
      }).toEqual(reads)
      await adopting.destroy()
    })

    it('publishes each part its stored record leaves out as a part-unreadable debug event naming its camera, the part named alone', async () => {
      const events = captureDebugEvents('HAP-NodeJS:RecordingProvisioning')

      HAPStorage.storage().setItemSync(RecordingProvisioning.persistKey(USERNAME), {
        accessories: {
          [CAMERA]: {
            clipMark: '9',
            sequenceMark: '-5',
          },
        },
      })

      const management = new CMAFRecordingManagement({
        ...options(),
        reporter: namedReporter('Front Door', CAMERA),
      })

      management.handleAccessoryContext(context(USERNAME))

      expect(events).toStrictEqual([
        {
          accessoryUUID: CAMERA,
          kind: 'part-unreadable',
          part: 'sequenceMark',
          sentence: 'A stored recording provisioning entry holds an unreadable sequenceMark, which is left out.',
        },
      ])
      await management.destroy()
    })

    it('answers a Camera Key write the record cannot save with a failure the hub repeats, serving what the record holds', async () => {
      const connection = buildEmitterConnection()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const management = published()
      const key = RecordingProvisioning.persistKey(USERNAME)
      let writes: ReturnType<typeof failWrites> | undefined

      // The context's mark save lands before the record's writes fail.
      await HAPStorage.storage().idle()

      try {
        writes = failWrites(key, 'ENOSPC')
        await expect(writeKey(management, CAMERA_KEY, connection)).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
        expect(await read(management, Characteristic.CameraKeyID, connection)).toBe('')
      } finally {
        writes?.restore()
        await HAPStorage.storage().settled(key)
      }

      // The store's warning of the failed write, then the camera's storage problem, which its channel prints with no subscriber.
      expect(warn.mock.calls).toEqual([
        [
          expect.stringContaining(`${failedWriteWarning(key)}ENOSPC: `),
        ],
        [
          expect.stringMatching(/^The recording provisioning record could not be saved: ENOSPC: /),
        ],
      ])
      await management.destroy()
    })

    it('reports a provisioning write the record cannot save as a storage problem of the camera beside the failure the write answers, printing nothing '
      + 'while the camera\'s channel has a subscriber', async () => {
      const connection = buildEmitterConnection()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { problems, reporter } = problemsOf(CAMERA)
      const management = new CMAFRecordingManagement({
        ...options(),
        reporter,
      })
      const key = RecordingProvisioning.persistKey(USERNAME)
      let writes: ReturnType<typeof failWrites> | undefined

      management.handleAccessoryContext(context(USERNAME))
      // The context's mark save lands before the record's writes fail.
      await HAPStorage.storage().idle()

      try {
        writes = failWrites(key, 'ENOSPC')
        await expect(writeKey(management, CAMERA_KEY, connection)).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      } finally {
        writes?.restore()
        await HAPStorage.storage().settled(key)
      }

      expect(problems).toEqual([
        {
          accessoryUUID: CAMERA,
          error: expect.objectContaining({ code: 'ENOSPC' }),
          kind: 'storage-failed',
          level: 'warning',
          sentence: expect.stringMatching(/^The recording provisioning record could not be saved: ENOSPC: /),
        },
      ])
      // The camera prints nothing of its own, and the store's warning of the failed write stands for the record.
      expect(warn.mock.calls).toEqual([
        [
          expect.stringContaining(`${failedWriteWarning(key)}ENOSPC: `),
        ],
      ])
      await management.destroy()
    })

    it('answers a provisioning write only once its record is on disk, serving the written part from then on', async () => {
      const connection = buildEmitterConnection()
      const management = published()
      const key = RecordingProvisioning.persistKey(USERNAME)
      let writes: ReturnType<typeof holdWrites> | undefined
      let answered = false

      // The context's mark save lands before the record's writes are held.
      await HAPStorage.storage().idle()

      try {
        writes = holdWrites(key)

        const written = writeKey(management, CAMERA_KEY, connection).finally(() => {
          answered = true
        })

        await writes.reached
        await settle()

        expect(answered).toBe(false)
        expect(await read(management, Characteristic.CameraKeyID, connection)).toBe('')
        expect(JSON.parse(storedText(key)!).accessories[CAMERA]).not.toHaveProperty('keyNumber')

        writes.release()
        await written

        expect(JSON.parse(storedText(key)!).accessories[CAMERA].keyNumber).toBe('7')
      } finally {
        writes?.restore()
        await HAPStorage.storage().settled(key)
      }

      expect(decodeCameraKeyID(await read(management, Characteristic.CameraKeyID, connection)).keyID).toBe(7n)
      await management.destroy()
    })

    it('answers a provisioning write that cannot be saved with a failure and a storage problem, its record left holding the entry held before it beside '
      + 'another camera\'s', async () => {
      const connection = buildEmitterConnection()
      const neighbor = 'b1b2c3d4-0000-4000-8000-000000000009'
      const { problems, reporter } = problemsOf(CAMERA)
      const management = new CMAFRecordingManagement({
        ...options(),
        reporter,
      })
      const key = RecordingProvisioning.persistKey(USERNAME)
      let writes: ReturnType<typeof failWrites> | undefined

      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      management.handleAccessoryContext(context(USERNAME))
      await RecordingProvisioning.save(USERNAME, neighbor, { clipMark: 3n, publishingPoint: POINT })
      await HAPStorage.storage().idle()

      const before = HAPStorage.storage().getItem(key)
      const stored = storedText(key)

      // The write's undo is a save of the entry the camera held before it, which makes that entry what the store holds and writes, beside the neighbor's.
      try {
        writes = failWrites(key, 'ENOSPC')
        await expect(writeKey(management, CAMERA_KEY, connection)).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
        await HAPStorage.storage().idle()

        expect(problems.map(({ kind, sentence }) => [kind, sentence])).toEqual([
          [
            'storage-failed',
            expect.stringMatching(/^The recording provisioning record could not be saved: ENOSPC: /),
          ],
        ])
        expect(HAPStorage.storage().getItem(key)).toEqual(before)
        expect(storedText(key)).toBe(stored)
      } finally {
        writes?.restore()
        await HAPStorage.storage().settled(key)
      }

      expect(JSON.parse(storedText(key)!)).toEqual(before)
      expect(Object.keys(before.accessories)).toEqual([CAMERA, neighbor])
      expect(await read(management, Characteristic.CameraKeyID, connection)).toBe('')
      await management.destroy()
    })

    it.each([
      [
        'fails',
        (held: ReturnType<typeof holdWrites>) => held.fail('ENOSPC'),
        undefined,
      ],
      [
        'lands',
        (held: ReturnType<typeof holdWrites>) => held.release(),
        '7',
      ],
    ])('leaves another identity\'s entry and record alone where a Camera Key write\'s save %s once the management serves that identity, the write\'s own '
      + 'record taking nothing of that entry', async (_, settleWrite, storedKeyNumber) => {
      const connection = buildEmitterConnection()
      const key = RecordingProvisioning.persistKey(USERNAME)
      let held: ReturnType<typeof holdWrites> | undefined

      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      await RecordingProvisioning.save(OTHER_USERNAME, CAMERA, {
        cameraKey: {
          key: Buffer.alloc(32, 1),
          keyNumber: 3n,
        },
      })

      const management = published()

      // The context's mark save lands before the record's writes are held.
      await HAPStorage.storage().idle()

      // The write's save is held, the management comes to serve the other identity, and the save then fails or lands, the stand-in taken off before any
      // later write reaches its rename.
      try {
        held = holdWrites(key)

        const written = writeKey(management, CAMERA_KEY, connection)

        await held.reached
        management.handleAccessoryContext(context(OTHER_USERNAME))
        settleWrite(held)
        held.restore()
        await written.catch(() => undefined)
        await HAPStorage.storage().idle()

        expect(JSON.parse(storedText(key)!).accessories[CAMERA].keyNumber).toBe(storedKeyNumber)
      } finally {
        held?.restore()
        await HAPStorage.storage().settled(key)
      }

      expect(decodeCameraKeyID(await read(management, Characteristic.CameraKeyID, connection)).keyID).toBe(3n)
      expect(RecordingProvisioning.load(OTHER_USERNAME, CAMERA)?.cameraKey?.keyNumber).toBe(3n)
      await management.destroy()
    })

    it('changes nothing at a second factory reset in the same removal: no characteristic updated and no record written', async () => {
      const connection = buildEmitterConnection()
      const management = published()

      await provision(management, connection)
      management.handleFactoryReset()

      const changes: ServiceCharacteristicChange[] = []
      const setItem = vi.spyOn(HAPStorage.storage(), 'setItem')

      for (const service of Object.values(management.services)) {
        service.on(ServiceEventTypes.CHARACTERISTIC_CHANGE, (change: ServiceCharacteristicChange) => changes.push(change))
      }

      management.handleFactoryReset()

      expect(changes).toEqual([])
      expect(setItem).not.toHaveBeenCalled()
      await management.destroy()
    })
  })

  describe('the certificate\'s renewal', () => {
    it('turns the status to Needs Update seven days before the certificate\'s end at the daily check, notifying once, on an unreferenced timer', async () => {
      const timers = process.getActiveResourcesInfo().filter(resource => resource === 'Timeout').length
      const connection = buildEmitterConnection()
      const management = published()

      expect(process.getActiveResourcesInfo().filter(resource => resource === 'Timeout').length).toBe(timers)
      await management.destroy()

      vi.useFakeTimers()

      const renewing = published()

      // The certificate ends seven and a half days out, and the first daily check finds it inside the seventh day.
      await provision(renewing, connection, 7.5)

      const changes: ServiceCharacteristicChange[] = []

      renewing.services.certificate.on(ServiceEventTypes.CHARACTERISTIC_CHANGE, change => changes.push(change))

      expect(await needsUpdate(renewing, connection)).toBe(false)

      vi.advanceTimersByTime(DAY - 1)

      expect(changes).toEqual([])

      vi.advanceTimersByTime(1)

      expect(changes.map(({ characteristic, newValue }) => [characteristic.UUID, newValue])).toEqual([
        [
          Characteristic.CameraClientCertificateStatus.UUID,
          expect.any(String),
        ],
      ])
      expect(await needsUpdate(renewing, connection)).toBe(true)

      vi.advanceTimersByTime(3 * DAY)

      expect(changes).toHaveLength(1)

      await renewing.destroy()

      expect(vi.getTimerCount()).toBe(0)
    })

    it('reports a Client Certificate Status listener\'s throw at the daily check as its warning, the status reading Needs Update', async () => {
      const connection = buildEmitterConnection()

      vi.useFakeTimers()

      const renewing = published()
      const warnings: string[] = []

      await provision(renewing, connection, 7.5)

      const status = renewing.services.certificate.getCharacteristic(Characteristic.CameraClientCertificateStatus)

      status.on(CharacteristicEventTypes.CHANGE, () => {
        throw new Error('The listener failed.')
      })
      status.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, (_type, message) => warnings.push(message))

      expect(() => vi.advanceTimersByTime(DAY)).not.toThrow()
      expect(warnings).toEqual([LISTENER_FAILURE])
      expect(await needsUpdate(renewing, connection)).toBe(true)
      await renewing.destroy()
    })

    it('takes a renewal\'s four writes as a whole provisioning, each replacing its value and no mark moving, and reads the status from every part', async () => {
      const connection = buildEmitterConnection()

      RecordingProvisioning.save(USERNAME, CAMERA, { clipMark: 9n, sequenceMark: 5n })

      // The marks the context saved, the sequence mark past the skip-ahead and the clip mark past its margin, are the ones no write moves.
      const management = published()

      await provision(management, connection)

      const renewed = await provision(management, connection)
      const renewedKey = {
        key: Buffer.alloc(32, 0x6B),
        keyNumber: 8n,
      }

      await writeKey(management, renewedKey, connection)

      const stored = RecordingProvisioning.load(USERNAME, CAMERA)

      expect(stored?.credential?.certificate).toEqual(renewed.clientCertificate)
      expect(stored?.cameraKey).toEqual(renewedKey)
      expect([stored?.clipMark, stored?.sequenceMark]).toEqual([25n, 5n + SKIP_AHEAD])
      expect(await needsUpdate(management, connection)).toBe(false)

      RecordingProvisioning.save(USERNAME, CAMERA, { ...stored!, cameraKey: undefined })
      management.handleFactoryReset()

      expect(await needsUpdate(management, connection)).toBe(true)

      await writeKey(management, CAMERA_KEY, connection)
      await write(management, Characteristic.CameraRecordingPublishingPoint, '', connection)

      expect(await needsUpdate(management, connection)).toBe(true)

      await writePoint(management, POINT, connection)

      expect(await needsUpdate(management, connection)).toBe(false)
      await management.destroy()
    })
  })

  describe('the event queue', () => {
    function sequenceNumberOf(management: CMAFRecordingManagement): unknown {
      return management.services.buffer.getCharacteristic(Characteristic.BufferEventSequenceNumber).value
    }

    // The sequence mark the management holds.
    function heldMarkOf(management: CMAFRecordingManagement): bigint | undefined {
      // @ts-expect-error: private access
      return management.entry.sequenceMark
    }

    // The sequence mark the record's file holds on disk for the camera published under the username given.
    function storedMark(username = USERNAME): bigint {
      return BigInt(JSON.parse(storedText(RecordingProvisioning.persistKey(username))!).accessories[CAMERA].sequenceMark)
    }

    // Drives Motion edges until the counter reaches the number given, the event that reaches it saving the mark where it passes the held one by half a
    // skip-ahead.
    function driveTo(management: CMAFRecordingManagement, target: bigint): void {
      while (BigInt(sequenceNumberOf(management) as number) < target) {
        management.motionChanged((sequenceNumberOf(management) as number) % 2 === 0)
      }
    }

    /* The highest number the camera has used when it crashes before its next mark save lands: the counter is driven half a skip-ahead past the held mark,
     * which saves it again, and one more event is queued while that save is held, as a camera queues events while a save waits.
     */
    async function usedBeforeNextSave(management: CMAFRecordingManagement): Promise<number> {
      const key = RecordingProvisioning.persistKey(USERNAME)
      let next: ReturnType<typeof holdWrites> | undefined

      try {
        next = holdWrites(key)
        driveTo(management, heldMarkOf(management)! + SKIP_AHEAD / 2n)
        await next.reached
        management.motionChanged((sequenceNumberOf(management) as number) % 2 === 0)

        return sequenceNumberOf(management) as number
      } finally {
        next?.restore()
        await HAPStorage.storage().settled(key)
      }
    }

    it('saves the counter as the sequence mark at the context, and again once it passes the saved mark by half a skip-ahead', async () => {
      const management = published()

      expect(RecordingProvisioning.load(USERNAME, CAMERA)?.sequenceMark).toBe(0n)

      const setItem = vi.spyOn(HAPStorage.storage(), 'setItem')

      // The counter also numbers the error event an overflow queues, which is why the loop drives edges until the counter, not a count of edges, reaches its target.
      while ((sequenceNumberOf(management) as number) < Number(SKIP_AHEAD / 2n) - 1) {
        management.motionChanged((sequenceNumberOf(management) as number) % 2 === 0)
      }

      expect(setItem).not.toHaveBeenCalled()

      management.motionChanged(true)

      expect(RecordingProvisioning.load(USERNAME, CAMERA)?.sequenceMark).toBe(SKIP_AHEAD / 2n)
      await management.destroy()
    })

    it('holds a new sequence mark from its save\'s call, while its write is held, and puts the old one back with a storage problem where its save fails', async () => {
      const { problems, reporter } = problemsOf(CAMERA)
      const management = new CMAFRecordingManagement({
        ...options(),
        reporter,
      })
      const key = RecordingProvisioning.persistKey(USERNAME)
      let held: ReturnType<typeof holdWrites> | undefined
      let failing: ReturnType<typeof failWrites> | undefined

      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      management.handleAccessoryContext(context(USERNAME))
      await HAPStorage.storage().idle()

      try {
        held = holdWrites(key)
        driveTo(management, SKIP_AHEAD / 2n)
        await held.reached

        expect(heldMarkOf(management)).toBe(SKIP_AHEAD / 2n)

        held.release()
        await HAPStorage.storage().idle()

        expect(heldMarkOf(management)).toBe(SKIP_AHEAD / 2n)
      } finally {
        held?.restore()
        await HAPStorage.storage().settled(key)
      }

      try {
        failing = failWrites(key, 'ENOSPC')
        driveTo(management, SKIP_AHEAD)
        await HAPStorage.storage().idle()

        expect(heldMarkOf(management)).toBe(SKIP_AHEAD / 2n)
        expect(problems.map(({ kind, sentence }) => [kind, sentence])).toEqual([
          [
            'storage-failed',
            expect.stringMatching(/^The camera's recording provisioning record could not be written: ENOSPC: /),
          ],
        ])
      } finally {
        failing?.restore()
        await HAPStorage.storage().settled(key)
      }

      await management.destroy()
    })

    it('keeps on disk the sequence mark the camera holds where a Start takes a number while that mark\'s save waits, a restart numbering its first event '
      + 'above every number used', async () => {
      await using camera = await clipCamera()
      const { management } = camera
      const key = RecordingProvisioning.persistKey(USERNAME)
      let writes: ReturnType<typeof holdWrites> | undefined

      serve(camera)
      await judge(camera, 0)
      await HAPStorage.storage().idle()

      // The event that reaches half a skip-ahead saves the mark, and that write is held at its rename while a Start takes the next number.
      try {
        writes = holdWrites(key)
        driveTo(management, SKIP_AHEAD / 2n)
        await writes.reached

        const start = startAt(camera, placeOf(camera, 0))

        await settle()
        writes.release()

        expect(await start).toBe(1n)
      } finally {
        writes?.restore()
        await HAPStorage.storage().settled(key)
      }

      await HAPStorage.storage().idle()

      const stored = storedMark()

      expect({
        held: heldMarkOf(management),
        stored,
      }).toEqual({ held: SKIP_AHEAD / 2n, stored: SKIP_AHEAD / 2n })
      // A restart from the mark on disk numbers its first event a skip-ahead and one past it.
      expect(Number(stored + SKIP_AHEAD + 1n)).toBeGreaterThan(await usedBeforeNextSave(management))
    })

    it('keeps on disk the sequence mark the camera holds where a hub\'s Camera Key write lands while that mark\'s save waits, a restart numbering its '
      + 'first event above every number used', async () => {
      const connection = buildEmitterConnection()
      const management = published()
      const key = RecordingProvisioning.persistKey(USERNAME)
      let writes: ReturnType<typeof holdWrites> | undefined

      await HAPStorage.storage().idle()

      try {
        writes = holdWrites(key)
        driveTo(management, SKIP_AHEAD / 2n)
        await writes.reached

        const written = writeKey(management, CAMERA_KEY, connection)

        await settle()
        writes.release()
        await written
      } finally {
        writes?.restore()
        await HAPStorage.storage().settled(key)
      }

      await HAPStorage.storage().idle()

      const stored = storedMark()

      expect({
        held: heldMarkOf(management),
        stored,
      }).toEqual({ held: SKIP_AHEAD / 2n, stored: SKIP_AHEAD / 2n })
      expect(Number(stored + SKIP_AHEAD + 1n)).toBeGreaterThan(await usedBeforeNextSave(management))
      await management.destroy()
    })

    it('holds and keeps on disk the later of two sequence marks whose saves are in flight at once where a hub\'s Camera Key write lands between their '
      + 'settlements', async () => {
      const connection = buildEmitterConnection()
      const management = published()
      const key = RecordingProvisioning.persistKey(USERNAME)
      let writes: ReturnType<typeof holdWrites> | undefined
      let written: Promise<unknown> | undefined

      await HAPStorage.storage().idle()

      // The save at half a skip-ahead is held at its rename, the counter then reaches a skip-ahead, which saves a later mark behind it, and the hub
      // writes the Camera Key once the earlier save has settled and before the later one has.
      try {
        writes = holdWrites(key)
        driveTo(management, SKIP_AHEAD / 2n)
        await writes.reached

        const earlier = HAPStorage.storage().settled(key)

        driveTo(management, SKIP_AHEAD)
        writes.release()
        await earlier
        written = writeKey(management, CAMERA_KEY, connection)
      } finally {
        writes?.restore()
        await written
        await HAPStorage.storage().idle()
      }

      expect({
        held: heldMarkOf(management),
        stored: storedMark(),
      }).toEqual({ held: SKIP_AHEAD, stored: SKIP_AHEAD })
      await management.destroy()
    })

    it('numbers a restarted camera\'s first event above every number used before it where a hub\'s write lands while the context\'s mark save waits', async () => {
      const connection = buildEmitterConnection()
      const key = RecordingProvisioning.persistKey(USERNAME)
      const first = published()
      let writes: ReturnType<typeof holdWrites> | undefined

      await HAPStorage.storage().idle()
      await first.destroy()

      // The next run's context saves its mark, a skip-ahead past the stored one, and that write is held while a hub writes the Camera Key.
      const second = new CMAFRecordingManagement(options())

      try {
        writes = holdWrites(key)
        second.handleAccessoryContext(context(USERNAME))
        await writes.reached

        const written = writeKey(second, CAMERA_KEY, connection)

        await settle()
        writes.release()
        await written
      } finally {
        writes?.restore()
        await HAPStorage.storage().settled(key)
      }

      for (let edge = 0; edge < 5; edge++) {
        second.motionChanged(edge % 2 === 0)
      }

      const used = sequenceNumberOf(second) as number

      await second.destroy()

      // A clean restart reads the record and numbers its first event.
      const restarted = published()

      restarted.motionChanged(true)

      expect(sequenceNumberOf(restarted) as number).toBeGreaterThan(used)
      await restarted.destroy()
    })

    it('puts back no mark at a failed sequence mark save where a later mark has replaced its own, and reports the failure as a storage problem', async () => {
      const { problems, reporter } = problemsOf(CAMERA)
      const management = new CMAFRecordingManagement({
        ...options(),
        reporter,
      })
      const key = RecordingProvisioning.persistKey(USERNAME)
      let held: ReturnType<typeof holdWrites> | undefined

      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      management.handleAccessoryContext(context(USERNAME))
      await HAPStorage.storage().idle()

      // The save at half a skip-ahead is held, the counter then passes that mark by half a skip-ahead again, which saves a later one, and the held write
      // fails while the later one lands, the stand-in taken off before that write reaches its rename.
      try {
        held = holdWrites(key)
        driveTo(management, SKIP_AHEAD / 2n)
        await held.reached
        driveTo(management, SKIP_AHEAD)
        held.fail('ENOSPC')
        held.restore()
        await HAPStorage.storage().idle()
      } finally {
        held?.restore()
        await HAPStorage.storage().settled(key)
      }

      expect({
        held: heldMarkOf(management),
        stored: storedMark(),
      }).toEqual({ held: SKIP_AHEAD, stored: SKIP_AHEAD })
      expect(problems.map(({ kind, sentence }) => [kind, sentence])).toEqual([
        [
          'storage-failed',
          expect.stringMatching(/^The camera's recording provisioning record could not be written: ENOSPC: /),
        ],
      ])
      await management.destroy()
    })

    it('puts back no mark at a failed sequence mark save once the management serves another identity whose held mark reads the same number', async () => {
      const management = new CMAFRecordingManagement(options())
      const key = RecordingProvisioning.persistKey(USERNAME)
      let held: ReturnType<typeof holdWrites> | undefined

      vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      // The first identity's context saves its mark, the first number, and that write is held, and the other identity's context then holds a mark of its
      // own with the same number.
      try {
        held = holdWrites(key)
        management.handleAccessoryContext(context(USERNAME))
        await held.reached
        management.handleAccessoryContext(context(OTHER_USERNAME))

        expect(heldMarkOf(management)).toBe(0n)

        held.fail('ENOSPC')
        held.restore()
        await HAPStorage.storage().idle()
      } finally {
        held?.restore()
        await HAPStorage.storage().settled(key)
      }

      expect({
        held: heldMarkOf(management),
        stored: storedMark(OTHER_USERNAME),
      }).toEqual({ held: 0n, stored: 0n })
      await management.destroy()
    })

    it('starts a restarted camera\'s counter above every number used before the restart', async () => {
      const first = published()

      for (let edge = 0; edge < 5; edge++) {
        first.motionChanged(edge % 2 === 0)
      }

      const used = sequenceNumberOf(first) as number

      await first.destroy()

      const restarted = published()

      expect(sequenceNumberOf(restarted)).toBe(Number(SKIP_AHEAD))
      expect(sequenceNumberOf(restarted) as number).toBeGreaterThan(used)
      await restarted.destroy()
    })

    it('answers Query with the queued events and Acknowledge by removing every event through the number it names', async () => {
      const connection = buildEmitterConnection()
      const management = published()

      management.motionChanged(true)
      management.motionChanged(false)

      expect(await queried(management, connection)).toEqual([
        { active: true, sequenceNumber: 1n, type: CameraBufferEventType.MOTION },
        { active: false, sequenceNumber: 2n, type: CameraBufferEventType.MOTION },
      ])

      const acknowledgement = encodeBufferEventCommandRequest({ command: BufferEventCommandType.ACKNOWLEDGE, sequenceNumber: 1n })

      expect(decodeBufferEventCommandResponse(await write(management, Characteristic.BufferEventCommand, acknowledgement, connection) as string).events).toEqual([])
      expect((await queried(management, connection)).map(({ sequenceNumber }) => sequenceNumber)).toEqual([2n])
      await management.destroy()
    })

    it('queues a Motion event at every edge, each setting Buffer Event Sequence Number', async () => {
      const connection = buildEmitterConnection()
      const management = published()
      const changes: ServiceCharacteristicChange[] = []

      management.services.buffer.on(ServiceEventTypes.CHARACTERISTIC_CHANGE, change => changes.push(change))
      management.motionChanged(true)
      management.motionChanged(false)
      management.motionChanged(true)

      expect(changes.map(({ characteristic, newValue }) => [characteristic.UUID, newValue]))
        .toEqual([1, 2, 3].map(value => [Characteristic.BufferEventSequenceNumber.UUID, value]))
      expect((await queried(management, connection)).map(event => event.type === CameraBufferEventType.MOTION && event.active)).toEqual([true, false, true])
      await management.destroy()
    })

    it('empties the queue at a factory reset, keeping its counter', async () => {
      const connection = buildEmitterConnection()
      const management = published()

      management.motionChanged(true)
      management.motionChanged(false)
      management.handleFactoryReset()

      expect(await queried(management, connection)).toEqual([])

      management.motionChanged(true)

      expect((await queried(management, connection)).map(({ sequenceNumber }) => sequenceNumber)).toEqual([3n])
      await management.destroy()
    })

    it('reads a restored mark within two skip-aheads of 2^64 as absent', async () => {
      RecordingProvisioning.save(USERNAME, CAMERA, { sequenceMark: 2n ** 64n - 2n * SKIP_AHEAD })

      const management = published()

      expect(sequenceNumberOf(management)).toBe(0)
      expect(RecordingProvisioning.load(USERNAME, CAMERA)?.sequenceMark).toBe(0n)
      await management.destroy()
    })

    it('sets Buffer Event Sequence Number from a restored mark before any event is queued', async () => {
      RecordingProvisioning.save(USERNAME, CAMERA, { sequenceMark: 5n })

      const management = published()

      expect(sequenceNumberOf(management)).toBe(Number(5n + SKIP_AHEAD))
      await management.destroy()
    })

    it('keeps the queue, its events and its counter when the camera is published again under the same username', async () => {
      const connection = buildEmitterConnection()
      const management = published()

      management.motionChanged(true)
      management.handleAccessoryContext(context(USERNAME))
      management.motionChanged(false)

      expect((await queried(management, connection)).map(({ sequenceNumber }) => sequenceNumber)).toEqual([1n, 2n])
      await management.destroy()
    })

    it('logs a record write that fails at a context as one warning naming no stored value, and serves from memory, throwing into no caller', async () => {
      const connection = buildEmitterConnection()
      const key = RecordingProvisioning.persistKey(USERNAME)

      await RecordingProvisioning.save(USERNAME, CAMERA, { cameraKey: CAMERA_KEY })

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const management = new CMAFRecordingManagement(options())
      let writes: ReturnType<typeof failWrites> | undefined

      try {
        writes = failWrites(key, 'ENOSPC')
        expect(() => management.handleAccessoryContext(context(USERNAME))).not.toThrow()
        await HAPStorage.storage().idle()
      } finally {
        writes?.restore()
        await HAPStorage.storage().settled(key)
      }

      // The camera's one warning of its mark save follows the store's own warning of the failed write, and neither names a stored value.
      expect(warn.mock.calls).toEqual([
        [
          expect.stringContaining(`${failedWriteWarning(key)}ENOSPC: `),
        ],
        [
          expect.stringContaining('The camera\'s recording provisioning record could not be written: ENOSPC: '),
        ],
      ])
      expect(warn.mock.calls.flat().filter(line => String(line).includes(CAMERA_KEY.key.toString('hex')))).toEqual([])
      expect(decodeCameraKeyID(await read(management, Characteristic.CameraKeyID, connection)).keyID).toBe(7n)
      await management.destroy()
    })

    it('opens a record write\'s warning with the camera\'s Name', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const information = new Service.AccessoryInformation() as AccessoryInformation

      information.setCharacteristic(Characteristic.Name, 'Front Door')

      const management = new CMAFRecordingManagement({
        ...options(),
        reporter: namedReporter('Front Door'),
      })
      const key = RecordingProvisioning.persistKey(USERNAME)
      let writes: ReturnType<typeof failWrites> | undefined

      try {
        writes = failWrites(key, 'ENOSPC')
        management.handleAccessoryContext({
          accessoryInformation: information,
          accessoryUUID: CAMERA,
          published: true,
          username: USERNAME,
        })
        await HAPStorage.storage().idle()
      } finally {
        writes?.restore()
        await HAPStorage.storage().settled(key)
      }

      expect(warn.mock.calls).toEqual([
        [
          expect.stringContaining(`${failedWriteWarning(key)}ENOSPC: `),
        ],
        [
          expect.stringMatching(/^\[Front Door\] The camera's recording provisioning record could not be written: ENOSPC: /),
        ],
      ])
      await management.destroy()
    })
  })

  describe('clip sessions and uploads', () => {
    it('uploads the span a hub commands as its folder, each object in order with its type, the User-Agent and each segment\'s duration', async () => {
      await using camera = await clipCamera()

      serve(camera)
      await judge(camera, 0)

      const clipID = await startAt(camera, placeOf(camera, 0) + A_FEW_MILLISECONDS)

      expect(clipID).toBe(1n)
      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1001.m4s'))
      serve(camera, 2)
      await judge(camera, 1)
      await judge(camera, 2)

      expect(await stopAt(camera, endOf(camera, 2) - A_FEW_MILLISECONDS)).toBe(1n)
      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(paths(camera)).toEqual([
        'session_1/index.m3u8',
        'session_1/high/index.m3u8',
        'session_1/high/high.init',
        ...segmentsOf(1n, 3),
        'session_1/high/index.m3u8',
      ])
      expect(camera.mock.requests.map(({ headers }) => headers['content-type'])).toEqual([
        'application/vnd.apple.mpegurl',
        'application/vnd.apple.mpegurl',
        'video/mp4',
        'video/iso.segment',
        'video/iso.segment',
        'video/iso.segment',
        'application/vnd.apple.mpegurl',
      ])
      expect(new Set(camera.mock.requests.map(({ headers }) => headers['user-agent']))).toEqual(new Set([USER_AGENT]))
      expect(camera.mock.requests.map(({ headers }) => headers['x-extinf-duration'])).toEqual([
        undefined,
        undefined,
        undefined,
        '4.00000',
        '4.00000',
        '4.00000',
        undefined,
      ])
      expect(segmentsOf(1n, 3).map(path => body(camera, path))).toEqual(camera.served)
      expect(body(camera, 'session_1/high/high.init')).toEqual(camera.recording.run?.initialization)
      expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(3))

      // The stream line states the bit rates the served High tier states, its peak and its average, whatever the fragments read held.
      const multivariant = body(camera, 'session_1/index.m3u8').toString()

      expect(multivariant).toContain('#EXT-X-STREAM-INF:BANDWIDTH=1800000,AVERAGE-BANDWIDTH=1700000,RESOLUTION=1920x1080,CODECS="avc1.4d0028"\n')
      expect(await clipEvents(camera, clipID)).toEqual([
        { cmafSessionID: 1n, sequenceNumber: 1n, type: CameraBufferEventType.CMAF_SESSION_START },
        { cmafSessionID: 1n, sequenceNumber: 2n, type: CameraBufferEventType.CMAF_SESSION_STOP },
      ])
    })

    it('states the target duration its management is made with in the opening and the closing form of a clip\'s media playlist, its later segment lasting '
      + 'longer than that target', async () => {
      await using camera = await clipCamera()

      serve(camera)
      await judge(camera, 0)

      const clipID = await startAt(camera, placeOf(camera, 0))

      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1001.m4s'))

      // A later fragment that outlasts the target, its decode time counting on from the first's.
      const written = camera.writer.writePacket(mediaFragment({
        decodeTime: FRAGMENT_TICKS,
        defaultDuration: SAMPLE_DURATION,
        samples: SAMPLES * 4,
        trackId: 1,
      }), camera.wallClock)

      camera.recording.add(written)
      await judge(camera, 1)

      const later = camera.recording.fragment(1)!

      await stopAt(camera, BigInt.asUintN(64, later.place + later.duration))

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)

      // The opening form and the closing form, in the order the clip sent them.
      const playlists = camera.mock.requests.filter(({ path }) => path === `${POINT_PATH}session_1/high/index.m3u8`).map(({ body }) => body.toString())

      expect(playlists.map(playlist => /^#EXT-X-TARGETDURATION:(\d+)$/m.exec(playlist)?.[1])).toEqual([
        String(TARGET_DURATION),
        String(TARGET_DURATION),
      ])
      expect(playlists[1]).toBe(closingMediaPlaylist({
        keyAttributes: keyAttributes(contentKeyOf(CAMERA_KEY)),
        segments: [
          { initialization: 1, seconds: 4 },
          { initialization: 1, seconds: 16 },
        ],
        targetDuration: TARGET_DURATION,
        track: ClipTrack.high,
      }))
    })

    it('saves each Clip ID as the clip mark before answering it, one with no mark, and a restarted camera\'s first passing the restored mark by seventeen', async () => {
      await using camera = await clipCamera()

      serve(camera)
      await judge(camera, 0)

      expect(await startAt(camera, placeOf(camera, 0))).toBe(1n)
      expect(RecordingProvisioning.load(USERNAME, CAMERA)?.clipMark).toBe(1n)
      expect(await startAt(camera, placeOf(camera, 0), SESSION + 1n)).toBe(2n)

      // A factory reset reads the record again and raises nothing.
      camera.management.handleFactoryReset()

      expect(await startAt(camera, placeOf(camera, 0), SESSION + 2n)).toBe(3n)

      await camera.management.destroy()

      const restarted = new CMAFRecordingManagement({
        feed: camera.feed,
        policy: camera.policy,
        recorded: RECORDED_HIGH,
        reporter: detachedReporter(),
      })

      restarted.handleAccessoryContext(context(USERNAME))

      expect(RecordingProvisioning.load(USERNAME, CAMERA)?.clipMark).toBe(19n)
      expect(await startAt({ connection: camera.connection, management: restarted }, placeOf(camera, 0), SESSION + 3n)).toBe(20n)
      await restarted.destroy()
    })

    it('takes the next number from the mark at a 208 on its first object and sends under it, the hub\'s Clip ID unchanged', async () => {
      await using camera = await clipCamera({
        answer: answers({
          'session_1/index.m3u8': [
            { status: 208 },
          ],
        }),
      })

      serve(camera)
      await judge(camera, 0)

      const clipID = await startAt(camera, placeOf(camera, 0))

      await eventually(() => expect(paths(camera)).toContain('session_2/high/segment_1001.m4s'))
      await stopAt(camera, endOf(camera, 0))

      expect(await ended(camera, clipID)).toEqual({ cmafSessionID: 1n, sequenceNumber: 2n, type: CameraBufferEventType.CMAF_SESSION_STOP })
      expect(paths(camera)).toEqual([
        'session_1/index.m3u8',
        'session_2/index.m3u8',
        'session_2/high/index.m3u8',
        'session_2/high/high.init',
        ...segmentsOf(2n, 1),
        'session_2/high/index.m3u8',
      ])
      expect(RecordingProvisioning.load(USERNAME, CAMERA)?.clipMark).toBe(2n)
    })

    it('goes on at a 208 on the repeat of a segment a 503 refused, the repeat being its own earlier send', async () => {
      await using camera = await clipCamera({
        answer: answers({
          'session_1/high/segment_1001.m4s': [
            { status: 503 },
            { status: 208 },
          ],
        }),
      })

      serve(camera)
      await judge(camera, 0)

      const clipID = await startAt(camera, placeOf(camera, 0))

      await eventually(() => expect(paths(camera).filter(path => path === 'session_1/high/segment_1001.m4s')).toHaveLength(2))
      await stopAt(camera, endOf(camera, 0))

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(paths(camera).filter(path => !path.startsWith('session_1/'))).toEqual([])
      expect(body(camera, 'session_1/high/segment_1001.m4s')).toEqual(camera.served[0])
      expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(1))
    })

    it('repeats an object a 503 refused a second later in a new ingest session, and goes on', async () => {
      const open = vi.spyOn(IngestSession, 'open')

      await using camera = await clipCamera({
        answer: answers({
          'session_1/high/index.m3u8': [
            { status: 503 },
          ],
        }),
      })

      serve(camera)
      await judge(camera, 0)

      const clipID = await startAt(camera, placeOf(camera, 0))

      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1001.m4s'))
      await stopAt(camera, endOf(camera, 0))

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(paths(camera).filter(path => path === 'session_1/high/index.m3u8')).toHaveLength(3)
      expect(open).toHaveBeenCalledTimes(2)
    })

    it('ends a clip with the 5xx\'s CMAF error once two repeats are spent, and at once at a 400, its CMAF error carrying the Clip ID', async () => {
      const open = vi.spyOn(IngestSession, 'open')

      await using unavailable = await clipCamera({
        answer: answers({
          'session_1/high/high.init': [
            { status: 503 },
            { status: 503 },
            { status: 503 },
          ],
        }),
      })

      serve(unavailable)
      await judge(unavailable, 0)

      const first = await startAt(unavailable, placeOf(unavailable, 0))

      expect(await ended(unavailable, first)).toEqual({
        cmafError: CMAFError.HTTP_SERVICE_UNAVAILABLE,
        cmafSessionID: 1n,
        sequenceNumber: 2n,
        type: CameraBufferEventType.CMAF_ERROR,
      })
      expect(paths(unavailable).filter(path => path === 'session_1/high/high.init')).toHaveLength(3)
      expect(paths(unavailable)).not.toContain('session_1/high/segment_1001.m4s')
      expect(open).toHaveBeenCalledTimes(3)

      await unavailable[Symbol.asyncDispose]()
      RecordingProvisioning.remove(USERNAME)
      open.mockClear()

      await using refused = await clipCamera({
        answer: answers({
          'session_1/high/index.m3u8': [
            { status: 400 },
          ],
        }),
      })

      serve(refused)
      await judge(refused, 0)

      const second = await startAt(refused, placeOf(refused, 0))

      expect(await ended(refused, second)).toMatchObject({ cmafError: CMAFError.HTTP_BAD_REQUEST, cmafSessionID: second })
      expect(paths(refused).filter(path => path === 'session_1/high/index.m3u8')).toHaveLength(1)
      expect(open).toHaveBeenCalledTimes(1)
    })

    it('keeps the identity a clip opened with through a clear and a renewal\'s four writes naming another point', async () => {
      await using camera = await clipCamera()
      await using other = await MockIngestServer.start({ clientCAs: authority.pem })
      const renewedKey = {
        key: Buffer.alloc(32, 0x6B),
        keyNumber: 8n,
      }

      serve(camera)
      await judge(camera, 0)

      const clipID = await startAt(camera, placeOf(camera, 0))

      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1001.m4s'))
      await write(camera.management, Characteristic.CameraRecordingPublishingPoint, '', camera.connection)
      await write(camera.management, Characteristic.CameraClientCertificate, '', camera.connection)
      await writeCertificate(camera.management, await certify(camera.management, camera.connection), camera.connection)
      await writeKey(camera.management, renewedKey, camera.connection)
      await writePoint(camera.management, {
        serverCACertificates: [
          {
            certificate: new X509Certificate(INGEST_CERTIFICATES.serverCA).raw,
          },
        ],
        url: other.url,
      }, camera.connection)

      // The session the clip opened ends idle, and its next object goes on a session it opens again, under the identity it opened with.
      await sleep(100)
      camera.mock.goaway()
      await sleep(100)
      serve(camera)
      await judge(camera, 1)
      await stopAt(camera, endOf(camera, 1))

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(paths(camera)).toContain('session_1/high/segment_1002.m4s')
      expect(other.requests).toEqual([])

      // The segment sent after the Camera Key's replacement opens under the content key the clip opened with, and under no other.
      expect(body(camera, 'session_1/high/segment_1002.m4s')).toEqual(camera.served[1])
      expect(() => body(camera, 'session_1/high/segment_1002.m4s', renewedKey)).toThrow()
    })

    it('seals every media segment and the initialization segment under the content key of the Camera Key held, the playlists carrying the key lines, '
      + 'each before its map', async () => {
      await using camera = await clipCamera()

      serve(camera, 2)
      await judge(camera, 0)
      await judge(camera, 1)

      const clipID = await startAt(camera, placeOf(camera, 0))

      await stopAt(camera, endOf(camera, 1))

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)

      const attributes = keyAttributes(contentKeyOf(CAMERA_KEY))

      // Each segment goes out as a 16-byte IV, its ciphertext and a 16-byte tag, the layout the body reader opens.
      for (const [index, path] of segmentsOf(1n, 2).entries()) {
        expect(sent(camera, path)).toHaveLength(camera.served[index].length + 32)
        expect(body(camera, path)).toEqual(camera.served[index])
      }

      expect(sent(camera, 'session_1/high/high.init')).toHaveLength(camera.recording.run!.initialization.length + 32)
      expect(body(camera, 'session_1/high/high.init')).toEqual(camera.recording.run?.initialization)
      expect(body(camera, 'session_1/index.m3u8').toString()).toContain(`#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-SESSION-KEY:${attributes}\n`)
      expect(camera.mock.requests[1].body.toString()).toContain(`#EXT-X-KEY:${attributes}\n#EXT-X-MAP:URI="high.init"\n`)
      expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(2))
    })

    it('seals a later recording\'s initialization segment, sent after a discontinuity as a paused clip resumes on that recording, under the content key '
      + 'the clip opened with, the closing playlist\'s key line before its map', async () => {
      const put = vi.spyOn(IngestSession.prototype, 'put')

      await using camera = await clipCamera()

      serve(camera, 2)
      await judge(camera, 0)
      await judge(camera, 1)

      const clipID = await startAt(camera, placeOf(camera, 0))
      const older = camera.recording

      expect(await stopAt(camera, endOf(camera, 1), BufferUploadStopAction.PAUSE)).toBe(clipID)
      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1002.m4s'))
      await lastAnswered(put)
      older.end()
      begin(camera, WALL_CLOCK + 60 * 1000)
      serve(camera, 2)
      await judge(camera, 0)
      await judge(camera, 1)

      expect(await startAt(camera, placeOf(camera, 0))).toBe(clipID)
      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1004.m4s'))
      await stopAt(camera, endOf(camera, 1))

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)

      const attributes = keyAttributes(contentKeyOf(CAMERA_KEY))

      expect(paths(camera).filter(path => path.endsWith('.init'))).toEqual(['session_1/high/high.init', 'session_1/high/high_2.init'])

      for (const [path, recording] of [
        ['session_1/high/high.init', older],
        ['session_1/high/high_2.init', camera.recording],
      ] as const) {
        expect(sent(camera, path)).toHaveLength(recording.run!.initialization.length + 32)
        expect(sent(camera, path).subarray(16, -16)).not.toEqual(recording.run!.initialization)
        expect(body(camera, path)).toEqual(recording.run!.initialization)
      }

      expect(body(camera, 'session_1/high/index.m3u8').toString()).toContain(`segment_1002.m4s\n#EXT-X-DISCONTINUITY\n#EXT-X-KEY:${attributes}\n`
        + '#EXT-X-MAP:URI="high_2.init"\n')
    })

    it('states each clip\'s start, sealed, in its multivariant playlist\'s date line after the session key line: the wall clock that placed the recording '
      + 'for a clip from its first fragment, and that wall clock and the durations before it for a clip from a later fragment', async () => {
      await using camera = await clipCamera()

      serve(camera, 3)
      await judge(camera, 0)

      const first = await startAt(camera, placeOf(camera, 0))

      await stopAt(camera, endOf(camera, 0))

      expect((await ended(camera, first)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)

      await judge(camera, 1)
      await judge(camera, 2)

      const later = await startAt(camera, placeOf(camera, 2), SESSION + 1n)

      await stopAt(camera, endOf(camera, 2), BufferUploadStopAction.FINALIZE, SESSION + 1n)

      expect((await ended(camera, later)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(body(camera, `session_${first}/index.m3u8`).toString())
        .toMatch(/\n#EXT-X-SESSION-KEY:[^\n]+\n#EXT-X-SESSION-DATA:DATA-ID="com\.apple\.encrypted-datetime\.timestamp",VALUE="[^"\n]+"\n\n#EXT-X-STREAM-INF:/)
      // The later clip starts at fragment 2, past every fragment before it, each lasting its samples' durations at 90 kHz, ninety ticks a millisecond.
      expect([
        startOf(camera, `session_${first}/index.m3u8`),
        startOf(camera, `session_${later}/index.m3u8`),
      ]).toEqual([
        new Date(WALL_CLOCK).toISOString(),
        new Date(WALL_CLOCK + 2 * SAMPLES * SAMPLE_DURATION / 90).toISOString(),
      ])
    })

    it('states the clip\'s first fragment\'s wall clock in a multivariant playlist it sends again after a 208, later fragments read by then, as in the '
      + 'playlist the 208 answered', async () => {
      // The 208 arrives once the later fragments are read, which makes the playlist the clip sends again one sent with those fragments read.
      await using camera = await clipCamera({
        answer: answers({
          'session_1/index.m3u8': [
            { delay: 300, status: 208 },
          ],
        }),
      })

      serve(camera, 3)
      await judge(camera, 0)

      const clipID = await startAt(camera, placeOf(camera, 0))

      await judge(camera, 1)
      await judge(camera, 2)
      await stopAt(camera, endOf(camera, 2))

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(paths(camera).filter(path => path.includes('/segment_'))).toEqual(segmentsOf(2n, 3))
      expect([
        startOf(camera, 'session_1/index.m3u8'),
        startOf(camera, 'session_2/index.m3u8'),
      ]).toEqual([
        new Date(WALL_CLOCK).toISOString(),
        new Date(WALL_CLOCK).toISOString(),
      ])
    })

    it('states the wall clock past the NTP era\'s wrap that placed a clip\'s recording as the clip\'s start, the wall clock now in that era', async () => {
      // 2040-01-01T00:00:00.000Z, past the wrap on 2036-02-07. The clock is set there only once the camera's certificate is issued, because the mock
      // publishing point's TLS reads the certificate's dates against the system's own clock.
      const pastWrap = Date.parse('2040-01-01T00:00:00.000Z')

      await using camera = await clipCamera()

      vi.spyOn(Date, 'now').mockReturnValue(pastWrap)
      begin(camera, pastWrap)
      serve(camera)
      await judge(camera, 0)

      const clipID = await startAt(camera, placeOf(camera, 0))

      await stopAt(camera, endOf(camera, 0))

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(startOf(camera, `session_${clipID}/index.m3u8`)).toBe(new Date(pastWrap).toISOString())
    })

    it.each([
      [
        'no Camera Key',
        undefined,
        '',
        true,
        'the camera holds no Camera Key to encrypt its video and audio with.',
      ],
      [
        'a Camera Key of 31 bytes',
        SHORT_KEY,
        encodeCameraKeyID({ keyID: SHORT_KEY.keyNumber }),
        false,
        SHORT_KEY_REASON,
      ],
      [
        'a Camera Key whose number does not fit in 48 bits',
        {
          key: CAMERA_KEY.key,
          keyNumber: 2n ** 48n,
        },
        encodeCameraKeyID({ keyID: 2n ** 48n }),
        false,
        'the camera cannot encrypt its video and audio with the Camera Key it holds: A Camera Key\'s number must fit in 48 bits.',
      ],
    ] as const)('refuses a Start, uploading nothing, while the camera holds %s, warning why at the first refusal and an hour on with the count', async (
      _name,
      cameraKey,
      keyID,
      status,
      reason,
    ) => {
      vi.useFakeTimers({
        toFake: ['Date'],
      })

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      await using camera = await clipCamera({
        key: false,
        reporter: namedReporter('Front Door'),
      })

      if (cameraKey !== undefined) {
        await writeKey(camera.management, cameraKey, camera.connection)
      }

      camera.information.setCharacteristic(Characteristic.Name, 'Front Door')
      serve(camera)
      await judge(camera, 0)

      // A hub's repeated Start: the second a millisecond inside the hour after the first warning, the hub having written the same key again before it,
      // the third at the hour, the fourth an hour after that, and the last with the clock set back past the last warning.
      const lines = captureDebug('HAP-NodeJS:Camera:CMAFRecording', 'HAP-NodeJS:Camera:Ingest', 'HAP-NodeJS:Camera:ServedRecording')

      for (const wait of [0, HOUR - 1, 1, HOUR]) {
        vi.advanceTimersByTime(wait)

        if (wait === HOUR - 1 && cameraKey !== undefined) {
          await writeKey(camera.management, cameraKey, camera.connection)
        }

        await expect(startAt(camera, placeOf(camera, 0))).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
      }

      vi.setSystemTime(Date.now() - 2 * HOUR)
      await expect(startAt(camera, placeOf(camera, 0))).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)

      expect(warn.mock.calls).toEqual([
        [`[Front Door] No clip is uploaded, because ${reason}`],
        [`[Front Door] No clip is uploaded, because ${reason} The camera has refused 2 requests for a clip since the last warning.`],
        [`[Front Door] No clip is uploaded, because ${reason} The camera has refused 1 request for a clip since the last warning.`],
        [`[Front Door] No clip is uploaded, because ${reason} The camera has refused 1 request for a clip since the last warning.`],
      ])
      expect(lines.filter(line => line.includes('refuses a Start while the camera holds no Camera Key it can encrypt'))).toHaveLength(5)
      expect(RecordingProvisioning.load(USERNAME, CAMERA)?.clipMark).toBeUndefined()
      expect(await queried(camera.management, camera.connection)).toEqual([])
      expect(camera.mock.requests).toEqual([])
      expect(camera.feed.holding).toBe(false)
      expect(RecordingProvisioning.load(USERNAME, CAMERA)?.cameraKey).toEqual(cameraKey)
      expect(await read(camera.management, Characteristic.CameraKeyID, camera.connection)).toBe(keyID)
      expect(await needsUpdate(camera.management, camera.connection)).toBe(status)

      // A usable Camera Key holds the feed and opens a clip, the refusals having spent no clip number, and a key refused after it warns at its first refusal.
      await writeKey(camera.management, CAMERA_KEY, camera.connection)
      serve(camera)
      await judge(camera, 1)

      expect(await startAt(camera, placeOf(camera, 1))).toBe(1n)

      await writeKey(camera.management, SHORT_KEY, camera.connection)
      await expect(startAt(camera, placeOf(camera, 1), SESSION + 1n)).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)

      expect(warn.mock.calls.slice(4)).toEqual([
        [`[Front Door] No clip is uploaded, because ${SHORT_KEY_REASON}`],
      ])
    })

    it('refuses a Start while a running clip holds its fragment and the Camera Key has turned unusable, spending no clip number and queuing no event', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      await using camera = await clipCamera({
        answer: answers({
          'session_1/index.m3u8': [
            { hold: true },
          ],
        }),
      })

      serve(camera)
      await judge(camera, 0)

      expect(await startAt(camera, placeOf(camera, 0))).toBe(1n)

      await writeKey(camera.management, SHORT_KEY, camera.connection)

      // The running clip's reader keeps the fragment: the feed could serve this Start and the refusal alone stands between it and a second clip.
      expect(held(camera.recording)).toEqual([true])
      await expect(startAt(camera, placeOf(camera, 0), SESSION + 1n)).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
      expect(RecordingProvisioning.load(USERNAME, CAMERA)?.clipMark).toBe(1n)
      expect((await queried(camera.management, camera.connection)).filter(event => 'cmafSessionID' in event).map(event => event.cmafSessionID)).toEqual([1n])
      await sleep(100)
      expect(paths(camera).filter(path => !path.startsWith('session_1/'))).toEqual([])
    })

    it('refuses a Start with no warning while recording is disallowed on a camera holding no Camera Key', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      await using camera = await clipCamera({ key: false })

      serve(camera)
      await judge(camera, 0)
      camera.recordingService.updateCharacteristic(Characteristic.Active, false)

      await expect(startAt(camera, placeOf(camera, 0))).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
      expect(warn).not.toHaveBeenCalled()
    })

    it('refuses a Start, uploading nothing, while the camera holds no publishing point, warning why at the first refusal and an hour on with the count', async () => {
      vi.useFakeTimers({
        toFake: ['Date'],
      })

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const reason = 'the camera holds no upload credential or no publishing point from a home hub.'
      const refusal = 'Buffer Upload Command refuses a Start while the camera holds no upload credential or no publishing point from a home hub.'

      await using camera = await clipCamera({
        reporter: namedReporter('Front Door'),
      })

      serve(camera)
      await judge(camera, 0)
      await write(camera.management, Characteristic.CameraRecordingPublishingPoint, '', camera.connection)

      // A hub's repeated Start: the second a millisecond inside the hour after the first warning, the third at the hour, the fourth an hour after that,
      // and the last with the clock set back past the last warning.
      const lines = captureDebug('HAP-NodeJS:Camera:CMAFRecording')

      for (const wait of [0, HOUR - 1, 1, HOUR]) {
        vi.advanceTimersByTime(wait)
        await expect(startAt(camera, placeOf(camera, 0))).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
      }

      vi.setSystemTime(Date.now() - 2 * HOUR)
      await expect(startAt(camera, placeOf(camera, 0))).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)

      expect(warn.mock.calls).toEqual([
        [`[Front Door] No clip is uploaded, because ${reason}`],
        [`[Front Door] No clip is uploaded, because ${reason} The camera has refused 2 requests for a clip since the last warning.`],
        [`[Front Door] No clip is uploaded, because ${reason} The camera has refused 1 request for a clip since the last warning.`],
        [`[Front Door] No clip is uploaded, because ${reason} The camera has refused 1 request for a clip since the last warning.`],
      ])
      expect(lines).toEqual(Array.from({ length: 5 }).fill(refusal))
      expect(RecordingProvisioning.load(USERNAME, CAMERA)?.clipMark).toBeUndefined()
      expect(await queried(camera.management, camera.connection)).toEqual([])
      expect(camera.mock.requests).toEqual([])
    })

    it('refuses a Start, uploading nothing, while the camera holds a publishing point and no upload credential, warning why', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      await using camera = await clipCamera({
        reporter: namedReporter('Front Door'),
      })

      serve(camera)
      await judge(camera, 0)
      await write(camera.management, Characteristic.CameraClientCertificate, '', camera.connection)

      const lines = captureDebug('HAP-NodeJS:Camera:CMAFRecording')

      await expect(startAt(camera, placeOf(camera, 0))).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
      expect(warn).toHaveBeenCalledExactlyOnceWith('[Front Door] No clip is uploaded, because the camera holds no upload credential or no publishing point from a '
        + 'home hub.')
      expect(lines).toEqual(['Buffer Upload Command refuses a Start while the camera holds no upload credential or no publishing point from a home hub.'])
      expect(camera.mock.requests).toEqual([])
    })

    it('refuses a Start with no warning while recording is disallowed on a camera holding no publishing point', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      await using camera = await clipCamera()

      serve(camera)
      await judge(camera, 0)
      await write(camera.management, Characteristic.CameraRecordingPublishingPoint, '', camera.connection)
      camera.recordingService.updateCharacteristic(Characteristic.Active, false)

      const lines = captureDebug('HAP-NodeJS:Camera:CMAFRecording')

      await expect(startAt(camera, placeOf(camera, 0))).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
      expect(warn).not.toHaveBeenCalled()
      expect(lines).toEqual(['Buffer Upload Command refuses a Start while recording is disallowed or the accessory is unpublished.'])
    })

    it('clears its refusal warning when the reason it cannot upload turns from no publishing point to no Camera Key, warning of the new reason at once', async () => {
      vi.useFakeTimers({
        toFake: ['Date'],
      })

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      await using camera = await clipCamera({ key: false })

      serve(camera)
      await judge(camera, 0)
      await write(camera.management, Characteristic.CameraRecordingPublishingPoint, '', camera.connection)
      await expect(startAt(camera, placeOf(camera, 0))).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)

      // The point is written again a minute on, well inside the hour, which leaves the camera refusing for want of a Camera Key alone.
      vi.advanceTimersByTime(60 * 1000)
      await writePoint(camera.management, {
        serverCACertificates: [
          {
            certificate: new X509Certificate(INGEST_CERTIFICATES.serverCA).raw,
          },
        ],
        url: camera.mock.url,
      }, camera.connection)
      await expect(startAt(camera, placeOf(camera, 0))).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)

      expect(warn.mock.calls).toEqual([
        ['No clip is uploaded, because the camera holds no upload credential or no publishing point from a home hub.'],
        ['No clip is uploaded, because the camera holds no Camera Key to encrypt its video and audio with.'],
      ])
    })

    it('drains a Pause to its stop leaving the playlists open, and a resume clears that stop and uploads on to its own Stop', async () => {
      await using camera = await clipCamera()

      serve(camera, 2)
      await judge(camera, 0)
      await judge(camera, 1)

      const clipID = await startAt(camera, placeOf(camera, 0))

      expect(await stopAt(camera, endOf(camera, 1), BufferUploadStopAction.PAUSE)).toBe(clipID)
      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1002.m4s'))
      await sleep(100)

      expect(paths(camera).filter(path => path === 'session_1/high/index.m3u8')).toHaveLength(1)
      expect((await clipEvents(camera, clipID)).map(({ type }) => type)).toEqual([CameraBufferEventType.CMAF_SESSION_START])

      serve(camera, 2)
      await judge(camera, 2)
      await judge(camera, 3)

      // The verdicts have passed the first fragment and the paused clip's reader has ended, which is why a resume naming it is refused and the clip stays paused.
      await expect(startAt(camera, placeOf(camera, 0))).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
      await sleep(100)

      expect(paths(camera).filter(path => path.includes('/segment_'))).toEqual(segmentsOf(1n, 2))
      expect(await startAt(camera, placeOf(camera, 2))).toBe(clipID)
      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1004.m4s'))
      await stopAt(camera, endOf(camera, 3))

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(segmentsOf(1n, 4).map(path => body(camera, path))).toEqual(camera.served)
      expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(4))
    })

    it.each([
      [
        'a Finalize at the Pause\'s stop',
        async (camera: ClipCamera): Promise<bigint> => await stopAt(camera, endOf(camera, 1)),
        2,
      ],
      [
        'a StartAndStop that resumes it and applies its Stop',
        async (camera: ClipCamera): Promise<bigint> => await command(camera, {
          command: BufferUploadCommandType.START_AND_STOP,
          sessionID: SESSION,
          start: placeOf(camera, 2),
          stop: endOf(camera, 3),
          stopAction: BufferUploadStopAction.FINALIZE,
        }),
        4,
      ],
    ] as const)('keeps a paused clip as it is at a second Pause, and finalizes it at %s', async (_name, close, segments) => {
      await using camera = await clipCamera()

      serve(camera, 4)
      await judge(camera, 0)
      await judge(camera, 1)

      const clipID = await startAt(camera, placeOf(camera, 0))

      await stopAt(camera, endOf(camera, 1), BufferUploadStopAction.PAUSE)
      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1002.m4s'))
      await sleep(100)

      const paused = paths(camera)

      expect(await stopAt(camera, endOf(camera, 1), BufferUploadStopAction.PAUSE)).toBe(clipID)
      await sleep(100)

      expect(paths(camera)).toEqual(paused)
      expect((await clipEvents(camera, clipID)).map(({ type }) => type)).toEqual([CameraBufferEventType.CMAF_SESSION_START])
      expect(await close(camera)).toBe(clipID)
      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(paths(camera)).toEqual([
        'session_1/index.m3u8',
        'session_1/high/index.m3u8',
        'session_1/high/high.init',
        ...segmentsOf(1n, segments),
        'session_1/high/index.m3u8',
      ])
      expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(segments))
    })

    it('ends every open and paused clip with CMAF Error CANCELED when recording is switched off mid-upload, sending nothing more', async () => {
      await using camera = await clipCamera()

      serve(camera, 2)
      await judge(camera, 0)

      const paused = await startAt(camera, placeOf(camera, 0), SESSION + 1n)

      await stopAt(camera, endOf(camera, 0), BufferUploadStopAction.PAUSE, SESSION + 1n)

      // The second fragment is judged only once the first clip has its Pause: that clip can ask for nothing past the fragment it pauses at, and every
      // request the mock will read has reached it when the requests are counted.
      await judge(camera, 1)

      const open = await startAt(camera, placeOf(camera, 1))

      await eventually(() => expect(paths(camera)).toEqual(expect.arrayContaining(['session_1/high/segment_1001.m4s', 'session_2/high/segment_1001.m4s'])))
      camera.recordingService.updateCharacteristic(Characteristic.Active, false)

      for (const clipID of [paused, open]) {
        expect(await ended(camera, clipID)).toMatchObject({ cmafError: CMAFError.CANCELED, type: CameraBufferEventType.CMAF_ERROR })
      }

      const sent = camera.mock.requests.length

      serve(camera)
      await judge(camera, 2)
      await sleep(100)

      expect(camera.mock.requests).toHaveLength(sent)
    })

    it('leaves no ingest session, timer or reader after a destroy mid-clip', async () => {
      vi.useFakeTimers({
        shouldAdvanceTime: true,
        toFake: [
          'setTimeout',
          'clearTimeout',
          'setInterval',
          'clearInterval',
        ],
      })

      const open = vi.spyOn(IngestSession, 'open')

      await using camera = await clipCamera({
        answer: answers({
          'session_1/high/segment_1001.m4s': [
            { hold: true },
          ],
        }),
      })

      serve(camera)
      await judge(camera, 0)
      await startAt(camera, placeOf(camera, 0))
      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1001.m4s'))
      await camera.management.destroy()

      const sessions = await Promise.all(open.mock.results.map(async ({ value }) => await (value as Promise<IngestSession>)))

      expect(sessions).toHaveLength(1)
      // @ts-expect-error: private access
      expect(sessions[0].session.destroyed).toBe(true)
      // @ts-expect-error: private access
      expect(camera.recording.readers.size).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
    })

    it('logs and warns of an upload failure by its message and status alone, no line carrying the point\'s URL or the answer\'s body', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      let url = ''
      const lines = captureDebug('HAP-NodeJS:Camera:CMAFRecording', 'HAP-NodeJS:Camera:Ingest', 'HAP-NodeJS:Camera:ServedRecording')

      // The camera is disposed as its block ends: every line and warning its end writes is read below.
      {
        await using camera = await clipCamera({
          answer: answers({
            'session_1/high/segment_1001.m4s': [
              { body: 'a body the service wrote', status: 400 },
            ],
          }),
        })

        url = camera.mock.url
        serve(camera)
        await judge(camera, 0)
        await ended(camera, await startAt(camera, placeOf(camera, 0)))
      }

      expect(lines.some(line => line.includes('The publishing point did not accept an object. (CMAF error 15, status 400)'))).toBe(true)
      expect(warn.mock.calls).toEqual([
        [
          expect.stringMatching(/^A clip's upload failed\. The publishing point did not accept an object\. Its answer was status 400\.$/),
        ],
      ])

      for (const line of [
        ...lines,
        ...warn.mock.calls.flat(),
        ...error.mock.calls.flat(),
      ].map(String)) {
        for (const secret of [
          url,
          POINT_PATH,
          'a body the service wrote',
          CAMERA_KEY.key.toString('hex'),
        ]) {
          expect(line).not.toContain(secret)
        }
      }
    })

    it.each([
      {
        kind: 'upload-refused',
        // A Start while the camera holds no Camera Key, which refuses the Start and uploads nothing.
        raise: async (reporter: CameraReporter): Promise<void> => {
          await using camera = await clipCamera({ key: false, reporter })

          serve(camera)
          await judge(camera, 0)
          await expect(startAt(camera, placeOf(camera, 0))).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
        },
        site: 'a Start refused for no Camera Key',
      },
      {
        kind: 'upload-refused',
        // A Start while the camera holds no publishing point, which refuses the Start and uploads nothing.
        raise: async (reporter: CameraReporter): Promise<void> => {
          await using camera = await clipCamera({ reporter })

          serve(camera)
          await judge(camera, 0)
          await write(camera.management, Characteristic.CameraRecordingPublishingPoint, '', camera.connection)
          await expect(startAt(camera, placeOf(camera, 0))).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
        },
        site: 'a Start refused for no publishing point',
      },
      {
        kind: 'upload-failed',
        // A clip whose first segment the publishing point refuses, which fails the clip's upload.
        raise: async (reporter: CameraReporter): Promise<void> => {
          await using camera = await clipCamera({
            answer: answers({
              'session_1/high/segment_1001.m4s': [
                { body: 'a body the service wrote', status: 400 },
              ],
            }),
            reporter,
          })

          serve(camera)
          await judge(camera, 0)
          await ended(camera, await startAt(camera, placeOf(camera, 0)))
        },
        site: 'a clip whose upload fails',
      },
    ])('raises one problem of its kind at the level warning, carrying no field but its accessory, for $site', async ({ kind, raise }) => {
      const { problems, reporter } = problemsOf(CAMERA)

      await raise(reporter)

      // Each problem is read whole, its sentence's wording aside, and a field it gains or loses is read too.
      expect(problems).toEqual([
        {
          accessoryUUID: CAMERA,
          kind,
          level: 'warning',
          sentence: expect.any(String),
        },
      ])
    })

    it('answers six clips open at once under six Session IDs, two of them reading one recording, each its own Clip ID, each uploading', async () => {
      await using camera = await clipCamera()

      serve(camera, 2)
      await judge(camera, 0)
      await judge(camera, 1)

      const shared = camera.recording
      const sharedBytes = camera.served
      const firsts: Buffer[] = []
      const starts = [
        placeOf(camera, 0),
        placeOf(camera, 1),
      ]

      for (let recording = 1; recording <= 4; recording++) {
        begin(camera, WALL_CLOCK + recording * 60 * 1000)
        serve(camera)
        await judge(camera, 0)
        firsts.push(camera.served[0])
        starts.push(placeOf(camera, 0))
      }

      const clipIDs: bigint[] = []

      for (const [index, start] of starts.entries()) {
        clipIDs.push(await startAt(camera, start, SESSION + BigInt(index)))
      }

      expect(clipIDs).toEqual([1n, 2n, 3n, 4n, 5n, 6n])
      await eventually(() => expect(paths(camera)).toEqual(expect.arrayContaining(clipIDs.map(clipID => `session_${clipID}/high/segment_1001.m4s`))))
      expect(clipIDs.map(clipID => body(camera, `session_${clipID}/high/segment_1001.m4s`))).toEqual([sharedBytes[0], sharedBytes[1], ...firsts])
      // @ts-expect-error: private access
      expect(shared.readers.size).toBe(2)
    })

    it('finalizes by the grace a clip whose recording ended with no Stop', async () => {
      vi.useFakeTimers({
        shouldAdvanceTime: true,
        toFake: ['setTimeout', 'clearTimeout'],
      })

      await using camera = await clipCamera()

      serve(camera, 2)
      await judge(camera, 0)
      await judge(camera, 1)

      const clipID = await startAt(camera, placeOf(camera, 0))

      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1002.m4s'))
      camera.recording.end()
      await vi.advanceTimersByTimeAsync(SERVED_RECORDING_GRACE - 1000)

      expect((await clipEvents(camera, clipID)).map(({ type }) => type)).toEqual([CameraBufferEventType.CMAF_SESSION_START])

      await vi.advanceTimersByTimeAsync(1000)

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(2))
    })

    it('finalizes no clip a second before the grace has run from the end of a recording that ends well after its last fragment, and finalizes it then', async () => {
      vi.useFakeTimers({
        shouldAdvanceTime: true,
        toFake: ['setTimeout', 'clearTimeout', 'Date'],
      })

      await using camera = await clipCamera()

      serve(camera, 2)
      await judge(camera, 0)
      await judge(camera, 1)

      const clipID = await startAt(camera, placeOf(camera, 0))

      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1002.m4s'))
      await vi.advanceTimersByTimeAsync(10 * 1000)
      camera.recording.end()
      await vi.advanceTimersByTimeAsync(SERVED_RECORDING_GRACE - 1000)

      // A grace timed from the last fragment's arrival would already have finalized the clip, and its closing playlist's answer queued Session Stop.
      await sleep(300)

      expect((await clipEvents(camera, clipID)).map(({ type }) => type)).toEqual([CameraBufferEventType.CMAF_SESSION_START])

      await vi.advanceTimersByTimeAsync(1000)

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(2))
    })

    // The hubs end a recording in this order: its close, then the last fragment's verdict a few milliseconds later, then the Stop at that fragment's end.
    it('sends every fragment of a running clip through a recording\'s end in the hubs\' order, the close, the last fragment\'s verdict and the Stop', async () => {
      await using camera = await clipCamera()

      serve(camera)
      await judge(camera, 0)

      const clipID = await startAt(camera, placeOf(camera, 0))

      serve(camera)
      await judge(camera, 1)
      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1002.m4s'))
      serve(camera)
      await sleep(50)
      camera.recording.end()
      await sleep(10)
      await judge(camera, 2)
      await stopAt(camera, endOf(camera, 2))

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(paths(camera).filter(path => path.includes('/segment_'))).toEqual(segmentsOf(1n, 3))
      expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(3))
    })

    it('widens the window of a clip whose recording ended with no Stop at a verdict a second before the grace has run from the end', async () => {
      vi.useFakeTimers({
        shouldAdvanceTime: true,
        toFake: ['setTimeout', 'clearTimeout'],
      })

      await using camera = await clipCamera()

      serve(camera)
      await judge(camera, 0)

      const clipID = await startAt(camera, placeOf(camera, 0))

      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1001.m4s'))
      serve(camera)
      await sleep(20)
      camera.recording.end()
      await vi.advanceTimersByTimeAsync(SERVED_RECORDING_GRACE - 1000)
      await judge(camera, 1)
      await vi.advanceTimersByTimeAsync(1000)

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(2))
    })

    it('finishes a finalized clip\'s ingest session and prints its debug numbers with no bigint suffix, one segment in the singular', async () => {
      const lines = captureDebug('HAP-NodeJS:Camera:CMAFRecording', 'HAP-NodeJS:Camera:Ingest', 'HAP-NodeJS:Camera:ServedRecording')

      // The camera is disposed as its block ends: every line its end writes is read below.
      {
        await using camera = await clipCamera()

        serve(camera)
        await judge(camera, 0)

        const clipID = await startAt(camera, placeOf(camera, 0))

        await stopAt(camera, endOf(camera, 0))
        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        await sleep(100)
      }

      expect(lines.filter(line => line.includes('The ingest session failed'))).toEqual([])
      expect(lines).toContainEqual(expect.stringContaining('The ingest session ended after it finished'))
      expect(lines).toContainEqual(expect.stringContaining('Clip 1 finalized with 1 segment, '))
      expect(lines.filter(line => /\d+n\b/.test(line))).toEqual([])
    })

    it('publishes a finalized clip\'s length in its finalized debug event, the durations its media playlist states for its segments summed', async () => {
      const events = captureDebugEvents('HAP-NodeJS:Camera:CMAFRecording')
      let playlist = ''

      // The camera is disposed as its block ends: every event its end publishes is read below.
      {
        await using camera = await clipCamera()

        serve(camera, 2)
        await judge(camera, 0)
        await judge(camera, 1)

        const clipID = await startAt(camera, placeOf(camera, 0))

        await stopAt(camera, endOf(camera, 1))
        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        playlist = body(camera, `session_${clipID}/high/index.m3u8`).toString()
      }

      // Each duration the closing media playlist states for a segment it lists.
      const stated = Array.from(playlist.matchAll(/^#EXTINF:([\d.]+),$/gm), ([, seconds]) => Number(seconds))
      const summed = stated.reduce((sum, duration) => sum + duration, 0)

      expect(stated).toHaveLength(2)
      expect(events.filter(({ kind }) => kind === 'clip-finalized')).toEqual([
        {
          clipID: '1',
          kind: 'clip-finalized',
          seconds: summed,
          segments: 2,
          sentence: `Clip 1 finalized with 2 segments, ${summed.toFixed(3)} seconds long.`,
        },
      ])
    })

    it('finalizes a clip whose ingest session\'s finish rejects after the closing playlist\'s answer', async () => {
      await using camera = await clipCamera()
      const finish = vi.spyOn(IngestSession.prototype, 'finish').mockRejectedValueOnce(new Error('The session failed late.'))

      serve(camera)
      await judge(camera, 0)

      const clipID = await startAt(camera, placeOf(camera, 0))

      await stopAt(camera, endOf(camera, 0))

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(finish).toHaveBeenCalledOnce()
      expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(1))
    })

    it('takes the mark plus one at each 208 on a clip\'s first object, saved before its resend, never another open clip\'s number', async () => {
      // The first clip's first 208 arrives once the second clip has taken the number after its own.
      await using camera = await clipCamera({
        answer: answers({
          'session_1/index.m3u8': [
            { delay: 300, status: 208 },
          ],
          'session_3/index.m3u8': [
            { status: 208 },
          ],
        }),
      })

      serve(camera)
      await judge(camera, 0)

      // Each mark save once it is on disk, with the requests sent by then. A number's first save is the allocation's, which raises the mark it saves.
      const saved: [bigint | undefined, number][] = []
      const saveMarks = RecordingProvisioning.saveMarks.bind(RecordingProvisioning)

      vi.spyOn(RecordingProvisioning, 'saveMarks').mockImplementation(async (username, accessoryUUID, marks) => {
        await saveMarks(username, accessoryUUID, marks)
        saved.push([marks.clipMark, paths(camera).length])
      })

      expect(await startAt(camera, placeOf(camera, 0), SESSION)).toBe(1n)
      expect(await startAt(camera, placeOf(camera, 0), SESSION + 1n)).toBe(2n)
      await eventually(() => expect(paths(camera)).toEqual(expect.arrayContaining(['session_2/high/segment_1001.m4s', 'session_4/high/segment_1001.m4s'])))

      for (const folder of [1, 2, 3, 4]) {
        expect(paths(camera).filter(path => path === `session_${folder}/index.m3u8`)).toHaveLength(1)
      }

      // Each advance's number was on disk before any request under it.
      for (const folder of [3n, 4n]) {
        const sent = saved.find(([clipMark]) => clipMark === folder)?.[1]

        expect(sent).toBeDefined()
        expect(paths(camera).slice(0, sent)).not.toContain(`session_${folder}/index.m3u8`)
      }

      expect(RecordingProvisioning.load(USERNAME, CAMERA)?.clipMark).toBe(4n)
    })

    it('takes the next number at each of five 208s in a row on a clip\'s first object, going on under the first free one', async () => {
      const used = Object.fromEntries([1, 2, 3, 4, 5].map(folder => [
        `session_${folder}/index.m3u8`,
        [
          { status: 208 },
        ],
      ]))

      await using camera = await clipCamera({
        answer: answers(used),
      })

      serve(camera)
      await judge(camera, 0)

      const clipID = await startAt(camera, placeOf(camera, 0))

      await eventually(() => expect(paths(camera)).toContain('session_6/high/segment_1001.m4s'))
      await stopAt(camera, endOf(camera, 0))

      expect(await ended(camera, clipID)).toMatchObject({ cmafSessionID: 1n, type: CameraBufferEventType.CMAF_SESSION_STOP })
      expect(RecordingProvisioning.load(USERNAME, CAMERA)?.clipMark).toBe(6n)
    })

    it('ends a clip with CMAF Error UNKNOWN and a warning when the number a 208 asks for cannot be saved, sending nothing more', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const key = RecordingProvisioning.persistKey(USERNAME)
      let writes: ReturnType<typeof failWrites> | undefined

      // The record's writes fail from the 208 on, the advance's number among them.
      try {
        await using camera = await clipCamera({
          answer: (request) => {
            if (request.path === `${POINT_PATH}session_1/index.m3u8`) {
              writes ??= failWrites(key, 'ENOSPC')

              return { status: 208 }
            }

            return { status: 201 }
          },
        })

        serve(camera)
        await judge(camera, 0)

        const clipID = await startAt(camera, placeOf(camera, 0))

        expect(await ended(camera, clipID)).toMatchObject({ cmafError: CMAFError.UNKNOWN, type: CameraBufferEventType.CMAF_ERROR })
        expect(paths(camera)).toEqual(['session_1/index.m3u8'])
        expect(warn.mock.calls).toEqual([
          [
            expect.stringContaining(`${failedWriteWarning(key)}ENOSPC: `),
          ],
          [
            expect.stringMatching(/^A clip's upload failed\. The next clip number could not be saved: ENOSPC: /),
          ],
        ])
      } finally {
        writes?.restore()
        await HAPStorage.storage().settled(key)
      }

      vi.restoreAllMocks()
    })

    it('advances at a 208 on the repeat of a multivariant playlist a reset cut off, and goes on under the same folder when the reset follows its 201', async () => {
      await using cutOff = await clipCamera({
        answer: answers({
          'session_1/index.m3u8': [
            { reset: http2.constants.NGHTTP2_INTERNAL_ERROR },
            { status: 208 },
          ],
        }),
      })

      serve(cutOff)
      await judge(cutOff, 0)
      await startAt(cutOff, placeOf(cutOff, 0))
      await eventually(() => expect(paths(cutOff)).toContain('session_2/high/segment_1001.m4s'))

      expect(paths(cutOff).slice(0, 3)).toEqual(['session_1/index.m3u8', 'session_1/index.m3u8', 'session_2/index.m3u8'])

      await cutOff[Symbol.asyncDispose]()
      RecordingProvisioning.remove(USERNAME)

      await using answered = await clipCamera({
        answer: answers({
          'session_1/high/index.m3u8': [
            { reset: http2.constants.NGHTTP2_INTERNAL_ERROR },
          ],
        }),
      })

      serve(answered)
      await judge(answered, 0)
      await startAt(answered, placeOf(answered, 0))
      await eventually(() => expect(paths(answered)).toContain('session_1/high/segment_1001.m4s'))

      expect(paths(answered).filter(path => !path.startsWith('session_1/'))).toEqual([])
    })

    it('opens a Start in an older held recording, refuses one matching no held boundary, and clamps a Stop past an ended recording\'s last fragment', async () => {
      await using camera = await clipCamera()

      serve(camera, 2)
      await judge(camera, 0)
      await judge(camera, 1)

      const older = camera.recording
      const olderBytes = camera.served

      older.end()
      begin(camera, WALL_CLOCK + 60 * 1000)
      serve(camera)
      await judge(camera, 0)

      const clipID = await startAt(camera, placeOf(camera, 1, older) + FRAGMENT / 2n)

      await expect(startAt(camera, placeOf(camera, 0, older) - 10n * FRAGMENT, SESSION + 1n)).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
      await stopAt(camera, endOf(camera, 1, older) + 5n * FRAGMENT)

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(body(camera, 'session_1/high/segment_1001.m4s')).toEqual(olderBytes[1])
      expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(1))
    })

    it('answers a Start whose Clip ID the record cannot save with Service Communication Failure, opening, queuing and sending nothing', async () => {
      await using camera = await clipCamera()
      const key = RecordingProvisioning.persistKey(USERNAME)
      let writes: ReturnType<typeof failWrites> | undefined

      serve(camera)
      await judge(camera, 0)
      // The context's mark save lands before the record's writes fail.
      await HAPStorage.storage().idle()

      const stored = storedText(key)

      // The file keeps the record as stored, which holds no clip mark, while memory holds the number the failed save spent.
      try {
        writes = failWrites(key, 'ENOSPC')
        await expect(startAt(camera, placeOf(camera, 0))).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
        expect(storedText(key)).toBe(stored)
        expect(JSON.parse(stored!).accessories[CAMERA]).not.toHaveProperty('clipMark')
        expect(RecordingProvisioning.load(USERNAME, CAMERA)?.clipMark).toBe(1n)
      } finally {
        writes?.restore()
        await HAPStorage.storage().settled(key)
      }

      await sleep(100)

      expect(await queried(camera.management, camera.connection)).toEqual([])
      expect(camera.mock.requests).toEqual([])
    })

    it('reports a Start whose Clip ID the record cannot save as a storage problem of the camera beside the Service Communication Failure it answers, '
      + 'printing nothing while the camera\'s channel has a subscriber', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { problems, reporter } = problemsOf(CAMERA)
      const key = RecordingProvisioning.persistKey(USERNAME)
      let writes: ReturnType<typeof failWrites> | undefined

      await using camera = await clipCamera({ reporter })

      serve(camera)
      await judge(camera, 0)
      // The context's mark save lands before the record's writes fail.
      await HAPStorage.storage().idle()

      try {
        writes = failWrites(key, 'ENOSPC')
        await expect(startAt(camera, placeOf(camera, 0))).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      } finally {
        writes?.restore()
        await HAPStorage.storage().settled(key)
      }

      expect(problems).toEqual([
        {
          accessoryUUID: CAMERA,
          error: expect.objectContaining({ code: 'ENOSPC' }),
          kind: 'storage-failed',
          level: 'warning',
          sentence: expect.stringMatching(/^Buffer Upload Command could not save the clip number: ENOSPC: /),
        },
      ])
      // The camera prints nothing of its own, and the store's warning of the failed write stands for the record.
      expect(warn.mock.calls).toEqual([
        [
          expect.stringContaining(`${failedWriteWarning(key)}ENOSPC: `),
        ],
      ])
    })

    it('takes two numbers for a Start and a clip\'s 208 advance whose saves are in flight together', async () => {
      // The first clip's 208 comes once its Start is answered, and its advance's number waits at its write while a second Start takes a number.
      await using camera = await clipCamera({
        answer: answers({
          'session_1/index.m3u8': [
            { delay: 300, status: 208 },
          ],
        }),
      })
      const key = RecordingProvisioning.persistKey(USERNAME)
      let writes: ReturnType<typeof holdWrites> | undefined

      serve(camera)
      await judge(camera, 0)

      expect(await startAt(camera, placeOf(camera, 0), SESSION)).toBe(1n)

      try {
        writes = holdWrites(key)
        await writes.reached

        const second = startAt(camera, placeOf(camera, 0), SESSION + 1n)

        // Each allocation holds its number before its save, which is why the second takes the number after the advance's while that one still waits.
        await eventually(() => expect(RecordingProvisioning.load(USERNAME, CAMERA)?.clipMark).toBe(3n))
        writes.release()

        expect(await second).toBe(3n)
      } finally {
        writes?.restore()
        await HAPStorage.storage().settled(key)
      }

      // The advanced clip sends under its new number and the second clip under its own.
      await eventually(() => expect(paths(camera)).toEqual(expect.arrayContaining(['session_2/high/segment_1001.m4s', 'session_3/high/segment_1001.m4s'])))
    })

    it('keeps the number a clip\'s 208 advance took when a hub\'s Camera Key write waiting beside it lands', async () => {
      // The clip's 208 comes while the hub's write waits at its rename, and the advance raises the mark the write then lands beside.
      await using camera = await clipCamera({
        answer: answers({
          'session_1/index.m3u8': [
            { delay: 300, status: 208 },
          ],
        }),
      })
      const key = RecordingProvisioning.persistKey(USERNAME)
      let writes: ReturnType<typeof holdWrites> | undefined

      serve(camera)
      await judge(camera, 0)

      expect(await startAt(camera, placeOf(camera, 0), SESSION)).toBe(1n)

      try {
        writes = holdWrites(key)

        const written = writeKey(camera.management, { ...CAMERA_KEY, keyNumber: 8n }, camera.connection)

        await writes.reached
        await eventually(() => expect(RecordingProvisioning.load(USERNAME, CAMERA)?.clipMark).toBe(2n))
        writes.release()
        await written
      } finally {
        writes?.restore()
        await HAPStorage.storage().settled(key)
      }

      await eventually(() => expect(paths(camera)).toContain('session_2/index.m3u8'))

      // The camera holds the Camera Key the hub wrote beside the advance's mark, which is why the next Start takes the number after the advance's.
      expect(decodeCameraKeyID(await read(camera.management, Characteristic.CameraKeyID, camera.connection)).keyID).toBe(8n)
      expect(await startAt(camera, placeOf(camera, 0), SESSION + 1n)).toBe(3n)
    })

    it('answers a Start only once its number is on disk, the tier\'s video still written to the recording while the number waits', async () => {
      await using camera = await clipCamera()
      const key = RecordingProvisioning.persistKey(USERNAME)
      let writes: ReturnType<typeof holdWrites> | undefined
      let answered = false

      serve(camera)
      await judge(camera, 0)
      // The context's mark save lands before the record's writes are held.
      await HAPStorage.storage().idle()

      try {
        writes = holdWrites(key)

        const start = startAt(camera, placeOf(camera, 0)).finally(() => {
          answered = true
        })

        await writes.reached
        serve(camera, 2)
        await settle()

        expect(camera.recording.length).toBe(3)
        expect(answered).toBe(false)
        expect(JSON.parse(storedText(key)!).accessories[CAMERA]).not.toHaveProperty('clipMark')

        writes.release()

        expect(await start).toBe(1n)
        expect(JSON.parse(storedText(key)!).accessories[CAMERA].clipMark).toBe('1')
      } finally {
        writes?.restore()
        await HAPStorage.storage().settled(key)
      }
    })

    it('refuses a Start whose fragment is released while its number waits for the disk, the number spent', async () => {
      await using camera = await clipCamera()
      const key = RecordingProvisioning.persistKey(USERNAME)
      let writes: ReturnType<typeof holdWrites> | undefined

      serve(camera, 2)
      await judge(camera, 0)
      await judge(camera, 1)
      // The context's mark save lands before the record's writes are held.
      await HAPStorage.storage().idle()

      try {
        writes = holdWrites(key)

        const start = startAt(camera, placeOf(camera, 0))

        await writes.reached
        camera.recording.releaseOldest()
        writes.release()

        await expect(start).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
      } finally {
        writes?.restore()
        await HAPStorage.storage().settled(key)
      }

      expect(JSON.parse(storedText(key)!).accessories[CAMERA].clipMark).toBe('1')
      expect(await startAt(camera, placeOf(camera, 1))).toBe(2n)
      await eventually(() => expect(paths(camera)).toContain('session_2/index.m3u8'))
      expect(paths(camera).filter(path => path.startsWith('session_1/'))).toEqual([])
    })

    it('opens no clip at a camera destroyed while a Start\'s number waits for the disk', async () => {
      await using camera = await clipCamera()
      const key = RecordingProvisioning.persistKey(USERNAME)
      let writes: ReturnType<typeof holdWrites> | undefined

      serve(camera)
      await judge(camera, 0)
      // The context's mark save lands before the record's writes are held.
      await HAPStorage.storage().idle()

      try {
        writes = holdWrites(key)

        const start = startAt(camera, placeOf(camera, 0))

        await writes.reached
        await camera.management.destroy()
        writes.release()

        await expect(start).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
      } finally {
        writes?.restore()
        await HAPStorage.storage().settled(key)
      }

      await sleep(100)

      // @ts-expect-error: private access
      expect(camera.management.clips.size).toBe(0)
      expect(camera.mock.requests).toEqual([])
    })

    it('spends a number whose save fails, the next Start taking the number after it', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      await using camera = await clipCamera()
      const key = RecordingProvisioning.persistKey(USERNAME)
      let writes: ReturnType<typeof failWrites> | undefined

      serve(camera)
      await judge(camera, 0)
      // The context's mark save lands before the record's writes fail.
      await HAPStorage.storage().idle()

      try {
        writes = failWrites(key, 'ENOSPC')
        await expect(startAt(camera, placeOf(camera, 0))).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      } finally {
        writes?.restore()
        await HAPStorage.storage().settled(key)
      }

      expect(await startAt(camera, placeOf(camera, 0))).toBe(2n)
      expect(JSON.parse(storedText(key)!).accessories[CAMERA].clipMark).toBe('2')
    })

    it('holds every fragment from a held answer on, repeats the answer after a GOAWAY, and releases each fragment by the rule once it is answered', async () => {
      await using camera = await clipCamera({
        answer: answers({
          'session_1/high/segment_1001.m4s': [
            { hold: true },
          ],
        }),
      })

      serve(camera)
      await judge(camera, 0)

      const clipID = await startAt(camera, placeOf(camera, 0))

      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1001.m4s'))

      for (const index of [1, 2, 3]) {
        serve(camera)
        await judge(camera, index)
      }

      expect(held(camera.recording)).toEqual([true, true, true, true])

      camera.mock.goaway()
      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1004.m4s'))
      await stopAt(camera, endOf(camera, 3))

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(paths(camera).filter(path => path === 'session_1/high/segment_1001.m4s')).toHaveLength(2)
      expect(held(camera.recording)).toEqual([false, false, true, true])
    })

    it('ends a clip CANCELED and never by the grace when HomeKit Camera Active turns off in the turn its recording ends', async () => {
      vi.useFakeTimers({
        shouldAdvanceTime: true,
        toFake: ['setTimeout', 'clearTimeout'],
      })

      await using camera = await clipCamera()

      serve(camera)
      await judge(camera, 0)

      const clipID = await startAt(camera, placeOf(camera, 0))

      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1001.m4s'))
      camera.recording.end()
      camera.operatingMode.updateCharacteristic(Characteristic.HomeKitCameraActive, false)
      await vi.advanceTimersByTimeAsync(SERVED_RECORDING_GRACE)

      expect((await clipEvents(camera, clipID)).map(({ type }) => type)).toEqual([CameraBufferEventType.CMAF_SESSION_START, CameraBufferEventType.CMAF_ERROR])
      expect(await ended(camera, clipID)).toMatchObject({ cmafError: CMAFError.CANCELED })
    })

    it.each([
      [
        'every fragment served judged Should Record, at its last fragment',
        3,
        3,
      ],
      [
        'its last two fragments not yet judged, at the latest judged Should Record, those two never requested',
        4,
        2,
      ],
    ])('finalizes a clip by the grace when its data stream connection closes mid-clip, with %s', async (_name, served, sent) => {
      vi.useFakeTimers({
        shouldAdvanceTime: true,
        toFake: ['setTimeout', 'clearTimeout'],
      })

      await using camera = await clipCamera()

      serve(camera)
      await judge(camera, 0)

      const clipID = await startAt(camera, placeOf(camera, 0))

      serve(camera, served - 1)

      for (let index = 1; index < sent; index++) {
        await judge(camera, index)
      }

      await eventually(() => expect(paths(camera)).toContain(segmentsOf(1n, sent).at(-1)))
      camera.recording.end()
      await vi.advanceTimersByTimeAsync(SERVED_RECORDING_GRACE)

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(paths(camera).filter(path => path.includes('/segment_'))).toEqual(segmentsOf(1n, sent))
      expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(sent))
    })

    it('finalizes a clip at the hub\'s Stop when it comes before the grace of a closed connection', async () => {
      vi.useFakeTimers({
        shouldAdvanceTime: true,
        toFake: ['setTimeout', 'clearTimeout'],
      })

      await using camera = await clipCamera()

      serve(camera, 2)
      await judge(camera, 0)
      await judge(camera, 1)

      const clipID = await startAt(camera, placeOf(camera, 0))

      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1002.m4s'))
      camera.recording.end()
      await stopAt(camera, endOf(camera, 0))

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(2))
    })

    it('writes nothing to the record once a destroy mid-clip has begun, a 208 pending and the event counter one short of the half step', async () => {
      await using camera = await clipCamera({
        answer: answers({
          'session_1/index.m3u8': [
            { delay: 300, status: 208 },
          ],
        }),
      })
      const sequenceNumber = camera.management.services.buffer.getCharacteristic(Characteristic.BufferEventSequenceNumber)

      serve(camera)
      await judge(camera, 0)

      // The counter also numbers the error event an overflow queues, which is why the loop drives edges until the counter reaches its target: the Start's Session Start
      // takes it to one short of the half step, and the clip's end would reach it.
      while ((sequenceNumber.value as number) < Number(SKIP_AHEAD / 2n) - 2) {
        camera.management.motionChanged((sequenceNumber.value as number) % 2 === 0)
      }

      await startAt(camera, placeOf(camera, 0))
      await eventually(() => expect(paths(camera)).toContain('session_1/index.m3u8'))

      const setItem = vi.spyOn(HAPStorage.storage(), 'setItem')

      await camera.management.destroy()
      await sleep(400)

      expect(setItem).not.toHaveBeenCalled()
    })

    it('keeps the record cleared at an unpairing\'s reset when a clip\'s cancel takes the counter across the half step', async () => {
      const accessoryUUID = uuid.generate('clip camera whose cancel at a reset crosses the half step')

      await using camera = await clipCamera({ accessoryUUID })
      const sequenceNumber = camera.management.services.buffer.getCharacteristic(Characteristic.BufferEventSequenceNumber)

      serve(camera)
      await judge(camera, 0)

      // The counter also numbers the error event an overflow queues, which is why the loop drives edges until the counter reaches its target: the Start's Session Start
      // takes it to one short of the half step, and the clip's cancel at the reset reaches it.
      while ((sequenceNumber.value as number) < Number(SKIP_AHEAD / 2n) - 2) {
        camera.management.motionChanged((sequenceNumber.value as number) % 2 === 0)
      }

      await startAt(camera, placeOf(camera, 0))

      const { clipMark } = RecordingProvisioning.load(USERNAME, accessoryUUID)!

      // The accessory clears the record to its marks before it resets its controllers, which is why the reset meets a record changed behind the management.
      RecordingProvisioning.clearProvisioning(USERNAME)
      camera.management.handleFactoryReset()

      // The cancel's save moved the sequence mark: the record was written during the reset, and it holds the marks alone.
      expect(RecordingProvisioning.load(USERNAME, accessoryUUID)).toStrictEqual({ clipMark, sequenceMark: SKIP_AHEAD / 2n })
      expect(await needsUpdate(camera.management, camera.connection)).toBe(true)
    })

    it('writes the marks alone into a record cleared behind the management when a motion edge takes the counter across the half step', async () => {
      const accessoryUUID = uuid.generate('clip camera whose motion edge crosses the half step')

      await using camera = await clipCamera({ accessoryUUID })
      const sequenceNumber = camera.management.services.buffer.getCharacteristic(Characteristic.BufferEventSequenceNumber)

      // The counter also numbers the error event an overflow queues, which is why the loop drives edges until the counter is one short of the half step.
      while ((sequenceNumber.value as number) < Number(SKIP_AHEAD / 2n) - 1) {
        camera.management.motionChanged((sequenceNumber.value as number) % 2 === 0)
      }

      RecordingProvisioning.clearProvisioning(USERNAME)
      camera.management.motionChanged(true)

      expect(RecordingProvisioning.load(USERNAME, accessoryUUID)).toStrictEqual({ sequenceMark: SKIP_AHEAD / 2n })
    })

    it('writes the marks alone into a record cleared behind the management before a Start, its Clip ID the held mark plus one', async () => {
      const accessoryUUID = uuid.generate('clip camera whose Start meets a cleared record')

      await using camera = await clipCamera({ accessoryUUID })

      serve(camera)
      await judge(camera, 0)
      RecordingProvisioning.clearProvisioning(USERNAME)

      expect(await startAt(camera, placeOf(camera, 0))).toBe(1n)
      expect(RecordingProvisioning.load(USERNAME, accessoryUUID)).toStrictEqual({ clipMark: 1n, sequenceMark: 0n })
    })

    it('sends the next fragment on a new session after a GOAWAY between live fragments, its repeats unspent', async () => {
      const open = vi.spyOn(IngestSession, 'open')

      await using camera = await clipCamera({
        answer: answers({
          'session_1/high/segment_1003.m4s': [
            { status: 503 },
          ],
          'session_1/high/segment_1004.m4s': [
            { status: 503 },
          ],
        }),
      })

      serve(camera)
      await judge(camera, 0)

      const clipID = await startAt(camera, placeOf(camera, 0))

      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1001.m4s'))
      await sleep(100)
      camera.mock.goaway()
      await sleep(100)

      for (const index of [1, 2, 3]) {
        serve(camera)
        await judge(camera, index)
      }

      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1004.m4s'))
      await stopAt(camera, endOf(camera, 3))

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(open).toHaveBeenCalledTimes(4)
      expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(4))
    })

    it('hands each verdict to the feed through Buffer Activity Command, refusing an Activity outside the two, and holds while provisioned for uploads', async () => {
      const connection = buildEmitterConnection()
      const feed = new ServedRecordings(QUIET_FEED)
      const management = new CMAFRecordingManagement({
        feed,
        policy: new OperatingModePolicy(),
        recorded: RECORDED_HIGH,
        reporter: detachedReporter(),
      })

      management.handleAccessoryContext(context(USERNAME))

      expect(feed.holding).toBe(false)

      await writeCertificate(management, await certify(management, connection), connection)

      expect(feed.holding).toBe(false)

      // A certificate and a point alone, or with a Camera Key no content key derives from, hold nothing, and a usable key holds.
      await writePoint(management, POINT, connection)

      expect(feed.holding).toBe(false)

      await writeKey(management, SHORT_KEY, connection)

      expect(feed.holding).toBe(false)

      await writeKey(management, CAMERA_KEY, connection)

      expect(feed.holding).toBe(true)

      await write(management, Characteristic.CameraClientCertificate, '', connection)

      expect(feed.holding).toBe(false)
      await management.destroy()

      await using camera = await clipCamera()

      serve(camera, 3)
      await judge(camera, 2, false)

      expect(held(camera.recording)).toEqual([false, true, true])
      await expect(startAt(camera, placeOf(camera, 0))).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
      expect(await startAt(camera, placeOf(camera, 1), SESSION + 1n)).toBe(1n)

      serve(camera)

      const refused = encodeBufferActivityCommandRequest({
        activity: 3 as BufferActivity,
        duration: FRAGMENT,
        start: placeOf(camera, 3),
      })

      await expect(characteristic(camera.management, Characteristic.BufferActivityCommand).handleSetRequest(refused, camera.connection))
        .rejects
        .toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
      expect(held(camera.recording)).toEqual([false, true, true, true])
    })

    it('opens a clip on an ended recording at the Start its last verdict draws after the hub\'s close, and finalizes it at the Stop', async () => {
      await using camera = await clipCamera()

      serve(camera, 3)
      await judge(camera, 0, false)
      await judge(camera, 1, false)
      camera.recording.end()
      await judge(camera, 2)

      const clipID = await startAt(camera, placeOf(camera, 1))

      await stopAt(camera, endOf(camera, 2))

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(segmentsOf(1n, 2).map(path => body(camera, path))).toEqual(camera.served.slice(1))
      expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(2))
    })

    it('runs two clips on one recording as a hub drives them, the second opening at a fragment the first read and never requested', async () => {
      await using camera = await clipCamera()

      serve(camera)
      await judge(camera, 0)

      const first = await startAt(camera, placeOf(camera, 0))

      for (const index of [1, 2]) {
        serve(camera)
        await judge(camera, index)
      }

      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1003.m4s'))
      serve(camera)
      await judge(camera, 3, false)
      await stopAt(camera, placeOf(camera, 3))

      expect((await ended(camera, first)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)

      serve(camera)
      await judge(camera, 4)

      const second = await startAt(camera, placeOf(camera, 3), SESSION + 1n)

      camera.recording.end()
      await stopAt(camera, endOf(camera, 4), BufferUploadStopAction.FINALIZE, SESSION + 1n)

      expect([first, second]).toEqual([1n, 2n])
      expect((await ended(camera, second)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(paths(camera).filter(path => path.startsWith('session_1/high/segment_'))).toEqual(segmentsOf(1n, 3))
      expect(segmentsOf(1n, 3).map(path => body(camera, path))).toEqual(camera.served.slice(0, 3))
      expect(segmentsOf(2n, 2).map(path => body(camera, path))).toEqual(camera.served.slice(3))
    })

    it('opens at its Start\'s fragment and uploads its window whole while its multivariant playlist\'s answer is held past two verdicts and the close', async () => {
      await using camera = await clipCamera({
        answer: answers({
          'session_1/index.m3u8': [
            { delay: 400, status: 201 },
          ],
        }),
      })

      serve(camera)
      await judge(camera, 0)

      const clipID = await startAt(camera, placeOf(camera, 0))

      // The verdicts and the close follow the Start's answer at once, long before the clip's first object is answered.
      for (const index of [1, 2]) {
        serve(camera)
        await judge(camera, index)
      }

      camera.recording.end()

      expect(held(camera.recording)).toEqual([true, true, true])

      await stopAt(camera, endOf(camera, 2))

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(paths(camera).indexOf('session_1/index.m3u8')).toBe(0)
      expect(segmentsOf(1n, 3).map(path => body(camera, path))).toEqual(camera.served)
    })

    it('requests no fragment until a verdict brings it into the window, nor past a stop a later verdict reads beyond, the playlist listing each one sent', async () => {
      // The stop's last segment is answered late, which is why the Stop, and the verdict after it, arrive while the clip still drains to its stop.
      await using camera = await clipCamera({
        answer: answers({
          'session_1/high/segment_1002.m4s': [
            { delay: 300, status: 201 },
          ],
        }),
      })

      serve(camera)
      await judge(camera, 0)

      const clipID = await startAt(camera, placeOf(camera, 0))

      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1001.m4s'))
      serve(camera)
      await sleep(100)

      expect(paths(camera)).not.toContain('session_1/high/segment_1002.m4s')

      await judge(camera, 1)
      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1002.m4s'))
      serve(camera)
      await judge(camera, 2, false)
      await stopAt(camera, placeOf(camera, 2))
      serve(camera)
      await judge(camera, 3)

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(paths(camera).filter(path => path.includes('/segment_'))).toEqual(segmentsOf(1n, 2))
      expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(2))
    })

    it('stops at the latest fragment requested when a Stop ends before it, the playlist listing every segment the folder holds', async () => {
      await using camera = await clipCamera()

      serve(camera)
      await judge(camera, 0)

      const clipID = await startAt(camera, placeOf(camera, 0))

      for (const index of [1, 2]) {
        serve(camera)
        await judge(camera, index)
      }

      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1003.m4s'))
      await stopAt(camera, endOf(camera, 0))

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(paths(camera).filter(path => path.includes('/segment_'))).toEqual(segmentsOf(1n, 3))
      expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(3))
    })

    it.each([
      ['uploads on through the fragment whose end matches it', true, 4],
      ['finalizes at the recording\'s last fragment when the recording ends first', false, 3],
    ])('keeps a Stop naming a fragment end not yet served and %s', async (_name, served, sent) => {
      await using camera = await clipCamera()

      serve(camera, 2)
      await judge(camera, 0)
      await judge(camera, 1)

      const clipID = await startAt(camera, placeOf(camera, 0))

      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1002.m4s'))
      await stopAt(camera, endOf(camera, 1) + 2n * FRAGMENT)
      serve(camera)

      if (served) {
        serve(camera)
      } else {
        camera.recording.end()
      }

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(paths(camera).filter(path => path.includes('/segment_'))).toEqual(segmentsOf(1n, sent))
      expect(segmentsOf(1n, sent).map(path => body(camera, path))).toEqual(camera.served.slice(0, sent))
      expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(sent))
    })

    it.each([
      ['at the held fragment\'s end, listing the fragments before the rejected one', 1, 2],
      ['past the rejected fragment, sending it because the Stop includes it', 3, 4],
    ])('holds a clip at the fragment before a Should Not Record verdict until its Stop, whatever a later verdict reads, and stops %s', async (_name, stop, sent) => {
      await using camera = await clipCamera()

      serve(camera)
      await judge(camera, 0)

      const clipID = await startAt(camera, placeOf(camera, 0))

      serve(camera, 3)
      await judge(camera, 1)
      await judge(camera, 2, false)
      await judge(camera, 3)
      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1002.m4s'))
      await sleep(100)

      expect(paths(camera)).not.toContain('session_1/high/segment_1003.m4s')

      await stopAt(camera, endOf(camera, stop))

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(paths(camera).filter(path => path.includes('/segment_'))).toEqual(segmentsOf(1n, sent))
      expect(segmentsOf(1n, sent).map(path => body(camera, path))).toEqual(camera.served.slice(0, sent))
      expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(sent))
    })

    it('finalizes a held clip whose recording ended with no Stop by the grace, sending nothing past its hold', async () => {
      vi.useFakeTimers({
        shouldAdvanceTime: true,
        toFake: ['setTimeout', 'clearTimeout'],
      })

      await using camera = await clipCamera()

      serve(camera)
      await judge(camera, 0)

      const clipID = await startAt(camera, placeOf(camera, 0))

      serve(camera, 3)
      await judge(camera, 1)
      await judge(camera, 2, false)
      await judge(camera, 3)
      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1002.m4s'))
      camera.recording.end()
      await vi.advanceTimersByTimeAsync(SERVED_RECORDING_GRACE)

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(paths(camera).filter(path => path.includes('/segment_'))).toEqual(segmentsOf(1n, 2))
      expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(2))
    })

    it('keeps a clip at its first hold through a second Should Not Record verdict after a Should Record, sending nothing past it before its Stop', async () => {
      await using camera = await clipCamera()

      serve(camera)
      await judge(camera, 0)

      const clipID = await startAt(camera, placeOf(camera, 0))

      serve(camera, 4)
      await judge(camera, 1)
      await judge(camera, 2, false)
      await judge(camera, 3)
      await judge(camera, 4, false)
      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1002.m4s'))
      await sleep(100)

      expect(paths(camera)).not.toContain('session_1/high/segment_1003.m4s')

      await stopAt(camera, endOf(camera, 1))

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(paths(camera).filter(path => path.includes('/segment_'))).toEqual(segmentsOf(1n, 2))
      expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(2))
    })

    it('holds neither a clip opened after a Should Not Record verdict nor a clip at a verdict on another recording', async () => {
      await using camera = await clipCamera()

      serve(camera, 4)
      await judge(camera, 0)
      await judge(camera, 1, false)

      const clipID = await startAt(camera, placeOf(camera, 0))

      await judge(camera, 2)
      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1003.m4s'))

      const older = camera.recording

      begin(camera, WALL_CLOCK + 60 * 1000)
      serve(camera)
      await judge(camera, 0, false)
      await judge(camera, 3, true, older)
      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1004.m4s'))
      await stopAt(camera, endOf(camera, 3, older))

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(4))
    })

    it('ends a hold a paused clip takes at its resume, the resumed clip uploading on past the fragment the hold kept back', async () => {
      await using camera = await clipCamera()

      serve(camera, 2)
      await judge(camera, 0)
      await judge(camera, 1)

      const clipID = await startAt(camera, placeOf(camera, 0))

      await stopAt(camera, endOf(camera, 1), BufferUploadStopAction.PAUSE)
      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1002.m4s'))
      await sleep(100)
      serve(camera, 2)
      await judge(camera, 2, false)
      await judge(camera, 3)

      expect(await startAt(camera, placeOf(camera, 2))).toBe(clipID)

      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1004.m4s'))
      await stopAt(camera, endOf(camera, 3))

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(segmentsOf(1n, 4).map(path => body(camera, path))).toEqual(camera.served)
      expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(4))
    })

    it('finalizes a clip at the Stop after its recording\'s close and a last Should Not Record verdict, listing every fragment before it', async () => {
      await using camera = await clipCamera()

      serve(camera, 2)
      await judge(camera, 0, false)
      await judge(camera, 1)

      const clipID = await startAt(camera, placeOf(camera, 0))

      for (const index of [2, 3]) {
        serve(camera)
        await judge(camera, index)
      }

      serve(camera)
      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1004.m4s'))
      camera.recording.end()
      await judge(camera, 4, false)
      await stopAt(camera, endOf(camera, 3))

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(segmentsOf(1n, 4).map(path => body(camera, path))).toEqual(camera.served.slice(0, 4))
      expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(4))
    })

    it('opens a StartAndStop with both bounds set, and answers an ended clip\'s Session ID with its Clip ID for sixty seconds', async () => {
      vi.useFakeTimers({
        shouldAdvanceTime: true,
        toFake: ['setTimeout', 'clearTimeout'],
      })

      await using camera = await clipCamera()

      serve(camera, 3)
      await judge(camera, 0)
      await judge(camera, 1)

      const clipID = await command(camera, {
        command: BufferUploadCommandType.START_AND_STOP,
        sessionID: SESSION,
        start: placeOf(camera, 0),
        stop: endOf(camera, 1),
        stopAction: BufferUploadStopAction.FINALIZE,
      })

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(paths(camera).filter(path => path.includes('/segment_'))).toEqual(segmentsOf(1n, 2))
      expect(await startAt(camera, placeOf(camera, 0))).toBe(clipID)
      expect(await stopAt(camera, endOf(camera, 1))).toBe(clipID)

      await vi.advanceTimersByTimeAsync(60 * 1000)

      await expect(stopAt(camera, endOf(camera, 1))).rejects.toBe(HAPStatus.RESOURCE_DOES_NOT_EXIST)
      expect(paths(camera).filter(path => path === 'session_1/index.m3u8')).toHaveLength(1)
    })

    it('refuses a Stop naming no session, a malformed command, and a Start with recording disallowed or before provisioning', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      await using camera = await clipCamera()

      serve(camera)
      await judge(camera, 0)

      await expect(stopAt(camera, endOf(camera, 0))).rejects.toBe(HAPStatus.RESOURCE_DOES_NOT_EXIST)
      await expect(command(camera, { command: BufferUploadCommandType.START, sessionID: SESSION })).rejects.toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
      await expect(command(camera, {
        command: BufferUploadCommandType.STOP,
        sessionID: SESSION,
        stop: endOf(camera, 0),
      })).rejects.toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
      await expect(command(camera, {
        command: BufferUploadCommandType.START_AND_STOP,
        sessionID: SESSION,
        start: placeOf(camera, 0),
      })).rejects.toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)

      camera.recordingService.updateCharacteristic(Characteristic.Active, false)

      await expect(startAt(camera, placeOf(camera, 0))).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)

      camera.recordingService.updateCharacteristic(Characteristic.Active, true)
      await write(camera.management, Characteristic.CameraRecordingPublishingPoint, '', camera.connection)

      await expect(startAt(camera, placeOf(camera, 0))).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
      expect(camera.mock.requests).toEqual([])
      // The Start before provisioning alone is warned of, recording switched off following the user's own choice.
      expect(warn.mock.calls).toEqual([
        ['No clip is uploaded, because the camera holds no upload credential or no publishing point from a home hub.'],
      ])
    })

    it('ends a clip CANCELED once, nothing rejecting, when recording is switched off while its idle session closes before its first object goes', async () => {
      await using camera = await clipCamera()
      const open = IngestSession.open.bind(IngestSession)
      let clipID = 0n
      let events: CameraBufferEvent[] = []

      // The publishing point ends the clip's first session idle before its multivariant playlist goes, and recording is switched off while the clip
      // closes that session.
      vi.spyOn(IngestSession, 'open').mockImplementationOnce(async (sessionOptions) => {
        const session = await open(sessionOptions)
        const dispose = session[Symbol.asyncDispose].bind(session)

        session[Symbol.asyncDispose] = async () => {
          camera.recordingService.updateCharacteristic(Characteristic.Active, false)
          await dispose()
        }
        await eventually(() => expect(camera.mock.openSessions).toBe(1))
        camera.mock.goaway()
        // @ts-expect-error: private access
        await eventually(() => expect(session.failure).toBeDefined())

        return session
      })

      serve(camera)
      await judge(camera, 0)

      const lines = captureDebug('HAP-NodeJS:Camera:CMAFRecording', 'HAP-NodeJS:Camera:Ingest', 'HAP-NodeJS:Camera:ServedRecording')
      const rejections = await unhandledRejections(async () => {
        clipID = await startAt(camera, placeOf(camera, 0))
        await ended(camera, clipID)
        events = await clipEvents(camera, clipID)
        await camera.management.destroy()
      })

      expect(rejections).toEqual([])
      expect(events.filter(({ type }) => type !== CameraBufferEventType.CMAF_SESSION_START)).toEqual([
        expect.objectContaining({ cmafError: CMAFError.CANCELED, type: CameraBufferEventType.CMAF_ERROR }),
      ])
      expect(camera.mock.requests).toEqual([])
      expect(lines.filter(line => line.includes('failure of its own'))).toEqual([])
    })

    it('ends a clip with CMAF Error UNKNOWN and a warning, nothing rejecting, when its upload throws, and another when a reading throws', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      await using camera = await clipCamera()

      serve(camera)
      await judge(camera, 0)

      const rejections = await unhandledRejections(async () => {
        const { run } = camera.recording

        // The multivariant playlist's packaging reads the sample entries of the run the clip read, which throw once read, and the upload throws.
        vi.spyOn(camera.recording, 'run', 'get').mockImplementationOnce(() => ({
          ...run!,
          get sampleEntries(): never {
            throw new Error('The sample entries cannot be read.')
          },
        }))

        const failedUpload = await startAt(camera, placeOf(camera, 0))

        expect(await ended(camera, failedUpload)).toMatchObject({ cmafError: CMAFError.UNKNOWN, type: CameraBufferEventType.CMAF_ERROR })

        // The reading's throw is on a recording of its own, and no reading of the first clip's meets it.
        begin(camera, WALL_CLOCK + 60 * 1000)
        serve(camera)
        await judge(camera, 0)
        vi.spyOn(camera.recording, 'run', 'get').mockImplementationOnce(() => {
          throw new Error('The run cannot be read.')
        })

        const failedReading = await startAt(camera, placeOf(camera, 0), SESSION + 1n)

        expect(await ended(camera, failedReading)).toMatchObject({ cmafError: CMAFError.UNKNOWN, type: CameraBufferEventType.CMAF_ERROR })
        await camera.management.destroy()
      })

      expect(rejections).toEqual([])
      expect(camera.mock.requests).toEqual([])
      expect(warn.mock.calls).toEqual([
        [
          expect.stringMatching(/^A clip's upload failed\. HAP-NodeJS met a failure of its own: The sample entries cannot be read\.$/),
        ],
        [
          expect.stringMatching(/^A clip's upload failed\. HAP-NodeJS met a failure of its own: The run cannot be read\.$/),
        ],
      ])
    })

    it('uploads a clip with sound as its video track high and its audio track audio1: the multivariant playlist first, each track\'s opening playlist, '
      + 'initialization segment, segments and closing playlist in its own order, the closing playlists last, and the multivariant playlist naming the '
      + 'sound in its audio group with both tracks\' bit rates summed, every track moving with the folder at a 208', async () => {
      await using camera = await clipCamera({ sound: true })

      serveWithSound(camera)
      await judge(camera, 0)

      const clipID = await startAt(camera, placeOf(camera, 0) + A_FEW_MILLISECONDS)

      await eventually(() => expect(paths(camera)).toContain('session_1/audio1/segment_1001.m4s'))
      serveWithSound(camera, 2)
      await judge(camera, 1)
      await judge(camera, 2)
      await stopAt(camera, endOf(camera, 2) - A_FEW_MILLISECONDS)

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(foldersOf(paths(camera))).toEqual(foldersOf([
        'session_1/index.m3u8',
        'session_1/high/index.m3u8',
        'session_1/high/high.init',
        'session_1/audio1/index.m3u8',
        'session_1/audio1/audio1.init',
        ...trackSegmentsOf(1n, 3),
        'session_1/high/index.m3u8',
        'session_1/audio1/index.m3u8',
      ]))
      expect(paths(camera)[0]).toBe('session_1/index.m3u8')
      expect(paths(camera).slice(-2).toSorted()).toEqual(['session_1/audio1/index.m3u8', 'session_1/high/index.m3u8'])

      // Each track's objects carry their own content types and durations, in the track's own order.
      const types = [
        'application/vnd.apple.mpegurl',
        'video/mp4',
        ...Array.from({ length: 3 }).fill('video/iso.segment'),
        'application/vnd.apple.mpegurl',
      ]

      expect(foldersOf(paths(camera), camera.mock.requests.map(({ headers }) => headers['content-type']))).toEqual({
        'session_1': ['application/vnd.apple.mpegurl'],
        'session_1/audio1': types,
        'session_1/high': types,
      })
      expect(foldersOf(paths(camera), camera.mock.requests.map(({ headers }) => headers['x-extinf-duration']))).toEqual({
        'session_1': [undefined],
        'session_1/audio1': [
          undefined,
          undefined,
          ...Array.from({ length: 3 }).fill('4.02000'),
          undefined,
        ],
        'session_1/high': [
          undefined,
          undefined,
          ...Array.from({ length: 3 }).fill('4.00000'),
          undefined,
        ],
      })

      // Each segment opens to its own track's samples of its fragment, and each initialization segment to the split of the recording's.
      const [video, audio] = splitInitialization(camera.recording.run!.initialization)

      for (const index of [0, 1, 2]) {
        expect(samplesIn(body(camera, `session_1/high/segment_${1001 + index}.m4s`), VIDEO.id)).toEqual(picturesOf(index).map(({ data }) => data))
        expect(samplesIn(body(camera, `session_1/audio1/segment_${1001 + index}.m4s`), SOUND.id)).toEqual(soundsOf(index).map(({ data }) => data))
      }

      expect(body(camera, 'session_1/high/high.init')).toEqual(video.initialization)
      expect(body(camera, 'session_1/audio1/audio1.init')).toEqual(audio.initialization)
      expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closingOf(ClipTrack.high, [1, 1, 1].map(initialization => ({ initialization, seconds: 4 }))))
      expect(body(camera, 'session_1/audio1/index.m3u8').toString()).toBe(closingOf(ClipTrack.audio, [1, 1, 1].map(initialization => ({
        initialization,
        seconds: SOUND_SECONDS,
      }))))
      expect(body(camera, 'session_1/audio1/index.m3u8').toString()).toContain('#EXTINF:4.020000,\nsegment_1001.m4s\n')

      // The stream line states the bit rates the served High tier states with the sensor's stated sound of 24 kbps added to its peak and its average alike.
      const multivariant = body(camera, 'session_1/index.m3u8').toString()

      expect(multivariant).toContain('\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Camera Audio",DEFAULT=YES,CHANNELS="1",URI="audio1/index.m3u8"\n')
      expect(multivariant).toContain('\n#EXT-X-STREAM-INF:BANDWIDTH=1824000,AVERAGE-BANDWIDTH=1724000,RESOLUTION=1920x1080,CODECS="avc1.4d0028,Opus",'
        + 'AUDIO="aud"\nhigh/index.m3u8\n')
      expect(await clipEvents(camera, clipID)).toEqual([
        { cmafSessionID: 1n, sequenceNumber: 1n, type: CameraBufferEventType.CMAF_SESSION_START },
        { cmafSessionID: 1n, sequenceNumber: 2n, type: CameraBufferEventType.CMAF_SESSION_STOP },
      ])

      await camera[Symbol.asyncDispose]()
      RecordingProvisioning.remove(USERNAME)

      await using moved = await clipCamera({
        answer: answers({
          'session_1/index.m3u8': [
            { status: 208 },
          ],
        }),
        sound: true,
      })

      serveWithSound(moved)
      await judge(moved, 0)

      const movedID = await startAt(moved, placeOf(moved, 0))

      await stopAt(moved, endOf(moved, 0))

      expect(movedID).toBe(1n)
      expect((await ended(moved, movedID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(paths(moved).slice(0, 2)).toEqual(['session_1/index.m3u8', 'session_2/index.m3u8'])
      expect(foldersOf(paths(moved))).toEqual(foldersOf([
        'session_1/index.m3u8',
        'session_2/index.m3u8',
        'session_2/high/index.m3u8',
        'session_2/high/high.init',
        'session_2/audio1/index.m3u8',
        'session_2/audio1/audio1.init',
        ...trackSegmentsOf(2n, 1),
        'session_2/high/index.m3u8',
        'session_2/audio1/index.m3u8',
      ]))
    })

    it('names no audio group in the multivariant playlist of a clip without sound, at version 11 with every path under its video track\'s folder', async () => {
      await using camera = await clipCamera()

      serve(camera, 2)
      await judge(camera, 0)
      await judge(camera, 1)

      const clipID = await startAt(camera, placeOf(camera, 0))

      await stopAt(camera, endOf(camera, 1))

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(paths(camera).filter(path => path !== 'session_1/index.m3u8').every(path => path.startsWith('session_1/high/'))).toBe(true)

      const multivariant = body(camera, 'session_1/index.m3u8').toString()

      expect(multivariant).toContain('#EXTM3U\n#EXT-X-VERSION:11\n')
      expect(multivariant).not.toContain('#EXT-X-MEDIA')
      expect(multivariant).not.toContain('AUDIO=')
    })

    it('numbers each track\'s segments on its own count, a fragment served with no sound run sending its video segment alone', async () => {
      await using camera = await clipCamera({ sound: true })

      serveWithSound(camera)
      serveWithSound(camera, 1, { sound: false })
      serveWithSound(camera)
      await judge(camera, 0)

      const clipID = await startAt(camera, placeOf(camera, 0))

      await judge(camera, 1)
      await judge(camera, 2)
      await stopAt(camera, endOf(camera, 2))

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(foldersOf(paths(camera).filter(path => path.includes('/segment_')))).toEqual({
        'session_1/audio1': ['session_1/audio1/segment_1001.m4s', 'session_1/audio1/segment_1002.m4s'],
        'session_1/high': segmentsOf(1n, 3),
      })
      expect(samplesIn(body(camera, 'session_1/audio1/segment_1001.m4s'), SOUND.id)).toEqual(soundsOf(0).map(({ data }) => data))
      expect(samplesIn(body(camera, 'session_1/audio1/segment_1002.m4s'), SOUND.id)).toEqual(soundsOf(2).map(({ data }) => data))
      expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closingOf(ClipTrack.high, [1, 1, 1].map(initialization => ({ initialization, seconds: 4 }))))
      expect(body(camera, 'session_1/audio1/index.m3u8').toString()).toBe(closingOf(ClipTrack.audio, [1, 1].map(initialization => ({
        initialization,
        seconds: SOUND_SECONDS,
      }))))
    })

    it('sends each track\'s later initialization segment before its first segment of a later recording a paused clip resumes on, each closing playlist '
      + 'opening its discontinuity with its own map', async () => {
      const put = vi.spyOn(IngestSession.prototype, 'put')

      await using camera = await clipCamera({ sound: true })

      serveWithSound(camera, 2)
      await judge(camera, 0)
      await judge(camera, 1)

      const clipID = await startAt(camera, placeOf(camera, 0))

      expect(await stopAt(camera, endOf(camera, 1), BufferUploadStopAction.PAUSE)).toBe(clipID)
      await answeredAt(put, 'session_1/high/segment_1002.m4s')
      await answeredAt(put, 'session_1/audio1/segment_1002.m4s')
      camera.recording.end()
      begin(camera, WALL_CLOCK + 60 * 1000, true)
      serveWithSound(camera, 2)
      await judge(camera, 0)
      await judge(camera, 1)

      expect(await startAt(camera, placeOf(camera, 0))).toBe(clipID)
      await eventually(() => expect(paths(camera)).toContain('session_1/audio1/segment_1004.m4s'))
      await stopAt(camera, endOf(camera, 1))

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(foldersOf(paths(camera).filter(path => !path.endsWith('.m3u8')))).toEqual(foldersOf([
        'session_1/high/high.init',
        'session_1/audio1/audio1.init',
        ...trackSegmentsOf(1n, 2),
        'session_1/high/high_2.init',
        'session_1/high/segment_1003.m4s',
        'session_1/audio1/audio1_2.init',
        'session_1/audio1/segment_1003.m4s',
        ...trackSegmentsOf(1n, 4).slice(6),
      ]))

      const [video, audio] = splitInitialization(camera.recording.run!.initialization)

      expect(body(camera, 'session_1/high/high_2.init')).toEqual(video.initialization)
      expect(body(camera, 'session_1/audio1/audio1_2.init')).toEqual(audio.initialization)
      expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closingOf(ClipTrack.high, [1, 1, 2, 2].map(initialization => ({ initialization, seconds: 4 }))))
      expect(body(camera, 'session_1/audio1/index.m3u8').toString()).toBe(closingOf(ClipTrack.audio, [1, 1, 2, 2].map(initialization => ({
        initialization,
        seconds: SOUND_SECONDS,
      }))))
      expect(body(camera, 'session_1/audio1/index.m3u8').toString())
        .toContain(`segment_1002.m4s\n#EXT-X-DISCONTINUITY\n#EXT-X-KEY:${keyAttributes(contentKeyOf(CAMERA_KEY))}\n#EXT-X-MAP:URI="audio1_2.init"\n`)
    })

    it('keeps a fragment held, and unreported to its reader, until every track\'s segment of it is answered, a repeat of its sound\'s among them', async () => {
      const put = vi.spyOn(IngestSession.prototype, 'put')
      const refusal = deferred()

      await using camera = await clipCamera({
        answer: answers({
          'session_1/audio1/segment_1001.m4s': [
            { status: 503, until: refusal.promise },
          ],
        }),
        sound: true,
      })

      serveWithSound(camera)
      await judge(camera, 0)

      const clipID = await startAt(camera, placeOf(camera, 0))

      await eventually(() => expect(paths(camera)).toContain('session_1/audio1/segment_1001.m4s'))

      // Verdicts through the fourth fragment pass the first, which the release rule's floor then leaves to its reader alone, while its sound's segment
      // waits on its answer, a refusal that comes once the video track has sent its own and then on its repeat a second on.
      for (const index of [1, 2, 3]) {
        serveWithSound(camera)
        await judge(camera, index)
      }

      await answeredAt(put, 'session_1/high/segment_1004.m4s')

      expect(paths(camera).filter(path => path === 'session_1/audio1/segment_1001.m4s')).toHaveLength(1)
      expect(held(camera.recording)).toEqual([true, true, true, true])
      refusal.resolve()
      await eventually(() => expect(paths(camera).filter(path => path === 'session_1/audio1/segment_1001.m4s')).toHaveLength(2))
      await eventually(() => expect(held(camera.recording)[0]).toBe(false))
      await stopAt(camera, endOf(camera, 3))

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(foldersOf(paths(camera).filter(path => path.includes('/segment_')))).toEqual(foldersOf([
        'session_1/high/segment_1001.m4s',
        'session_1/audio1/segment_1001.m4s',
        ...trackSegmentsOf(1n, 4).slice(1),
      ]))
    })

    it('seals every initialization segment and media segment of each track under the content key, none reading as its plaintext', async () => {
      await using camera = await clipCamera({ sound: true })

      serveWithSound(camera, 2)
      await judge(camera, 0)
      await judge(camera, 1)

      const clipID = await startAt(camera, placeOf(camera, 0))

      await stopAt(camera, endOf(camera, 1))

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)

      const sealed = paths(camera).filter(path => !path.endsWith('.m3u8'))

      expect(foldersOf(sealed)).toEqual(foldersOf([
        'session_1/high/high.init',
        'session_1/audio1/audio1.init',
        ...trackSegmentsOf(1n, 2),
      ]))

      for (const path of sealed) {
        const plaintext = body(camera, path)

        expect(sent(camera, path)).toHaveLength(plaintext.length + 32)
        expect(sent(camera, path).subarray(16, -16)).not.toEqual(plaintext)
      }
    })

    it('sends the video segments alone under its video track of a clip whose first recording holds no sound, resumed on a later recording with sound', async () => {
      const put = vi.spyOn(IngestSession.prototype, 'put')

      await using camera = await clipCamera()

      serve(camera, 2)
      await judge(camera, 0)
      await judge(camera, 1)

      const clipID = await startAt(camera, placeOf(camera, 0))

      expect(await stopAt(camera, endOf(camera, 1), BufferUploadStopAction.PAUSE)).toBe(clipID)
      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1002.m4s'))
      await lastAnswered(put)
      camera.recording.end()
      begin(camera, WALL_CLOCK + 60 * 1000, true)
      serveWithSound(camera, 2)
      await judge(camera, 0)
      await judge(camera, 1)

      expect(await startAt(camera, placeOf(camera, 0))).toBe(clipID)
      await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1004.m4s'))
      await stopAt(camera, endOf(camera, 1))

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(paths(camera).filter(path => path.includes('audio1'))).toEqual([])
      expect(paths(camera).filter(path => !path.endsWith('.m3u8'))).toEqual([
        'session_1/high/high.init',
        ...segmentsOf(1n, 2),
        'session_1/high/high_2.init',
        ...segmentsOf(1n, 4).slice(2),
      ])
      expect(body(camera, 'session_1/high/high_2.init')).toEqual(splitInitialization(camera.recording.run!.initialization)[0].initialization)
      expect(samplesIn(body(camera, 'session_1/high/segment_1003.m4s'), VIDEO.id)).toEqual(picturesOf(0).map(({ data }) => data))
      expect(samplesIn(body(camera, 'session_1/high/segment_1004.m4s'), VIDEO.id)).toEqual(picturesOf(1).map(({ data }) => data))
      expect(body(camera, 'session_1/index.m3u8').toString()).not.toContain('#EXT-X-MEDIA')
    })

    it('spends each track\'s repeats from a budget of its own, the multivariant playlist\'s from the video track\'s', async () => {
      const put = vi.spyOn(IngestSession.prototype, 'put')
      const videoRefused = deferred()
      const soundRefused = deferred()

      await using within = await clipCamera({
        answer: answers({
          'session_1/audio1/segment_1002.m4s': [
            { status: 503, until: soundRefused.promise },
            { status: 503 },
          ],
          'session_1/high/segment_1001.m4s': [
            { status: 503, until: videoRefused.promise },
            { status: 503 },
          ],
        }),
        sound: true,
      })

      serveWithSound(within)
      await judge(within, 0)

      const first = await startAt(within, placeOf(within, 0))

      // Each track's refusals come while the other track has nothing in flight, which spends that track's repeats alone: the video track's at the first
      // fragment once the sound has sent its segment of it, and the sound's at the second once the video has sent its segment of it.
      await answeredAt(put, 'session_1/audio1/segment_1001.m4s')
      videoRefused.resolve()
      await eventually(() => expect(paths(within).filter(path => path === 'session_1/high/segment_1001.m4s')).toHaveLength(3))
      serveWithSound(within)
      await judge(within, 1)
      await answeredAt(put, 'session_1/high/segment_1002.m4s')
      soundRefused.resolve()
      await stopAt(within, endOf(within, 1))

      expect(await ended(within, first)).toMatchObject({ type: CameraBufferEventType.CMAF_SESSION_STOP })

      for (const path of ['session_1/high/segment_1001.m4s', 'session_1/audio1/segment_1002.m4s']) {
        expect(paths(within).filter(sentPath => sentPath === path)).toHaveLength(3)
      }

      expect(paths(within).slice(-2).toSorted()).toEqual(['session_1/audio1/index.m3u8', 'session_1/high/index.m3u8'])

      await within[Symbol.asyncDispose]()
      RecordingProvisioning.remove(USERNAME)

      await using spent = await clipCamera({
        answer: answers({
          'session_1/high/segment_1001.m4s': [
            { status: 503 },
            { status: 503 },
          ],
          'session_1/index.m3u8': [
            { status: 503 },
          ],
        }),
        sound: true,
      })

      serveWithSound(spent)
      await judge(spent, 0)

      const second = await startAt(spent, placeOf(spent, 0))

      expect(await ended(spent, second)).toMatchObject({ cmafError: CMAFError.HTTP_SERVICE_UNAVAILABLE, type: CameraBufferEventType.CMAF_ERROR })
      expect(paths(spent).filter(path => path === 'session_1/high/segment_1001.m4s')).toHaveLength(2)
    })

    it('sends a clip with sound whose every fragment is served with no sound run its audio track\'s opening playlist and initialization segment, no audio '
      + 'segment, and a closing audio playlist listing none', async () => {
      await using camera = await clipCamera({ sound: true })

      serveWithSound(camera, 2, { sound: false })
      await judge(camera, 0)
      await judge(camera, 1)

      const clipID = await startAt(camera, placeOf(camera, 0))

      await stopAt(camera, endOf(camera, 1))

      expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(foldersOf(paths(camera))).toEqual(foldersOf([
        'session_1/index.m3u8',
        'session_1/high/index.m3u8',
        'session_1/high/high.init',
        'session_1/audio1/index.m3u8',
        'session_1/audio1/audio1.init',
        ...segmentsOf(1n, 2),
        'session_1/high/index.m3u8',
        'session_1/audio1/index.m3u8',
      ]))
      expect(body(camera, 'session_1/audio1/index.m3u8').toString()).toBe(closingOf(ClipTrack.audio, []))
      expect(body(camera, 'session_1/index.m3u8').toString()).toContain('\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Camera Audio",DEFAULT=YES,CHANNELS="1",'
        + 'URI="audio1/index.m3u8"\n')
    })

    describe('a clip\'s video levels', () => {
      // A camera that records its High tier, served, and its Medium tier as a level.
      const HIGH_AND_MEDIUM = recordedOf([
        [1, CameraVideoQuality.HIGH],
        [2, CameraVideoQuality.MEDIUM],
      ])

      // A Medium level's track, 1280x720 at HEVC level 3.1.
      const MEDIUM_TRACK = levelTrack(1280, 720)

      // A clip a hub's Start opens at the camera's first fragment, judged first, and its Stop finalizes at the end of the fragment given, each fragment
      // through it judged after the Start.
      async function clipThrough(camera: ClipCamera, last: number): Promise<bigint> {
        await judge(camera, 0)

        const clipID = await startAt(camera, placeOf(camera, 0))

        for (let index = 1; index <= last; index++) {
          await judge(camera, index)
        }

        await stopAt(camera, endOf(camera, last))

        return clipID
      }

      it('lists the served tier\'s track first and each level after it from Highest to Low whatever the tiers\' identifiers, then the audio track, each '
        + 'stream line in that order and each track sending its own objects in order', async () => {
        await using camera = await clipCamera({
          recorded: recordedOf([
            [1, CameraVideoQuality.LOW],
            [2, CameraVideoQuality.MEDIUM],
            [3, CameraVideoQuality.HIGH],
          ], 3),
          sound: true,
        })

        serveWithSound(camera)
        openLevel(camera, 1, levelTrack(640, 360, 63))
        openLevel(camera, 2, MEDIUM_TRACK)
        serveLevel(camera, 1, { decodeTime: 0n, hangsFrom: 0 })
        serveLevel(camera, 2, { decodeTime: 0n, hangsFrom: 0 })

        const clipID = await clipThrough(camera, 0)

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(foldersOf(paths(camera))).toEqual(foldersOf([
          'session_1/index.m3u8',
          ...['high', 'mid', 'low', 'audio1'].flatMap(track => [`session_1/${track}/index.m3u8`, `session_1/${track}/${track}.init`]),
          ...['high', 'mid', 'low', 'audio1'].map(track => `session_1/${track}/segment_1001.m4s`),
          ...['high', 'mid', 'low', 'audio1'].map(track => `session_1/${track}/index.m3u8`),
        ]))
        expect(body(camera, 'session_1/index.m3u8').toString().split('\n').filter(line => line.endsWith('/index.m3u8'))).toEqual([
          'high/index.m3u8',
          'mid/index.m3u8',
          'low/index.m3u8',
        ])
      })

      it('sends a level\'s own segments and initialization segment under its own track, its pictures and the served tier\'s both on track 1', async () => {
        await using camera = await clipCamera({ recorded: HIGH_AND_MEDIUM })

        serve(camera, 2)
        openLevel(camera, 2, MEDIUM_TRACK)

        const levels = [0, 1].map(index => serveLevel(camera, 2, { decodeTime: BigInt(index) * FRAGMENT_TICKS, hangsFrom: index }))
        const clipID = await clipThrough(camera, 1)

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(segmentsOf(1n, 2).map(path => body(camera, path))).toEqual(camera.served)

        for (const [index, { bytes, pictures }] of levels.entries()) {
          const segment = body(camera, `session_1/mid/segment_${1001 + index}.m4s`)

          expect(segment).toEqual(bytes)
          expect(samplesIn(segment, 1)).toEqual(pictures.map(({ data }) => data))
          expect(segment).not.toEqual(camera.served[index])
        }

        expect(body(camera, 'session_1/mid/mid.init')).toEqual(camera.recording.levels.get(2)![0].initialization)
        expect(body(camera, 'session_1/high/high.init')).toEqual(camera.recording.run!.initialization)
      })

      it('states each video track\'s own picture size and codecs on its stream line, the sound\'s codec on the first alone, and the bit rates its tier '
        + 'states with the sound\'s added', async () => {
        await using camera = await clipCamera({
          recorded: recordedOf([
            [1, CameraVideoQuality.HIGH],
            [2, CameraVideoQuality.MEDIUM],
            [3, CameraVideoQuality.LOW],
          ]),
          sound: true,
        })

        begin(camera, WALL_CLOCK, true, levelTrack(1920, 1080, 120))
        serveWithSound(camera)
        openLevel(camera, 2, MEDIUM_TRACK)
        openLevel(camera, 3, levelTrack(640, 360, 63))
        serveLevel(camera, 2, { decodeTime: 0n, hangsFrom: 0 })
        serveLevel(camera, 3, { decodeTime: 0n, hangsFrom: 0 })

        const clipID = await clipThrough(camera, 0)

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(body(camera, 'session_1/index.m3u8').toString().split('\n').slice(6)).toEqual([
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Camera Audio",DEFAULT=YES,CHANNELS="1",URI="audio1/index.m3u8"',
          '#EXT-X-STREAM-INF:BANDWIDTH=1824000,AVERAGE-BANDWIDTH=1724000,RESOLUTION=1920x1080,CODECS="hvc1.1.6.L120.90,Opus",AUDIO="aud"',
          'high/index.m3u8',
          '#EXT-X-STREAM-INF:BANDWIDTH=824000,AVERAGE-BANDWIDTH=792000,RESOLUTION=1280x720,CODECS="hvc1.1.6.L93.90",AUDIO="aud"',
          'mid/index.m3u8',
          '#EXT-X-STREAM-INF:BANDWIDTH=214000,AVERAGE-BANDWIDTH=204000,RESOLUTION=640x360,CODECS="hvc1.1.6.L63.90",AUDIO="aud"',
          'low/index.m3u8',
          '',
        ])
      })

      it('names the served track by its tier\'s quality, mid for a camera that records its Medium and Low tiers, and lists it first', async () => {
        await using camera = await clipCamera({
          recorded: recordedOf([
            [2, CameraVideoQuality.MEDIUM],
            [3, CameraVideoQuality.LOW],
          ]),
        })

        serve(camera)
        openLevel(camera, 3, levelTrack(640, 360, 63))
        serveLevel(camera, 3, { decodeTime: 0n, hangsFrom: 0 })

        const clipID = await clipThrough(camera, 0)

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(foldersOf(paths(camera))).toEqual(foldersOf([
          'session_1/index.m3u8',
          'session_1/mid/index.m3u8',
          'session_1/mid/mid.init',
          'session_1/low/index.m3u8',
          'session_1/low/low.init',
          'session_1/mid/segment_1001.m4s',
          'session_1/low/segment_1001.m4s',
          'session_1/mid/index.m3u8',
          'session_1/low/index.m3u8',
        ]))
        expect(body(camera, 'session_1/index.m3u8').toString().split('\n').filter(line => line.endsWith('/index.m3u8'))).toEqual([
          'mid/index.m3u8',
          'low/index.m3u8',
        ])
        expect(body(camera, 'session_1/mid/segment_1001.m4s')).toEqual(camera.served[0])
        expect(body(camera, 'session_1/mid/mid.init')).toEqual(camera.recording.run!.initialization)
        expect(body(camera, 'session_1/index.m3u8').toString()).toContain('\n#EXT-X-STREAM-INF:BANDWIDTH=800000,AVERAGE-BANDWIDTH=768000,RESOLUTION=1920x1080,'
          + 'CODECS="avc1.4d0028"\nmid/index.m3u8\n')
      })

      it('numbers a level\'s segments on its own count from 1001 and lists each with its own length, for a level that begins a fragment late and whose '
        + 'keyframes fall apart from the served tier\'s', async () => {
        await using camera = await clipCamera({ recorded: HIGH_AND_MEDIUM })

        // The level's run opens after the first served fragment, none of its pictures in it, and its fragments of 3, 3 and 2.5 seconds begin at 4.7 seconds,
        // two of them hanging from the second served fragment and one from the third.
        serve(camera)
        openLevel(camera, 2, MEDIUM_TRACK)
        serve(camera, 2)

        const levels = [
          serveLevel(camera, 2, {
            decodeTime: 423000n,
            hangsFrom: 1,
            seconds: [1, 1, 1],
          }),
          serveLevel(camera, 2, {
            decodeTime: 693000n,
            hangsFrom: 1,
            seconds: [1, 1, 1],
          }),
          serveLevel(camera, 2, {
            decodeTime: 963000n,
            hangsFrom: 2,
            seconds: [1, 1, 0.5],
          }),
        ]
        const clipID = await clipThrough(camera, 2)

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(foldersOf(paths(camera).filter(path => path.includes('/segment_')))).toEqual({
          'session_1/high': segmentsOf(1n, 3),
          'session_1/mid': ['session_1/mid/segment_1001.m4s', 'session_1/mid/segment_1002.m4s', 'session_1/mid/segment_1003.m4s'],
        })
        expect([1001, 1002, 1003].map(number => body(camera, `session_1/mid/segment_${number}.m4s`))).toEqual(levels.map(({ bytes }) => bytes))
        expect(camera.mock.requests.filter(({ path }) => path.includes('/mid/segment_')).map(({ headers }) => headers['x-extinf-duration']))
          .toEqual(['3.00000', '3.00000', '2.50000'])
        expect(body(camera, 'session_1/mid/index.m3u8').toString()).toBe(closingOf(ClipTrack.mid, [3, 3, 2.5].map(seconds => ({ initialization: 1, seconds }))))
        expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(3))
      })

      it('lists in a level\'s closing playlist the segments it sent before its run ended, the other tracks running on and finalizing', async () => {
        await using camera = await clipCamera({ recorded: HIGH_AND_MEDIUM })

        serve(camera)
        openLevel(camera, 2, MEDIUM_TRACK)
        serveLevel(camera, 2, { decodeTime: 0n, hangsFrom: 0 })
        await judge(camera, 0)

        const clipID = await startAt(camera, placeOf(camera, 0))

        // The level's run is open as the clip's tracks are made, and ends after its fragment of the second served fragment.
        await eventually(() => expect(paths(camera)).toContain('session_1/mid/mid.init'))
        serve(camera)
        serveLevel(camera, 2, { decodeTime: FRAGMENT_TICKS, hangsFrom: 1 })
        endLevel(camera, 2)
        serve(camera, 2)

        for (const index of [1, 2, 3]) {
          await judge(camera, index)
        }

        await stopAt(camera, endOf(camera, 3))

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(segmentsOf(1n, 4).map(path => body(camera, path))).toEqual(camera.served)
        expect(paths(camera).filter(path => path.startsWith('session_1/mid/segment_'))).toEqual(['session_1/mid/segment_1001.m4s', 'session_1/mid/segment_1002.m4s'])
        expect(body(camera, 'session_1/mid/index.m3u8').toString()).toBe(closingOf(ClipTrack.mid, [4, 4].map(seconds => ({ initialization: 1, seconds }))))
        expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(4))
      })

      it('holds a fragment, unreported to its reader, until its level\'s segment arrives late and is answered, and reports one settled for the level '
        + 'with no segment of it once its served segment is answered', async () => {
        const put = vi.spyOn(IngestSession.prototype, 'put')

        await using camera = await clipCamera({ recorded: HIGH_AND_MEDIUM })

        serve(camera)
        openLevel(camera, 2, MEDIUM_TRACK)
        await judge(camera, 0)

        const clipID = await startAt(camera, placeOf(camera, 0))

        await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1001.m4s'))

        // Verdicts through the fourth fragment pass the first, which the release rule's floor then leaves to its reader alone.
        for (const index of [1, 2, 3]) {
          serve(camera)
          await judge(camera, index)
        }

        await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1004.m4s'))
        await lastAnswered(put)

        expect(held(camera.recording)).toEqual([true, true, true, true])
        expect(paths(camera)).not.toContain('session_1/mid/segment_1001.m4s')

        // The level's fragment of the first served fragment lasts eight seconds, which reaches through the second and settles it too, though no level
        // fragment hangs from it.
        serveLevel(camera, 2, {
          decodeTime: 0n,
          hangsFrom: 0,
          seconds: [1, 1, 1, 1, 1, 1, 1, 1],
        })
        await eventually(() => expect(held(camera.recording).slice(0, 2)).toEqual([false, false]))

        expect(foldersOf(paths(camera).filter(path => path.includes('/segment_')))).toEqual({
          'session_1/high': segmentsOf(1n, 4),
          'session_1/mid': ['session_1/mid/segment_1001.m4s'],
        })

        endLevel(camera, 2)
        await stopAt(camera, endOf(camera, 3))

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(paths(camera).filter(path => path.startsWith('session_1/mid/segment_'))).toEqual(['session_1/mid/segment_1001.m4s'])
      })

      it('sends the segments a level owes when its run ends and finalizes, its end settling every fragment after them', async () => {
        await using camera = await clipCamera({ recorded: HIGH_AND_MEDIUM })

        serve(camera)
        openLevel(camera, 2, MEDIUM_TRACK)

        const levels = [
          serveLevel(camera, 2, { decodeTime: 0n, hangsFrom: 0 }),
        ]

        await judge(camera, 0)

        const clipID = await startAt(camera, placeOf(camera, 0))

        // The level's run is open as the clip's tracks are made, and ends with its fragment of the second served fragment owed, its end settling every
        // fragment after it.
        await eventually(() => expect(paths(camera)).toContain('session_1/mid/mid.init'))
        serve(camera)
        levels.push(serveLevel(camera, 2, { decodeTime: FRAGMENT_TICKS, hangsFrom: 1 }))
        endLevel(camera, 2)
        serve(camera)
        await judge(camera, 1)
        await judge(camera, 2)
        await stopAt(camera, endOf(camera, 2))

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect([1001, 1002].map(number => body(camera, `session_1/mid/segment_${number}.m4s`))).toEqual(levels.map(({ bytes }) => bytes))
        expect(body(camera, 'session_1/mid/index.m3u8').toString()).toBe(closingOf(ClipTrack.mid, [4, 4].map(seconds => ({ initialization: 1, seconds }))))
        expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(3))
      })

      it('lists as a gap of its own seconds a level\'s segment of a fragment the ceiling releases before that segment goes, the level going on and the clip '
        + 'finalizing', async () => {
        await using camera = await clipCamera({ recorded: HIGH_AND_MEDIUM })

        serve(camera)
        openLevel(camera, 2, MEDIUM_TRACK)
        serveLevel(camera, 2, { decodeTime: 0n, hangsFrom: 0 })
        await judge(camera, 0)

        const clipID = await startAt(camera, placeOf(camera, 0))

        for (const index of [1, 2]) {
          serve(camera)
          await judge(camera, index)
        }

        // The level's lane waits at the second fragment, its level fragment not yet arrived, while the first leaves the clip. That fragment, its pictures
        // three seconds long against the served fragment's four, then arrives and the ceiling takes the lowest fragment held, the second, in the same turn,
        // before the level's segment of it goes.
        await eventually(() => expect(held(camera.recording)[0]).toBe(false))
        serveLevel(camera, 2, {
          decodeTime: FRAGMENT_TICKS,
          hangsFrom: 1,
          seconds: [1, 1, 1],
        })
        camera.recording.releaseOldest()

        const third = serveLevel(camera, 2, { decodeTime: 2n * FRAGMENT_TICKS, hangsFrom: 2 })

        expect(held(camera.recording)).toEqual([false, false, true])
        expect(levelBytesOf(camera, 2).map(bytes => bytes !== undefined)).toEqual([false, false, true])

        await stopAt(camera, endOf(camera, 2))

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(foldersOf(paths(camera).filter(path => path.includes('/segment_')))).toEqual({
          'session_1/high': segmentsOf(1n, 3),
          'session_1/mid': ['session_1/mid/segment_1001.m4s', 'session_1/mid/segment_1003.m4s'],
        })
        expect(body(camera, 'session_1/mid/segment_1003.m4s')).toEqual(third.bytes)
        expect(body(camera, 'session_1/mid/index.m3u8').toString()).toBe(closingOf(ClipTrack.mid, [
          { initialization: 1, seconds: 4 },
          { gap: true, initialization: 1, seconds: 3 },
          { initialization: 1, seconds: 4 },
        ]))
        expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(3))
      })

      it('keeps with no bytes a level\'s fragment that arrives after the ceiling released its served fragment, lists it as a gap and sends the level\'s later '
        + 'segment', async () => {
        await using camera = await clipCamera({
          answer: answers({
            'session_1/high/segment_1002.m4s': [
              { delay: 1000, status: 201 },
            ],
          }),
          recorded: HIGH_AND_MEDIUM,
        })

        serve(camera)
        openLevel(camera, 2, MEDIUM_TRACK)
        serveLevel(camera, 2, { decodeTime: 0n, hangsFrom: 0 })
        await judge(camera, 0)

        const clipID = await startAt(camera, placeOf(camera, 0))

        for (const index of [1, 2]) {
          serve(camera)
          await judge(camera, index)
        }

        // The ceiling takes the second fragment while its served segment is in flight, before the level's fragment of it arrives, which the served recording
        // then keeps as a record with no bytes.
        await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1002.m4s'))
        camera.recording.releaseOldest()
        serveLevel(camera, 2, { decodeTime: FRAGMENT_TICKS, hangsFrom: 1 })

        const third = serveLevel(camera, 2, { decodeTime: 2n * FRAGMENT_TICKS, hangsFrom: 2 })

        expect(levelBytesOf(camera, 2).map(bytes => bytes !== undefined)).toEqual([false, false, true])

        await stopAt(camera, endOf(camera, 2))

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(paths(camera).filter(path => path.startsWith('session_1/mid/segment_'))).toEqual(['session_1/mid/segment_1001.m4s', 'session_1/mid/segment_1003.m4s'])
        expect(body(camera, 'session_1/mid/segment_1003.m4s')).toEqual(third.bytes)
        expect(body(camera, 'session_1/mid/index.m3u8').toString()).toBe(closingOf(ClipTrack.mid, [
          { initialization: 1, seconds: 4 },
          { gap: true, initialization: 1, seconds: 4 },
          { initialization: 1, seconds: 4 },
        ]))
        expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(3))
      })

      it('sends once and lists once a level\'s segment in flight when the ceiling releases its fragment and a Stop lands, no closing playlist going before '
        + 'its answer, and sends the level\'s segment of the next fragment after it', async () => {
        const put = vi.spyOn(IngestSession.prototype, 'put')
        const midHeld = deferred()

        await using camera = await clipCamera({
          answer: answers({
            'session_1/mid/segment_1002.m4s': [
              { status: 201, until: midHeld.promise },
            ],
          }),
          recorded: HIGH_AND_MEDIUM,
        })

        serve(camera)
        openLevel(camera, 2, MEDIUM_TRACK)
        serveLevel(camera, 2, { decodeTime: 0n, hangsFrom: 0 })
        serve(camera)

        const second = serveLevel(camera, 2, { decodeTime: FRAGMENT_TICKS, hangsFrom: 1 })

        serve(camera)

        const third = serveLevel(camera, 2, { decodeTime: 2n * FRAGMENT_TICKS, hangsFrom: 2 })

        await judge(camera, 0)

        const clipID = await startAt(camera, placeOf(camera, 0))

        await judge(camera, 1)
        await judge(camera, 2)

        // The level's segment of the second fragment waits on its answer while the ceiling releases through that fragment and a Stop lands at the third's
        // end.
        await eventually(() => expect(paths(camera)).toContain('session_1/mid/segment_1002.m4s'))
        await answeredAt(put, 'session_1/high/segment_1003.m4s')

        while (held(camera.recording)[1]) {
          camera.recording.releaseOldest()
        }

        camera.recording.reconcile()
        await stopAt(camera, endOf(camera, 2))
        await settle()

        const before = put.mock.calls.map(([path]) => path)

        midHeld.resolve()

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect([
          before.filter(path => path.endsWith('index.m3u8')).toSorted(),
          paths(camera).filter(path => path.startsWith('session_1/mid/segment_')),
          body(camera, 'session_1/mid/segment_1002.m4s').equals(second.bytes),
          body(camera, 'session_1/mid/segment_1003.m4s').equals(third.bytes),
          body(camera, 'session_1/mid/index.m3u8').toString(),
          body(camera, 'session_1/high/index.m3u8').toString(),
        ]).toEqual([
          ['session_1/high/index.m3u8', 'session_1/index.m3u8', 'session_1/mid/index.m3u8'],
          ['session_1/mid/segment_1001.m4s', 'session_1/mid/segment_1002.m4s', 'session_1/mid/segment_1003.m4s'],
          true,
          true,
          closingOf(ClipTrack.mid, [4, 4, 4].map(seconds => ({ initialization: 1, seconds }))),
          closing(3),
        ])
      })

      it('sends once the first of two level fragments of one served fragment in flight when the ceiling releases that fragment, lists the second as a gap '
        + 'of its own seconds, and sends the next fragment\'s segment under the number after', async () => {
        const put = vi.spyOn(IngestSession.prototype, 'put')
        const midHeld = deferred()

        await using camera = await clipCamera({
          answer: answers({
            'session_1/mid/segment_1002.m4s': [
              { status: 201, until: midHeld.promise },
            ],
          }),
          recorded: HIGH_AND_MEDIUM,
        })

        // The level's fragments of the second served fragment last two seconds and one.
        serve(camera)
        openLevel(camera, 2, MEDIUM_TRACK)
        serveLevel(camera, 2, { decodeTime: 0n, hangsFrom: 0 })
        serve(camera)

        const first = serveLevel(camera, 2, {
          decodeTime: FRAGMENT_TICKS,
          hangsFrom: 1,
          seconds: [1, 1],
        })

        serveLevel(camera, 2, {
          decodeTime: FRAGMENT_TICKS + 180000n,
          hangsFrom: 1,
          seconds: [1],
        })
        serve(camera)

        const third = serveLevel(camera, 2, { decodeTime: 2n * FRAGMENT_TICKS, hangsFrom: 2 })

        await judge(camera, 0)

        const clipID = await startAt(camera, placeOf(camera, 0))

        await judge(camera, 1)
        await judge(camera, 2)
        await eventually(() => expect(paths(camera)).toContain('session_1/mid/segment_1002.m4s'))
        await answeredAt(put, 'session_1/high/segment_1003.m4s')

        while (held(camera.recording)[1]) {
          camera.recording.releaseOldest()
        }

        camera.recording.reconcile()
        await stopAt(camera, endOf(camera, 2))
        await settle()
        midHeld.resolve()

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect([
          paths(camera).filter(path => path.startsWith('session_1/mid/segment_')),
          body(camera, 'session_1/mid/segment_1002.m4s').equals(first.bytes),
          body(camera, 'session_1/mid/segment_1004.m4s').equals(third.bytes),
          body(camera, 'session_1/mid/index.m3u8').toString(),
        ]).toEqual([
          ['session_1/mid/segment_1001.m4s', 'session_1/mid/segment_1002.m4s', 'session_1/mid/segment_1004.m4s'],
          true,
          true,
          closingOf(ClipTrack.mid, [
            { initialization: 1, seconds: 4 },
            { initialization: 1, seconds: 2 },
            { gap: true, initialization: 1, seconds: 1 },
            { initialization: 1, seconds: 4 },
          ]),
        ])
      })

      it('repeats under its own number and lists once, with no gap, a level\'s segment whose fragment the ceiling releases during its repeat delay after a 503',
        async () => {
          const put = vi.spyOn(IngestSession.prototype, 'put')
          const highDone = deferred()

          await using camera = await clipCamera({
            answer: answers({
              'session_1/mid/segment_1002.m4s': [
                { status: 503, until: highDone.promise },
                { status: 201 },
              ],
            }),
            recorded: HIGH_AND_MEDIUM,
          })

          serve(camera)
          openLevel(camera, 2, MEDIUM_TRACK)
          serveLevel(camera, 2, { decodeTime: 0n, hangsFrom: 0 })
          serve(camera)

          const second = serveLevel(camera, 2, { decodeTime: FRAGMENT_TICKS, hangsFrom: 1 })

          serve(camera)

          const third = serveLevel(camera, 2, { decodeTime: 2n * FRAGMENT_TICKS, hangsFrom: 2 })

          await judge(camera, 0)

          const clipID = await startAt(camera, placeOf(camera, 0))

          await judge(camera, 1)
          await judge(camera, 2)

          // The level's segment of the second fragment is answered 503 once the served track has sent every segment, and the ceiling releases its fragment
          // during the repeat delay that follows.
          await answeredAt(put, 'session_1/high/segment_1003.m4s')
          highDone.resolve()
          await answeredAt(put, 'session_1/mid/segment_1002.m4s')

          while (held(camera.recording)[1]) {
            camera.recording.releaseOldest()
          }

          camera.recording.reconcile()
          await settle()
          await stopAt(camera, endOf(camera, 2))

          expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
          expect([
            paths(camera).filter(path => path.startsWith('session_1/mid/segment_')),
            body(camera, 'session_1/mid/segment_1002.m4s').equals(second.bytes),
            body(camera, 'session_1/mid/segment_1003.m4s').equals(third.bytes),
            body(camera, 'session_1/mid/index.m3u8').toString(),
          ]).toEqual([
            [
              'session_1/mid/segment_1001.m4s',
              'session_1/mid/segment_1002.m4s',
              'session_1/mid/segment_1002.m4s',
              'session_1/mid/segment_1003.m4s',
            ],
            true,
            true,
            closingOf(ClipTrack.mid, [4, 4, 4].map(seconds => ({ initialization: 1, seconds }))),
          ])
        })

      it('sends a level\'s later segments after the ceiling releases a fragment the level already sent its segment of, listing no gap', async () => {
        const put = vi.spyOn(IngestSession.prototype, 'put')
        const highHeld = deferred()

        await using camera = await clipCamera({
          answer: answers({
            'session_1/high/segment_1001.m4s': [
              { status: 201, until: highHeld.promise },
            ],
          }),
          recorded: HIGH_AND_MEDIUM,
        })

        serve(camera)
        openLevel(camera, 2, MEDIUM_TRACK)
        serveLevel(camera, 2, { decodeTime: 0n, hangsFrom: 0 })
        serve(camera)
        serveLevel(camera, 2, { decodeTime: FRAGMENT_TICKS, hangsFrom: 1 })
        serve(camera)
        await judge(camera, 0)

        const clipID = await startAt(camera, placeOf(camera, 0))

        await judge(camera, 1)
        await judge(camera, 2)

        // The level sends its segments of the first two fragments while the served track's first waits, and the ceiling then takes the first fragment,
        // which the clip still holds.
        await answeredAt(put, 'session_1/mid/segment_1002.m4s')

        expect(held(camera.recording)[0]).toBe(true)
        camera.recording.releaseOldest()
        expect(held(camera.recording)).toEqual([false, true, true])

        const third = serveLevel(camera, 2, { decodeTime: 2n * FRAGMENT_TICKS, hangsFrom: 2 })

        highHeld.resolve()
        await stopAt(camera, endOf(camera, 2))

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect([
          paths(camera).filter(path => path.startsWith('session_1/mid/segment_')),
          body(camera, 'session_1/mid/segment_1003.m4s').equals(third.bytes),
          levelBytesOf(camera, 2).map(bytes => bytes !== undefined),
          body(camera, 'session_1/mid/index.m3u8').toString(),
          body(camera, 'session_1/high/index.m3u8').toString(),
        ]).toEqual([
          ['session_1/mid/segment_1001.m4s', 'session_1/mid/segment_1002.m4s', 'session_1/mid/segment_1003.m4s'],
          true,
          [false, true, true],
          closingOf(ClipTrack.mid, [4, 4, 4].map(seconds => ({ initialization: 1, seconds }))),
          closing(3),
        ])
      })

      it('lists two gaps, each of its own seconds, for two lost level fragments of one served fragment, and sends the level\'s segment of the next fragment '
        + 'under the number after them', async () => {
        await using camera = await clipCamera({ recorded: HIGH_AND_MEDIUM })

        serve(camera)
        openLevel(camera, 2, MEDIUM_TRACK)
        serveLevel(camera, 2, { decodeTime: 0n, hangsFrom: 0 })
        await judge(camera, 0)

        const clipID = await startAt(camera, placeOf(camera, 0))

        for (const index of [1, 2]) {
          serve(camera)
          await judge(camera, index)
        }

        // The level's fragments of the second served fragment, three seconds and one, arrive and the ceiling takes that fragment in the same turn.
        await eventually(() => expect(held(camera.recording)[0]).toBe(false))
        serveLevel(camera, 2, {
          decodeTime: FRAGMENT_TICKS,
          hangsFrom: 1,
          seconds: [1, 1, 1],
        })
        serveLevel(camera, 2, {
          decodeTime: FRAGMENT_TICKS + 270000n,
          hangsFrom: 1,
          seconds: [1],
        })
        camera.recording.releaseOldest()

        const third = serveLevel(camera, 2, { decodeTime: 2n * FRAGMENT_TICKS, hangsFrom: 2 })

        expect(levelBytesOf(camera, 2).map(bytes => bytes !== undefined)).toEqual([false, false, false, true])

        await stopAt(camera, endOf(camera, 2))

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect([
          paths(camera).filter(path => path.startsWith('session_1/mid/segment_')),
          body(camera, 'session_1/mid/segment_1004.m4s').equals(third.bytes),
          body(camera, 'session_1/mid/index.m3u8').toString(),
        ]).toEqual([
          ['session_1/mid/segment_1001.m4s', 'session_1/mid/segment_1004.m4s'],
          true,
          closingOf(ClipTrack.mid, [
            { initialization: 1, seconds: 4 },
            { gap: true, initialization: 1, seconds: 3 },
            { gap: true, initialization: 1, seconds: 1 },
            { initialization: 1, seconds: 4 },
          ]),
        ])
      })

      it('lists only gaps for a level whose every fragment of the clip arrived after the ceiling took its served fragment, its closing playlist ending on a '
        + 'gap, and finalizes the clip', async () => {
        await using camera = await clipCamera({ recorded: HIGH_AND_MEDIUM })

        serve(camera)
        openLevel(camera, 2, MEDIUM_TRACK)
        await judge(camera, 0)

        const clipID = await startAt(camera, placeOf(camera, 0))

        // Each served fragment goes out and the ceiling takes it before the level's fragments of it arrive, the second arrival the level's last of the clip,
        // after which its run ends.
        await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1001.m4s'))
        camera.recording.releaseOldest()
        serveLevel(camera, 2, {
          decodeTime: 0n,
          hangsFrom: 0,
          seconds: [1, 1, 1],
        })
        serve(camera)
        await judge(camera, 1)
        await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1002.m4s'))
        camera.recording.releaseOldest()
        serveLevel(camera, 2, {
          decodeTime: FRAGMENT_TICKS,
          hangsFrom: 1,
          seconds: [1, 1],
        })
        endLevel(camera, 2)

        expect(levelBytesOf(camera, 2).map(bytes => bytes !== undefined)).toEqual([false, false])

        await stopAt(camera, endOf(camera, 1))

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect([
          paths(camera).filter(path => path.startsWith('session_1/mid/')),
          body(camera, 'session_1/mid/index.m3u8').toString(),
          body(camera, 'session_1/high/index.m3u8').toString(),
        ]).toEqual([
          ['session_1/mid/index.m3u8', 'session_1/mid/mid.init', 'session_1/mid/index.m3u8'],
          closingOf(ClipTrack.mid, [
            { gap: true, initialization: 1, seconds: 3 },
            { gap: true, initialization: 1, seconds: 2 },
          ]),
          closing(2),
        ])
      })

      it('seals a level\'s initialization segment and its segments, repeats a 503 on a level\'s segment within its own budget, and sends a level\'s segment '
        + 'past 10 MB whole', async () => {
        await using camera = await clipCamera({
          answer: answers({
            'session_1/mid/segment_1001.m4s': [
              { status: 503 },
            ],
          }),
          recorded: HIGH_AND_MEDIUM,
        })

        serve(camera)
        openLevel(camera, 2, MEDIUM_TRACK)

        const large = camera.writer.writeLevel(2, sampleFragment({
          decodeTime: 0n,
          samples: [
            {
              data: Buffer.alloc((10 * 1000 * 1000) + 1, 0x6D),
              duration: 360000,
            },
          ],
          trackId: 1,
        }))

        camera.recording.add(large, { tierId: 2 })

        const clipID = await clipThrough(camera, 0)

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(paths(camera).filter(path => path === 'session_1/mid/segment_1001.m4s')).toHaveLength(2)

        const [run] = camera.recording.levels.get(2)!
        const segment = body(camera, 'session_1/mid/segment_1001.m4s')

        expect(segment.length).toBeGreaterThan(10 * 1000 * 1000)
        expect(segment).toEqual(large.fragments[0].bytes)
        expect(sent(camera, 'session_1/mid/segment_1001.m4s')).toHaveLength(segment.length + 32)
        expect(body(camera, 'session_1/mid/mid.init')).toEqual(run.initialization)
        expect(sent(camera, 'session_1/mid/mid.init').includes(run.initialization)).toBe(false)
        expect(body(camera, 'session_1/mid/index.m3u8').toString()).toBe(closingOf(ClipTrack.mid, [
          { initialization: 1, seconds: 4 },
        ]))
      })

      it('sends a level that holds no segment of a short clip its opening playlist, its sealed initialization segment and a closing playlist listing '
        + 'none', async () => {
        await using camera = await clipCamera({ recorded: HIGH_AND_MEDIUM })

        serve(camera)
        openLevel(camera, 2, MEDIUM_TRACK)

        const clipID = await clipThrough(camera, 0)

        // The level's one fragment starts at the end of the clip's one fragment and waits there, its reach settling that fragment.
        serveLevel(camera, 2, { decodeTime: FRAGMENT_TICKS, hangsFrom: 1 })

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(foldersOf(paths(camera))).toEqual(foldersOf([
          'session_1/index.m3u8',
          'session_1/high/index.m3u8',
          'session_1/high/high.init',
          'session_1/mid/index.m3u8',
          'session_1/mid/mid.init',
          'session_1/high/segment_1001.m4s',
          'session_1/high/index.m3u8',
          'session_1/mid/index.m3u8',
        ]))
        expect(body(camera, 'session_1/mid/mid.init')).toEqual(camera.recording.levels.get(2)![0].initialization)
        expect(body(camera, 'session_1/mid/index.m3u8').toString()).toBe(closingOf(ClipTrack.mid, []))
      })

      it('ends every level for the rest of a paused clip resumed on a later recording, the served track carrying on after a discontinuity', async () => {
        const put = vi.spyOn(IngestSession.prototype, 'put')

        await using camera = await clipCamera({ recorded: HIGH_AND_MEDIUM })

        serve(camera, 2)
        openLevel(camera, 2, MEDIUM_TRACK)
        serveLevel(camera, 2, { decodeTime: 0n, hangsFrom: 0 })
        serveLevel(camera, 2, { decodeTime: FRAGMENT_TICKS, hangsFrom: 1 })
        await judge(camera, 0)
        await judge(camera, 1)

        const clipID = await startAt(camera, placeOf(camera, 0))

        expect(await stopAt(camera, endOf(camera, 1), BufferUploadStopAction.PAUSE)).toBe(clipID)
        await answeredAt(put, 'session_1/high/segment_1002.m4s')
        await answeredAt(put, 'session_1/mid/segment_1002.m4s')
        camera.recording.end()

        // The later recording opens a level run of its own, which the paused clip's list, made at its first recording, does not carry.
        begin(camera, WALL_CLOCK + 60 * 1000)
        serve(camera, 2)
        openLevel(camera, 2, MEDIUM_TRACK)
        serveLevel(camera, 2, { decodeTime: 0n, hangsFrom: 0 })
        serveLevel(camera, 2, { decodeTime: FRAGMENT_TICKS, hangsFrom: 1 })
        await judge(camera, 0)
        await judge(camera, 1)

        expect(await startAt(camera, placeOf(camera, 0))).toBe(clipID)
        await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1004.m4s'))
        await stopAt(camera, endOf(camera, 1))

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(foldersOf(paths(camera).filter(path => !path.endsWith('.m3u8')))).toEqual(foldersOf([
          'session_1/high/high.init',
          'session_1/mid/mid.init',
          'session_1/high/segment_1001.m4s',
          'session_1/mid/segment_1001.m4s',
          'session_1/high/segment_1002.m4s',
          'session_1/mid/segment_1002.m4s',
          'session_1/high/high_2.init',
          'session_1/high/segment_1003.m4s',
          'session_1/high/segment_1004.m4s',
        ]))
        expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closingOf(ClipTrack.high, [1, 1, 2, 2].map(initialization => ({ initialization, seconds: 4 }))))
        expect(body(camera, 'session_1/mid/index.m3u8').toString()).toBe(closingOf(ClipTrack.mid, [4, 4].map(seconds => ({ initialization: 1, seconds }))))
      })

      it('tells clip-level-ended once, of cause later-recording, naming the clip and the level\'s tier, as a paused clip resumed on a later recording ends '
        + 'its level, though every later walk of the clip reads the level', async () => {
        const events = captureDebugEvents('HAP-NodeJS:Camera:CMAFRecording')
        const put = vi.spyOn(IngestSession.prototype, 'put')

        await using camera = await clipCamera({ recorded: HIGH_AND_MEDIUM })

        serve(camera, 2)
        openLevel(camera, 2, MEDIUM_TRACK)
        serveLevel(camera, 2, { decodeTime: 0n, hangsFrom: 0 })
        serveLevel(camera, 2, { decodeTime: FRAGMENT_TICKS, hangsFrom: 1 })
        await judge(camera, 0)
        await judge(camera, 1)

        const clipID = await startAt(camera, placeOf(camera, 0))

        await stopAt(camera, endOf(camera, 1), BufferUploadStopAction.PAUSE)
        await answeredAt(put, 'session_1/high/segment_1002.m4s')
        await answeredAt(put, 'session_1/mid/segment_1002.m4s')
        camera.recording.end()
        begin(camera, WALL_CLOCK + 60 * 1000)
        serve(camera, 2)
        await judge(camera, 0)
        await judge(camera, 1)
        await startAt(camera, placeOf(camera, 0))
        await stopAt(camera, endOf(camera, 1))

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(leftOutOf(events, 'clip-level-ended')).toEqual([
          [
            String(clipID),
            2,
            'later-recording',
          ],
        ])
      })

      it('tells clip-level-absent once for each recorded tier but the served one whose level\'s run is not open when the clip\'s tracks are made, a level '
        + 'not begun and one begun and ended alike, naming the clip and that tier, and none for a tier the clip lists', async () => {
        const events = captureDebugEvents('HAP-NodeJS:Camera:CMAFRecording')

        await using camera = await clipCamera({
          recorded: recordedOf([
            [1, CameraVideoQuality.HIGH],
            [2, CameraVideoQuality.MEDIUM],
            [3, CameraVideoQuality.LOW],
            [4, CameraVideoQuality.HIGHEST],
          ]),
        })

        // Tier 2's level runs as the clip's tracks are made, tier 3's has not begun, and tier 4's began and ended before them.
        serve(camera)
        openLevel(camera, 2, MEDIUM_TRACK)
        serveLevel(camera, 2, { decodeTime: 0n, hangsFrom: 0 })
        openLevel(camera, 4, levelTrack(3840, 2160, 153))
        serveLevel(camera, 4, { decodeTime: 0n, hangsFrom: 0 })
        endLevel(camera, 4)
        await judge(camera, 0)

        const clipID = await startAt(camera, placeOf(camera, 0))

        await stopAt(camera, endOf(camera, 0))
        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(events.filter(({ kind }) => kind === 'clip-level-absent')).toEqual([
          {
            clipID: String(clipID),
            kind: 'clip-level-absent',
            sentence: `Clip ${clipID} carries no video level of tier 3: the level's run was not open when the clip's tracks were made.`,
            tierId: 3,
          },
          {
            clipID: String(clipID),
            kind: 'clip-level-absent',
            sentence: `Clip ${clipID} carries no video level of tier 4: the level's run was not open when the clip's tracks were made.`,
            tierId: 4,
          },
        ])
      })

      it('tells clip-level-fragment-passed once, naming the clip, the level\'s tier and its seconds, for each level fragment its walk passes over that '
        + 'reaches into the clip, at its first fragment and at a resume on the same recording, and none for one that ends before the fragment it reads', async () => {
        const events = captureDebugEvents('HAP-NodeJS:Camera:CMAFRecording')
        const put = vi.spyOn(IngestSession.prototype, 'put')

        await using camera = await clipCamera({ recorded: HIGH_AND_MEDIUM })

        // A level whose fragments run on from 0 for 2 seconds and then 4 each: the first ends inside the first served fragment it hangs from, the second
        // hangs from it too and reaches into the second, and the fourth hangs from the third and reaches into the fourth.
        serve(camera, 4)
        openLevel(camera, 2, MEDIUM_TRACK)
        serveLevel(camera, 2, {
          decodeTime: 0n,
          hangsFrom: 0,
          seconds: [1, 1],
        })

        for (const hangsFrom of [0, 1, 2, 3]) {
          serveLevel(camera, 2, { decodeTime: BigInt(2 + 4 * hangsFrom) * 90000n, hangsFrom })
        }

        await judge(camera, 0)
        await judge(camera, 1)

        // The clip opens at the second fragment and pauses after it, and resumes at the fourth.
        const clipID = await startAt(camera, placeOf(camera, 1))

        await stopAt(camera, endOf(camera, 1), BufferUploadStopAction.PAUSE)
        await answeredAt(put, 'session_1/high/segment_1001.m4s')
        await answeredAt(put, 'session_1/mid/segment_1001.m4s')

        await judge(camera, 2)
        await judge(camera, 3)

        expect(await startAt(camera, placeOf(camera, 3))).toBe(clipID)

        await stopAt(camera, endOf(camera, 3))

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect([
          paths(camera).filter(path => path.startsWith('session_1/mid/segment_')),
          leftOutOf(events, 'clip-level-fragment-passed'),
        ]).toEqual([
          ['session_1/mid/segment_1001.m4s', 'session_1/mid/segment_1002.m4s'],
          Array.from({ length: 2 }, () => [
            String(clipID),
            2,
            4,
          ]),
        ])
      })

      it('tells no clip-level-fragment-passed of a level fragment its walk passes over that ends exactly where the fragment it reads starts, on a level '
        + 'whose fragments share the served fragments\' bounds, at the clip\'s first fragment and at a resume on the same recording', async () => {
        const events = captureDebugEvents('HAP-NodeJS:Camera:CMAFRecording')
        const put = vi.spyOn(IngestSession.prototype, 'put')

        await using camera = await clipCamera({ recorded: HIGH_AND_MEDIUM })

        // Each level fragment starts and ends with the served fragment it hangs from: the first ends where the clip opens, at the second fragment, and the
        // third where it resumes, at the fourth.
        serve(camera, 4)
        openLevel(camera, 2, MEDIUM_TRACK)

        for (const hangsFrom of [0, 1, 2, 3]) {
          serveLevel(camera, 2, { decodeTime: BigInt(hangsFrom) * FRAGMENT_TICKS, hangsFrom })
        }

        await judge(camera, 0)
        await judge(camera, 1)

        const clipID = await startAt(camera, placeOf(camera, 1))

        await stopAt(camera, endOf(camera, 1), BufferUploadStopAction.PAUSE)
        await answeredAt(put, 'session_1/high/segment_1001.m4s')
        await answeredAt(put, 'session_1/mid/segment_1001.m4s')

        await judge(camera, 2)
        await judge(camera, 3)

        expect(await startAt(camera, placeOf(camera, 3))).toBe(clipID)

        await stopAt(camera, endOf(camera, 3))

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect([
          paths(camera).filter(path => path.startsWith('session_1/mid/segment_')),
          leftOutOf(events, 'clip-level-fragment-passed'),
        ]).toEqual([
          ['session_1/mid/segment_1001.m4s', 'session_1/mid/segment_1002.m4s'],
          [],
        ])
      })

      it('tells no level event of a level fragment placed, one that waits and is placed as its served fragment arrives, one kept with no bytes and listed '
        + 'as a gap, or one sent', async () => {
        const events = captureDebugEvents('HAP-NodeJS:Camera:ServedRecording', 'HAP-NodeJS:Camera:CMAFRecording')

        await using camera = await clipCamera({
          answer: answers({
            'session_1/high/segment_1002.m4s': [
              { delay: 1000, status: 201 },
            ],
          }),
          recorded: HIGH_AND_MEDIUM,
        })

        serve(camera)
        openLevel(camera, 2, MEDIUM_TRACK)
        serveLevel(camera, 2, { decodeTime: 0n, hangsFrom: 0 })
        await judge(camera, 0)

        const clipID = await startAt(camera, placeOf(camera, 0))

        for (const index of [1, 2]) {
          serve(camera)
          await judge(camera, index)
        }

        // The ceiling takes the second fragment while its served segment is in flight, before the level's fragment of it arrives, which the served recording
        // keeps as a record with no bytes; the level's fourth fragment arrives before its served fragment and waits for it.
        await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1002.m4s'))
        camera.recording.releaseOldest()

        for (const index of [1, 2, 3]) {
          serveLevel(camera, 2, { decodeTime: BigInt(index) * FRAGMENT_TICKS, hangsFrom: index })
        }

        serve(camera)
        await judge(camera, 3)
        await stopAt(camera, endOf(camera, 3))

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect([
          paths(camera).filter(path => path.startsWith('session_1/mid/segment_')),
          events.filter(({ kind }) => ['clip-level-ended', 'clip-level-fragment-passed', 'level-fragment-dropped'].includes(kind)),
        ]).toEqual([
          ['session_1/mid/segment_1001.m4s', 'session_1/mid/segment_1003.m4s', 'session_1/mid/segment_1004.m4s'],
          [],
        ])
      })
    })

    describe('a clip\'s served gaps', () => {
      // A camera that records its High tier, served, and its Medium tier as a level, and the Medium level's track, 1280x720 at HEVC level 3.1.
      const HIGH_AND_MEDIUM = recordedOf([
        [1, CameraVideoQuality.HIGH],
        [2, CameraVideoQuality.MEDIUM],
      ])
      const MEDIUM_TRACK = levelTrack(1280, 720)

      // The octets of a block a quarter of the store's ceiling: four fragments of such blocks fill the store.
      const QUARTER_BLOCK = SERVED_RECORDINGS_CEILING / 4

      // The refusal of a fragment the split cannot cut, as the split states it.
      const UNSPLITTABLE = 'A served fragment is not laid out as the recorder writes one: a prft box, a moof of an mfhd and a traf for each track, then one mdat.'

      // Releases the bytes of a recording's fragments through the index given, the oldest held first, as the feed's ceiling releases them.
      function releaseThrough(recording: ServedRecording, index: number): void {
        while (held(recording)[index]) {
          recording.releaseOldest()
        }
      }

      // The octets a feed counts.
      function octetsOf(feed: ServedRecordings): number {
        // @ts-expect-error: private access
        return feed.octets as number
      }

      // Each segment path a clip camera's mock read, by track folder.
      function segmentFolders(camera: ClipCamera): Record<string, string[]> {
        return foldersOf(paths(camera).filter(path => path.includes('/segment_')))
      }

      it('lists in each served track a gap of its own seconds for a fragment read and not yet requested that the ceiling releases, sending nothing for it, '
        + 'each track\'s next segment going under the number after the gap and the clip finalizing', async () => {
        const put = vi.spyOn(IngestSession.prototype, 'put')

        await using camera = await clipCamera({ sound: true })

        serveWithSound(camera)
        await judge(camera, 0)

        const clipID = await startAt(camera, placeOf(camera, 0))

        await answeredAt(put, 'session_1/high/segment_1001.m4s')
        await answeredAt(put, 'session_1/audio1/segment_1001.m4s')

        // The clip reads the second fragment, which waits on its verdict while the ceiling takes it.
        serveWithSound(camera, 2)
        await settle()
        releaseThrough(camera.recording, 1)
        await judge(camera, 1)
        await judge(camera, 2)
        await stopAt(camera, endOf(camera, 2))

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(segmentFolders(camera)).toEqual({
          'session_1/audio1': ['session_1/audio1/segment_1001.m4s', 'session_1/audio1/segment_1003.m4s'],
          'session_1/high': ['session_1/high/segment_1001.m4s', 'session_1/high/segment_1003.m4s'],
        })
        expect(samplesIn(body(camera, 'session_1/high/segment_1003.m4s'), VIDEO.id)).toEqual(picturesOf(2).map(({ data }) => data))
        expect(samplesIn(body(camera, 'session_1/audio1/segment_1003.m4s'), SOUND.id)).toEqual(soundsOf(2).map(({ data }) => data))
        expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closingOf(ClipTrack.high, entriesOf([4, 4, 4], [1])))
        expect(body(camera, 'session_1/audio1/index.m3u8').toString()).toBe(closingOf(ClipTrack.audio, entriesOf([SOUND_SECONDS, SOUND_SECONDS, SOUND_SECONDS], [1])))
      })

      it('lists a gap in every track, a level\'s of its own seconds, for a fragment the ceiling releases before any track takes its segment', async () => {
        const put = vi.spyOn(IngestSession.prototype, 'put')

        await using camera = await clipCamera({ recorded: HIGH_AND_MEDIUM, sound: true })

        serveWithSound(camera)
        openLevel(camera, 2, MEDIUM_TRACK)
        serveLevel(camera, 2, { decodeTime: 0n, hangsFrom: 0 })
        await judge(camera, 0)

        const clipID = await startAt(camera, placeOf(camera, 0))

        for (const track of ['high', 'mid', 'audio1']) {
          await answeredAt(put, `session_1/${track}/segment_1001.m4s`)
        }

        // The level's fragment of the second served fragment lasts three seconds, and the ceiling takes that fragment once the clip has read it.
        serveWithSound(camera)
        serveLevel(camera, 2, {
          decodeTime: FRAGMENT_TICKS,
          hangsFrom: 1,
          seconds: [1, 1, 1],
        })
        serveWithSound(camera)

        const third = serveLevel(camera, 2, { decodeTime: 2n * FRAGMENT_TICKS, hangsFrom: 2 })

        await settle()
        releaseThrough(camera.recording, 1)
        await judge(camera, 1)
        await judge(camera, 2)
        await stopAt(camera, endOf(camera, 2))

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(segmentFolders(camera)).toEqual(Object.fromEntries(['high', 'mid', 'audio1'].map(track => [
          `session_1/${track}`,
          [`session_1/${track}/segment_1001.m4s`, `session_1/${track}/segment_1003.m4s`],
        ])))
        expect(body(camera, 'session_1/mid/segment_1003.m4s')).toEqual(third.bytes)
        expect([ClipTrack.high, ClipTrack.mid, ClipTrack.audio].map(track => body(camera, `session_1/${track}/index.m3u8`).toString())).toEqual([
          closingOf(ClipTrack.high, entriesOf([4, 4, 4], [1])),
          closingOf(ClipTrack.mid, entriesOf([4, 3, 4], [1])),
          closingOf(ClipTrack.audio, entriesOf([SOUND_SECONDS, SOUND_SECONDS, SOUND_SECONDS], [1])),
        ])
      })

      it('sends once and lists once with no gap a served segment in flight when the ceiling releases its fragment and a Stop lands, while another track\'s '
        + 'lane walks the clip, no closing playlist going before its answer', async () => {
        const put = vi.spyOn(IngestSession.prototype, 'put')
        const pictureHeld = deferred()

        await using camera = await clipCamera({
          answer: answers({
            'session_1/high/segment_1002.m4s': [
              { status: 201, until: pictureHeld.promise },
            ],
          }),
          sound: true,
        })

        serveWithSound(camera, 3)
        await judge(camera, 0)

        const clipID = await startAt(camera, placeOf(camera, 0))

        await judge(camera, 1)
        await judge(camera, 2)

        // The picture's segment of the second fragment waits on its answer, the sound's answered, while the ceiling releases through that fragment and a
        // Stop lands at the third's end, which wakes the sound's lane to walk the clip.
        await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1002.m4s'))
        await answeredAt(put, 'session_1/audio1/segment_1003.m4s')
        releaseThrough(camera.recording, 1)
        await stopAt(camera, endOf(camera, 2))
        await settle()

        const before = put.mock.calls.map(([path]) => path)

        pictureHeld.resolve()

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect([
          before.filter(path => path.endsWith('index.m3u8')).toSorted(),
          segmentFolders(camera)['session_1/high'],
          samplesIn(body(camera, 'session_1/high/segment_1002.m4s'), VIDEO.id),
          body(camera, 'session_1/high/index.m3u8').toString(),
          body(camera, 'session_1/audio1/index.m3u8').toString(),
        ]).toEqual([
          ['session_1/audio1/index.m3u8', 'session_1/high/index.m3u8', 'session_1/index.m3u8'],
          segmentsOf(1n, 3),
          picturesOf(1).map(({ data }) => data),
          closingOf(ClipTrack.high, [4, 4, 4].map(seconds => ({ initialization: 1, seconds }))),
          closingOf(ClipTrack.audio, [0, 1, 2].map(() => ({ initialization: 1, seconds: SOUND_SECONDS }))),
        ])
      })

      it('repeats under its own number, with the bytes it took and no gap, a served segment whose fragment the ceiling releases during its repeat delay '
        + 'after a 503', async () => {
        const put = vi.spyOn(IngestSession.prototype, 'put')
        const soundDone = deferred()

        await using camera = await clipCamera({
          answer: answers({
            'session_1/high/segment_1002.m4s': [
              { status: 503, until: soundDone.promise },
              { status: 201 },
            ],
          }),
          sound: true,
        })

        serveWithSound(camera, 3)
        await judge(camera, 0)

        const clipID = await startAt(camera, placeOf(camera, 0))

        await judge(camera, 1)
        await judge(camera, 2)

        // The picture's segment of the second fragment is answered 503 once the sound has sent every segment, and the ceiling releases its fragment during
        // the repeat delay that follows.
        await answeredAt(put, 'session_1/audio1/segment_1003.m4s')
        soundDone.resolve()
        await answeredAt(put, 'session_1/high/segment_1002.m4s')
        releaseThrough(camera.recording, 1)
        await settle()
        await stopAt(camera, endOf(camera, 2))

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect([
          segmentFolders(camera)['session_1/high'],
          samplesIn(body(camera, 'session_1/high/segment_1002.m4s'), VIDEO.id),
          body(camera, 'session_1/high/index.m3u8').toString(),
        ]).toEqual([
          [
            'session_1/high/segment_1001.m4s',
            'session_1/high/segment_1002.m4s',
            'session_1/high/segment_1002.m4s',
            'session_1/high/segment_1003.m4s',
          ],
          picturesOf(1).map(({ data }) => data),
          closingOf(ClipTrack.high, [4, 4, 4].map(seconds => ({ initialization: 1, seconds }))),
        ])
      })

      it('sends whole the sound\'s segment in flight when the ceiling releases through the next fragment, whose picture is answered, and lists a gap of '
        + 'the sound\'s own seconds in the sound alone', async () => {
        const put = vi.spyOn(IngestSession.prototype, 'put')
        const soundHeld = deferred()

        await using camera = await clipCamera({
          answer: answers({
            'session_1/audio1/segment_1001.m4s': [
              { status: 201, until: soundHeld.promise },
            ],
          }),
          sound: true,
        })

        serveWithSound(camera, 3)
        await judge(camera, 0)

        const clipID = await startAt(camera, placeOf(camera, 0))

        await judge(camera, 1)
        await judge(camera, 2)

        // The picture's segment of the second fragment is answered while the sound's of the first waits, and the ceiling then releases through the second.
        await answeredAt(put, 'session_1/high/segment_1002.m4s')
        releaseThrough(camera.recording, 1)
        soundHeld.resolve()
        await stopAt(camera, endOf(camera, 2))

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect([
          segmentFolders(camera),
          samplesIn(body(camera, 'session_1/audio1/segment_1001.m4s'), SOUND.id),
          body(camera, 'session_1/audio1/index.m3u8').toString(),
          body(camera, 'session_1/high/index.m3u8').toString(),
        ]).toEqual([
          {
            'session_1/audio1': ['session_1/audio1/segment_1001.m4s', 'session_1/audio1/segment_1003.m4s'],
            'session_1/high': segmentsOf(1n, 3),
          },
          soundsOf(0).map(({ data }) => data),
          closingOf(ClipTrack.audio, entriesOf([SOUND_SECONDS, SOUND_SECONDS, SOUND_SECONDS], [1])),
          closingOf(ClipTrack.high, [4, 4, 4].map(seconds => ({ initialization: 1, seconds }))),
        ])
      })

      it('lists a gap in each served track for each fragment the ceiling releases in one turn, none in the sound for a fragment carrying no sound, each '
        + 'track sending the next fragment\'s segment under the number after its gaps', async () => {
        const firstHeld = deferred()

        await using camera = await clipCamera({
          answer: answers({
            'session_1/audio1/segment_1001.m4s': [
              { status: 201, until: firstHeld.promise },
            ],
            'session_1/high/segment_1001.m4s': [
              { status: 201, until: firstHeld.promise },
            ],
          }),
          sound: true,
        })

        // The third fragment is served without sound.
        serveWithSound(camera, 2)
        serveWithSound(camera, 1, { sound: false })
        serveWithSound(camera)
        await judge(camera, 0)

        const clipID = await startAt(camera, placeOf(camera, 0))

        for (const index of [1, 2, 3]) {
          await judge(camera, index)
        }

        // Each track's segment of the first fragment waits on its answer while the ceiling releases through the third fragment in one turn.
        await eventually(() => expect(paths(camera)).toEqual(expect.arrayContaining(['session_1/high/segment_1001.m4s', 'session_1/audio1/segment_1001.m4s'])))
        releaseThrough(camera.recording, 2)
        firstHeld.resolve()
        await stopAt(camera, endOf(camera, 3))

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect([
          segmentFolders(camera),
          samplesIn(body(camera, 'session_1/high/segment_1004.m4s'), VIDEO.id),
          samplesIn(body(camera, 'session_1/audio1/segment_1003.m4s'), SOUND.id),
          body(camera, 'session_1/high/index.m3u8').toString(),
          body(camera, 'session_1/audio1/index.m3u8').toString(),
        ]).toEqual([
          {
            'session_1/audio1': ['session_1/audio1/segment_1001.m4s', 'session_1/audio1/segment_1003.m4s'],
            'session_1/high': ['session_1/high/segment_1001.m4s', 'session_1/high/segment_1004.m4s'],
          },
          picturesOf(3).map(({ data }) => data),
          soundsOf(3).map(({ data }) => data),
          closingOf(ClipTrack.high, entriesOf([4, 4, 4, 4], [1, 2])),
          closingOf(ClipTrack.audio, entriesOf([SOUND_SECONDS, SOUND_SECONDS, SOUND_SECONDS], [1])),
        ])
      })

      it('lists once as a gap a fragment the ceiling releases while a Should Not Record verdict holds the clip before it, once a Stop past it takes it in',
        async () => {
          const put = vi.spyOn(IngestSession.prototype, 'put')

          await using camera = await clipCamera()

          serve(camera, 3)
          await judge(camera, 0)

          const clipID = await startAt(camera, placeOf(camera, 0))

          await judge(camera, 1, false)
          await answeredAt(put, 'session_1/high/segment_1001.m4s')

          // The hold keeps the second fragment read and unrequested while the ceiling releases it, and the Stop at the third's end takes it in.
          releaseThrough(camera.recording, 1)
          await stopAt(camera, endOf(camera, 2))

          expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
          expect([
            segmentFolders(camera)['session_1/high'],
            body(camera, 'session_1/high/segment_1003.m4s'),
            body(camera, 'session_1/high/index.m3u8').toString(),
          ]).toEqual([
            ['session_1/high/segment_1001.m4s', 'session_1/high/segment_1003.m4s'],
            camera.served[2],
            closingOf(ClipTrack.high, entriesOf([4, 4, 4], [1])),
          ])
        })

      it('yields to the clip a fragment served and released before its reader reads it, which a verdict takes in and the clip lists as a gap, going on to '
        + 'the next and finalizing at a Stop', async () => {
        const put = vi.spyOn(IngestSession.prototype, 'put')

        await using camera = await clipCamera()

        serve(camera)
        await judge(camera, 0)

        const clipID = await startAt(camera, placeOf(camera, 0))

        await answeredAt(put, 'session_1/high/segment_1001.m4s')

        // The second fragment is served and released in one turn, before the reader reads it, and the third follows.
        serve(camera)
        releaseThrough(camera.recording, 1)
        serve(camera)
        await judge(camera, 1)
        await judge(camera, 2)
        await stopAt(camera, endOf(camera, 2))

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect([
          segmentFolders(camera)['session_1/high'],
          body(camera, 'session_1/high/segment_1003.m4s'),
          body(camera, 'session_1/high/index.m3u8').toString(),
        ]).toEqual([
          ['session_1/high/segment_1001.m4s', 'session_1/high/segment_1003.m4s'],
          camera.served[2],
          closingOf(ClipTrack.high, entriesOf([4, 4, 4], [1])),
        ])
      })

      // A clip paused at the end of the camera's first recording, whose second fragment it sent, and a later recording begun with two fragments judged.
      async function pausedAtFirstRecording(camera: ClipCamera, put: MockInstance<IngestSession['put']>): Promise<bigint> {
        serve(camera, 2)
        await judge(camera, 0)
        await judge(camera, 1)

        const clipID = await startAt(camera, placeOf(camera, 0))

        expect(await stopAt(camera, endOf(camera, 1), BufferUploadStopAction.PAUSE)).toBe(clipID)
        await answeredAt(put, 'session_1/high/segment_1002.m4s')
        camera.recording.end()
        begin(camera, WALL_CLOCK + 60 * 1000)
        serve(camera, 2)
        await judge(camera, 0)
        await judge(camera, 1)

        return clipID
      }

      it('lists as a gap under the first order, with no initialization segment for it, a later recording\'s first fragment released at the resumed reader\'s '
        + 'first read of it, that recording\'s initialization segment going once before its next segment, the discontinuity after the gap', async () => {
        const put = vi.spyOn(IngestSession.prototype, 'put')

        await using camera = await clipCamera()

        const clipID = await pausedAtFirstRecording(camera, put)
        const later = camera.recording
        const start = placeOf(camera, 0)
        const read = later.fragment.bind(later)

        // The resume's own check finds the fragment's bytes, and the ceiling releases them at the resumed reader's first read of it, in the same turn.
        const reads = vi.spyOn(later, 'fragment').mockImplementationOnce((index) => {
          releaseThrough(later, index)

          return read(index)
        })

        expect(await startAt(camera, start)).toBe(clipID)
        expect(reads).toHaveBeenNthCalledWith(1, 0)
        await stopAt(camera, endOf(camera, 1))

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect([
          paths(camera).filter(path => !path.endsWith('.m3u8')),
          body(camera, 'session_1/high/high_2.init'),
          body(camera, 'session_1/high/index.m3u8').toString(),
        ]).toEqual([
          [
            'session_1/high/high.init',
            'session_1/high/segment_1001.m4s',
            'session_1/high/segment_1002.m4s',
            'session_1/high/high_2.init',
            'session_1/high/segment_1004.m4s',
          ],
          later.run!.initialization,
          closingOf(ClipTrack.high, [
            { initialization: 1, seconds: 4 },
            { initialization: 1, seconds: 4 },
            { gap: true, initialization: 1, seconds: 4 },
            { initialization: 2, seconds: 4 },
          ]),
        ])
      })

      it('lists under the later order, after its discontinuity and map, a later recording\'s first fragment the ceiling releases while that recording\'s '
        + 'initialization segment is in flight, sent once', async () => {
        const put = vi.spyOn(IngestSession.prototype, 'put')
        const initializationHeld = deferred()

        await using camera = await clipCamera({
          answer: answers({
            'session_1/high/high_2.init': [
              { status: 201, until: initializationHeld.promise },
            ],
          }),
        })

        const clipID = await pausedAtFirstRecording(camera, put)

        expect(await startAt(camera, placeOf(camera, 0))).toBe(clipID)
        await eventually(() => expect(paths(camera)).toContain('session_1/high/high_2.init'))
        releaseThrough(camera.recording, 0)
        initializationHeld.resolve()
        await stopAt(camera, endOf(camera, 1))

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect([
          paths(camera).filter(path => !path.endsWith('.m3u8')),
          body(camera, 'session_1/high/index.m3u8').toString(),
        ]).toEqual([
          [
            'session_1/high/high.init',
            'session_1/high/segment_1001.m4s',
            'session_1/high/segment_1002.m4s',
            'session_1/high/high_2.init',
            'session_1/high/segment_1004.m4s',
          ],
          closingOf(ClipTrack.high, [
            { initialization: 1, seconds: 4 },
            { initialization: 1, seconds: 4 },
            { gap: true, initialization: 2, seconds: 4 },
            { initialization: 2, seconds: 4 },
          ]),
        ])
      })

      it('holds the store at or under its ceiling for an upload slower than its stream, listing a gap for each fragment the ceiling released before its '
        + 'lane took it, sending every other whole and raising one store-full', async () => {
        const problem = vi.spyOn(QUIET_FEED.reporter, 'problem')
        const firstHeld = deferred()

        await using camera = await clipCamera({
          answer: answers({
            'session_1/high/segment_1001.m4s': [
              { status: 201, until: firstHeld.promise },
            ],
          }),
        })

        const octets: number[] = []
        const fillOf = (index: number): number => 0x40 + index

        // Serves the camera's fragment at an index whose bytes are a block of a quarter of the ceiling, every octet its own fill, and reads the store's count.
        const serveBlock = (index: number): void => {
          const written = camera.writer.writePacket(mediaFragment({
            decodeTime: BigInt(index) * FRAGMENT_TICKS,
            defaultDuration: SAMPLE_DURATION,
            samples: SAMPLES,
            trackId: VIDEO.id,
          }), camera.wallClock)

          camera.recording.add({
            ...written,
            fragments: written.fragments.map(fragment => ({
              ...fragment,
              bytes: Buffer.alloc(QUARTER_BLOCK, fillOf(index)),
            })),
          })
          octets.push(octetsOf(camera.feed))
        }

        serveBlock(0)
        await judge(camera, 0)

        const clipID = await startAt(camera, placeOf(camera, 0))

        await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1001.m4s'))

        // Six more fragments are served and judged while the first segment waits on its answer, and the ceiling releases the oldest past four blocks.
        for (let index = 1; index < 7; index++) {
          serveBlock(index)
          await judge(camera, index)
        }

        firstHeld.resolve()
        await stopAt(camera, endOf(camera, 6))

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(octets).toEqual([1, 2, 3, 4, 4, 4, 4].map(blocks => blocks * QUARTER_BLOCK))
        expect(segmentFolders(camera)['session_1/high']).toEqual([1001, 1004, 1005, 1006, 1007].map(number => `session_1/high/segment_${number}.m4s`))
        expect([0, 3, 4, 5, 6].map((index, at) => body(camera, `session_1/high/segment_${[1001, 1004, 1005, 1006, 1007][at]}.m4s`)
          .equals(Buffer.alloc(QUARTER_BLOCK, fillOf(index))))).toEqual([true, true, true, true, true])
        expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closingOf(ClipTrack.high, entriesOf([4, 4, 4, 4, 4, 4, 4], [1, 2])))
        expect(problem.mock.calls.filter(([{ kind }]) => kind === 'store-full')).toEqual([
          [
            expect.objectContaining({ kind: 'store-full', level: 'warning' }),
          ],
        ])
      })

      it('publishes a finalized clip\'s finalized debug event over the segments its first video track sent, its gaps left out', async () => {
        const events = captureDebugEvents('HAP-NodeJS:Camera:CMAFRecording')
        const put = vi.spyOn(IngestSession.prototype, 'put')

        // The camera is disposed as its block ends: every event its end publishes is read below.
        {
          await using camera = await clipCamera()

          serve(camera)
          await judge(camera, 0)

          const clipID = await startAt(camera, placeOf(camera, 0))

          await answeredAt(put, 'session_1/high/segment_1001.m4s')
          serve(camera, 2)
          await settle()
          releaseThrough(camera.recording, 1)
          await judge(camera, 1)
          await judge(camera, 2)
          await stopAt(camera, endOf(camera, 2))

          expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
          expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closingOf(ClipTrack.high, entriesOf([4, 4, 4], [1])))
        }

        expect(events.filter(({ kind }) => kind === 'clip-finalized')).toEqual([
          {
            clipID: '1',
            kind: 'clip-finalized',
            seconds: 8,
            segments: 2,
            sentence: 'Clip 1 finalized with 2 segments, 8.000 seconds long.',
          },
        ])
      })

      // Serves a fragment of picture and sound at the index given whose pictures are large enough that its bytes own their memory, past the pool the
      // suites' small fragments share, keeping no reference to them, and answers a weak reference to that memory.
      function serveLarge(camera: ClipCamera, index: number): WeakRef<ArrayBufferLike> {
        const written = camera.writer.writePacket(sampleFragment(
          {
            decodeTime: BigInt(index) * FRAGMENT_TICKS,
            samples: picturesOf(index).map(picture => ({
              ...picture,
              data: Buffer.alloc(1024, picture.data[0]),
            })),
            trackId: VIDEO.id,
          },
          {
            decodeTime: BigInt(index) * SOUND_TICKS,
            samples: soundsOf(index),
            trackId: SOUND.id,
          },
        ), camera.wallClock)

        camera.recording.add(written)

        return new WeakRef(written.fragments[0].bytes.buffer)
      }

      it('lets the memory of a fragment\'s bytes go once the ceiling releases a fragment the clip has read and not requested, listing it as a gap', async () => {
        // The collector's switch, turned on for this process, reaches the collector through a context made after it.
        v8.setFlagsFromString('--expose_gc')

        const collect = vm.runInNewContext('gc') as () => void
        const put = vi.spyOn(IngestSession.prototype, 'put')

        await using camera = await clipCamera({ sound: true })

        serveWithSound(camera)
        await judge(camera, 0)

        const clipID = await startAt(camera, placeOf(camera, 0))

        await answeredAt(put, 'session_1/high/segment_1001.m4s')
        await answeredAt(put, 'session_1/audio1/segment_1001.m4s')

        // The clip reads the large fragment and it waits on its verdict while the ceiling releases it.
        const memory = serveLarge(camera, 1)

        await settle()
        releaseThrough(camera.recording, 1)

        // A reference read keeps its target until the turn that read it ends, which is why the rounds read none.
        for (let round = 0; round < 4; round++) {
          collect()
          await settle()
        }

        expect(memory.deref()).toBeUndefined()

        await judge(camera, 1)
        await stopAt(camera, endOf(camera, 1))

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect([
          body(camera, 'session_1/high/index.m3u8').toString(),
          body(camera, 'session_1/audio1/index.m3u8').toString(),
        ]).toEqual([
          closingOf(ClipTrack.high, entriesOf([4, 4], [1])),
          closingOf(ClipTrack.audio, entriesOf([SOUND_SECONDS, SOUND_SECONDS], [1])),
        ])
      })

      it('ends a clip with CMAF Error UNKNOWN, naming the library\'s own failure, at a fragment the split refuses, after the whole one before it is sent',
        async () => {
          const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
          const put = vi.spyOn(IngestSession.prototype, 'put')

          await using camera = await clipCamera({ sound: true })

          serveWithSound(camera)
          await judge(camera, 0)

          const clipID = await startAt(camera, placeOf(camera, 0))

          await answeredAt(put, 'session_1/high/segment_1001.m4s')
          await answeredAt(put, 'session_1/audio1/segment_1001.m4s')

          // The second fragment holds a box between its moof and its mdat, where the recorder writes none.
          const fragment = sampleFragment(
            {
              decodeTime: FRAGMENT_TICKS,
              samples: picturesOf(1),
              trackId: VIDEO.id,
            },
            {
              decodeTime: SOUND_TICKS,
              samples: soundsOf(1),
              trackId: SOUND.id,
            },
          )
          const [, mdat] = walkBoxes(fragment).boxes

          camera.recording.add(camera.writer.writePacket(Buffer.concat([
            fragment.subarray(0, mdat.start),
            box('free'),
            fragment.subarray(mdat.start),
          ]), camera.wallClock))
          await judge(camera, 1)
          await stopAt(camera, endOf(camera, 1))

          expect(await ended(camera, clipID)).toMatchObject({ cmafError: CMAFError.UNKNOWN, type: CameraBufferEventType.CMAF_ERROR })
          expect(segmentFolders(camera)).toEqual({
            'session_1/audio1': ['session_1/audio1/segment_1001.m4s'],
            'session_1/high': ['session_1/high/segment_1001.m4s'],
          })
          expect(warn.mock.calls).toEqual([
            [`A clip's upload failed. HAP-NodeJS met a failure of its own: ${UNSPLITTABLE}`],
          ])
        })
    })

    describe('a clip\'s stop bound', () => {
      // A clip camera whose segment of its clip's second fragment waits in flight until the promise given settles, which keeps the clip from draining.
      async function heldCamera(until: Promise<unknown>): Promise<ClipCamera> {
        return await clipCamera({
          answer: answers({
            'session_1/high/segment_1002.m4s': [
              { status: 201, until },
            ],
          }),
        })
      }

      // A clip a hub's Start opens at the camera's first fragment, served with the fragments given, the second judged and its segment in flight.
      async function startedWith(camera: ClipCamera, count: number): Promise<bigint> {
        serve(camera, count)
        await judge(camera, 0)

        const clipID = await startAt(camera, placeOf(camera, 0))

        await judge(camera, 1)
        await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1002.m4s'))

        return clipID
      }

      it('lets the fragments past a Stop go by the release rule in the Stop\'s own turn, keeping every one through it the clip still sends', async () => {
        const second = deferred()

        await using camera = await heldCamera(second.promise)

        // Should Not Record verdicts on the third to fifth fragments hold the clip before the third and move the release rule's floor past it.
        const clipID = await startedWith(camera, 5)

        for (const index of [2, 3, 4]) {
          await judge(camera, index, false)
        }

        expect(held(camera.recording)).toEqual([false, true, true, true, true])

        await stopAt(camera, endOf(camera, 1))

        expect(held(camera.recording)).toEqual([false, true, false, true, true])

        second.resolve()

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(segmentsOf(1n, 2).map(path => body(camera, path))).toEqual(camera.served.slice(0, 2))
        expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(2))
      })

      it('lifts the bound where a later Stop names a place past the fragments served, keeping every fragment the clip read until a fragment\'s end matches '
        + 'that place', async () => {
        const second = deferred()

        await using camera = await heldCamera(second.promise)

        const clipID = await startedWith(camera, 5)

        // The second Stop's place lies five fragments past the first's, beyond the fragments served, and Should Not Record verdicts then move the floor
        // past the third fragment.
        await stopAt(camera, endOf(camera, 1))
        await stopAt(camera, BigInt.asUintN(64, endOf(camera, 1) + 5n * FRAGMENT))

        for (const index of [2, 3, 4]) {
          await judge(camera, index, false)
        }

        expect(held(camera.recording)).toEqual([false, true, true, true, true])

        serve(camera, 2)
        second.resolve()

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(segmentsOf(1n, 7).map(path => body(camera, path))).toEqual(camera.served)
        expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(7))
      })

      it('lists as gaps what the release rule let go past a Stop once a later Stop takes it in, sending what still stands', async () => {
        const second = deferred()

        await using camera = await heldCamera(second.promise)

        const clipID = await startedWith(camera, 6)

        // Should Not Record verdicts through the sixth fragment move the floor past the fourth, and the rule lets the third and the fourth go.
        await stopAt(camera, endOf(camera, 1))

        for (const index of [2, 3, 4, 5]) {
          await judge(camera, index, false)
        }

        expect(held(camera.recording)).toEqual([false, true, false, false, true, true])

        await stopAt(camera, endOf(camera, 4))
        second.resolve()

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect([
          paths(camera).filter(path => path.startsWith('session_1/high/segment_')),
          body(camera, 'session_1/high/segment_1005.m4s'),
          body(camera, 'session_1/high/index.m3u8').toString(),
        ]).toEqual([
          ['session_1/high/segment_1001.m4s', 'session_1/high/segment_1002.m4s', 'session_1/high/segment_1005.m4s'],
          camera.served[4],
          closingOf(ClipTrack.high, entriesOf([4, 4, 4, 4, 4], [2, 3])),
        ])
      })

      it('keeps for the next clip the fragment that crosses a clip\'s five minutes and the recording past it, the next clip opening there with the verdicts '
        + 'standing past it', async () => {
        const second = deferred()

        await using camera = await heldCamera(second.promise)

        serve(camera)
        await judge(camera, 0)

        expect(await startAt(camera, placeOf(camera, 0))).toBe(1n)

        // The fragments after the Start are served and the eightieth judged at once, which moves the floor past the crossing fragment before the cut.
        serve(camera, 80)
        await judge(camera, 80)
        await eventually(() => expect(paths(camera)).toContain('session_2/high/segment_1001.m4s'))
        second.resolve()

        expect((await ended(camera, 1n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(paths(camera).filter(path => path.startsWith('session_1/high/segment_'))).toEqual(segmentsOf(1n, 75))
        expect(body(camera, 'session_2/high/segment_1001.m4s')).toEqual(camera.served[75])
      })
    })

    describe('a clip\'s tracks in parallel', () => {
      // A camera that records its High tier, served, and its Medium and Low tiers as levels, with sound, and the tracks of its clips, each recorded tier's
      // video track and the audio track.
      const HIGH_MEDIUM_AND_LOW = recordedOf([
        [1, CameraVideoQuality.HIGH],
        [2, CameraVideoQuality.MEDIUM],
        [3, CameraVideoQuality.LOW],
      ])

      const TRACKS = ['high', 'mid', 'low', 'audio1']

      // A refusal of a connection, which a repeat cures.
      const REFUSED_CONNECTION = new IngestError('The publishing point refused the connection.', { cmafError: CMAFError.CONNECTION_FAILED })

      // A clip camera recording those tiers with sound, its mock's options given and each level's run open.
      async function levelCamera(mockOptions: MockIngestServerOptions = {}): Promise<ClipCamera> {
        const camera = await clipCamera({ ...mockOptions, recorded: HIGH_MEDIUM_AND_LOW, sound: true })

        openLevel(camera, 2, levelTrack(1280, 720))
        openLevel(camera, 3, levelTrack(640, 360, 63))

        return camera
      }

      // Serves fragments of picture and sound, each with a fragment of each level hanging from it and settling it.
      function serveTracks(camera: ClipCamera, count = 1): void {
        for (let fragment = 0; fragment < count; fragment++) {
          const index = camera.served.length

          serveWithSound(camera)

          for (const tierId of [2, 3]) {
            serveLevel(camera, tierId, { decodeTime: BigInt(index) * FRAGMENT_TICKS, hangsFrom: index })
          }
        }
      }

      // A clip a hub's Start opens at the camera's first fragment and its Stop finalizes at the end of the fragment given, each fragment judged first.
      async function startThrough(camera: ClipCamera, last: number): Promise<bigint> {
        await judge(camera, 0)

        const clipID = await startAt(camera, placeOf(camera, 0))

        for (let index = 1; index <= last; index++) {
          await judge(camera, index)
        }

        await stopAt(camera, endOf(camera, last))

        return clipID
      }

      // Every object of such a camera's clip in the first folder, by folder, each track's in its own order: its opening playlist, its initialization
      // segment, its segments from the first and its closing playlist.
      function clipObjects(segments: number): Record<string, string[]> {
        return {
          session_1: ['session_1/index.m3u8'],
          ...Object.fromEntries(TRACKS.map(track => [
            `session_1/${track}`,
            [
              `session_1/${track}/index.m3u8`,
              `session_1/${track}/${track}.init`,
              ...Array.from({ length: segments }, (_, index) => `session_1/${track}/segment_${1001 + index}.m4s`),
              `session_1/${track}/index.m3u8`,
            ],
          ])),
        }
      }

      // Each track's repeats of a clip, by the track's name, as the clip holds them.
      function repeatsOf(clip: unknown): Record<string, number> {
        const { tracks } = clip as { tracks: readonly { name: string, repeats: number }[] }

        return Object.fromEntries(tracks.map(({ name, repeats }) => [name, repeats]))
      }

      it('sends each track\'s objects in its own order beside the other tracks\', the other tracks\' segments going while the mid track\'s first '
        + 'segment is held, and the closing playlists once every track\'s last segment is answered', async () => {
        const held = deferred()

        await using camera = await levelCamera({
          answer: answers({
            'session_1/mid/segment_1001.m4s': [
              { status: 201, until: held.promise },
            ],
          }),
        })

        serveTracks(camera, 2)

        const clipID = await startThrough(camera, 1)

        // While the mid track's first segment waits on its answer, every other track sends each of its segments and no closing playlist goes.
        await eventually(() => expect(paths(camera)).toEqual(expect.arrayContaining(['high', 'low', 'audio1'].map(track => `session_1/${track}/segment_1002.m4s`))))

        expect(foldersOf(paths(camera))['session_1/mid']).toEqual(['session_1/mid/index.m3u8', 'session_1/mid/mid.init', 'session_1/mid/segment_1001.m4s'])
        expect(TRACKS.map(track => paths(camera).filter(path => path === `session_1/${track}/index.m3u8`))).toEqual(TRACKS.map(track => [
          `session_1/${track}/index.m3u8`,
        ]))
        held.resolve()

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(foldersOf(paths(camera))).toEqual(clipObjects(2))
        expect(paths(camera)[0]).toBe('session_1/index.m3u8')
        expect(paths(camera).slice(-4).toSorted()).toEqual(TRACKS.map(track => `session_1/${track}/index.m3u8`).toSorted())
      })

      it('sends no closing playlist while a level\'s opening playlist waits on its answer and the served track has drained to a Finalize, then that '
        + 'level\'s initialization segment and the closings', async () => {
        const put = vi.spyOn(IngestSession.prototype, 'put')
        const opening = deferred()

        await using camera = await clipCamera({
          answer: answers({
            'session_1/mid/index.m3u8': [
              { status: 201, until: opening.promise },
            ],
          }),
          recorded: HIGH_MEDIUM_AND_LOW,
        })

        // The mid level's run is open and settled past the clip's one fragment, its one fragment starting at that fragment's end and waiting there: the level
        // owes the clip its opening playlist and its initialization segment alone, which leaves the closing rule the one thing that holds the closings.
        serve(camera)
        openLevel(camera, 2, levelTrack(1280, 720))
        serveLevel(camera, 2, { decodeTime: FRAGMENT_TICKS, hangsFrom: 1 })

        const clipID = await startThrough(camera, 0)

        await answeredAt(put, 'session_1/high/segment_1001.m4s')
        await settle()

        const before = put.mock.calls.map(([path]) => path)

        opening.resolve()

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect([
          before.filter(path => path.endsWith('/index.m3u8')).toSorted(),
          foldersOf(paths(camera)),
          paths(camera).at(-3),
          paths(camera).slice(-2).toSorted(),
        ]).toEqual([
          ['session_1/high/index.m3u8', 'session_1/index.m3u8', 'session_1/mid/index.m3u8'],
          foldersOf([
            'session_1/index.m3u8',
            'session_1/high/index.m3u8',
            'session_1/high/high.init',
            'session_1/high/segment_1001.m4s',
            'session_1/high/index.m3u8',
            'session_1/mid/index.m3u8',
            'session_1/mid/mid.init',
            'session_1/mid/index.m3u8',
          ]),
          'session_1/mid/mid.init',
          ['session_1/high/index.m3u8', 'session_1/mid/index.m3u8'],
        ])
      })

      it('meets one lane\'s reset with the other lanes\' requests held as each lane\'s own failure, discarding that session once and opening one '
        + 'session for every lane, each track spending one repeat and the clip finalizing', async () => {
        const open = vi.spyOn(IngestSession, 'open')
        const dispose = vi.spyOn(IngestSession.prototype, Symbol.asyncDispose)
        const othersSent = deferred()

        await using camera = await levelCamera({
          answer: answers({
            'session_1/audio1/segment_1001.m4s': [
              { hold: true },
            ],
            'session_1/high/segment_1001.m4s': [
              { hold: true },
            ],
            'session_1/low/segment_1001.m4s': [
              { hold: true },
            ],
            'session_1/mid/segment_1001.m4s': [
              { status: 201, until: othersSent.promise },
            ],
            'session_1/mid/segment_1002.m4s': [
              { reset: http2.constants.NGHTTP2_INTERNAL_ERROR },
            ],
          }),
        })

        serveTracks(camera, 2)

        const clipID = await startThrough(camera, 1)
        // @ts-expect-error: private access
        const [clip] = camera.management.clips.keys()

        // The mid track's second segment goes, and its stream is reset, once every other track's first segment is in flight.
        await eventually(() => expect(paths(camera).filter(path => path.endsWith('/segment_1001.m4s'))).toHaveLength(4))
        othersSent.resolve()

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(repeatsOf(clip)).toEqual({ audio1: 1, high: 1, low: 1, mid: 1 })
        expect(open).toHaveBeenCalledTimes(2)

        const first = await open.mock.results[0].value

        expect(dispose.mock.contexts.filter(session => session === first)).toHaveLength(1)
        expect(['high', 'low', 'audio1'].map(track => paths(camera).filter(path => path === `session_1/${track}/segment_1001.m4s`).length)).toEqual([2, 2, 2])
        expect(paths(camera).filter(path => path === 'session_1/mid/segment_1002.m4s')).toHaveLength(2)
      })

      it('ends a clip with the CMAF error of a 400 on one track\'s segment, every other lane\'s request in flight canceled and sent again by none, its '
        + 'one CMAF error queued', async () => {
        const refused = deferred()

        await using camera = await levelCamera({
          answer: answers({
            'session_1/audio1/segment_1002.m4s': [
              { hold: true },
            ],
            'session_1/high/segment_1002.m4s': [
              { hold: true },
            ],
            'session_1/low/segment_1002.m4s': [
              { status: 400, until: refused.promise },
            ],
            'session_1/mid/segment_1002.m4s': [
              { hold: true },
            ],
          }),
        })

        serveTracks(camera, 2)

        const clipID = await startThrough(camera, 1)
        // @ts-expect-error: private access
        const [clip] = camera.management.clips.keys()

        await eventually(() => expect(paths(camera).filter(path => path.endsWith('/segment_1002.m4s'))).toHaveLength(4))
        refused.resolve()

        expect(await ended(camera, clipID)).toMatchObject({ cmafError: CMAFError.HTTP_BAD_REQUEST, type: CameraBufferEventType.CMAF_ERROR })
        await clip.settled()
        await eventually(() => expect(camera.mock.openSessions).toBe(0))

        expect((await clipEvents(camera, clipID)).map(({ type }) => type)).toEqual([CameraBufferEventType.CMAF_SESSION_START, CameraBufferEventType.CMAF_ERROR])
        expect(TRACKS.map(track => paths(camera).filter(path => path === `session_1/${track}/segment_1002.m4s`).length)).toEqual([1, 1, 1, 1])
        expect(paths(camera).filter(path => path.endsWith('/index.m3u8'))).toHaveLength(1 + TRACKS.length)
      })

      it.each([
        {
          close: async (_camera: ClipCamera, clip: { end: (cmafError?: CMAFError) => void }) => clip.end(CMAFError.CANCELED),
          how: 'its own end',
        },
        {
          close: async (camera: ClipCamera) => {
            camera.recordingService.updateCharacteristic(Characteristic.Active, false)
          },
          how: 'recording switched off',
        },
        {
          close: async (camera: ClipCamera) => await camera.management.destroy(),
          how: 'a destroy',
        },
      ])('ends a clip by $how with three lanes\' requests in flight, every lane ending, each late answer changing nothing and nothing rejecting', async ({
        close,
      }) => {
        const put = vi.spyOn(IngestSession.prototype, 'put')
        const late = deferred()

        await using camera = await levelCamera({
          answer: answers({
            'session_1/audio1/segment_1001.m4s': [
              { status: 201, until: late.promise },
            ],
            'session_1/low/segment_1001.m4s': [
              { status: 201, until: late.promise },
            ],
            'session_1/mid/segment_1001.m4s': [
              { status: 201, until: late.promise },
            ],
          }),
        })

        serveTracks(camera)
        await judge(camera, 0)

        const clipID = await startAt(camera, placeOf(camera, 0))
        // @ts-expect-error: private access
        const [clip] = camera.management.clips.keys()
        const enqueue = vi.spyOn(camera.management, 'enqueue')

        // The high track's lane waits once its segment is answered, while each other lane's segment waits on its answer.
        await answeredAt(put, 'session_1/high/segment_1001.m4s')
        await eventually(() => expect(paths(camera).filter(path => path.endsWith('/segment_1001.m4s'))).toHaveLength(4))

        const rejections = await unhandledRejections(async () => {
          const closing = close(camera, clip)

          expect(await Promise.race([
            clip.settled().then(() => 'settled'),
            sleep(2000).then(() => 'waiting'),
          ])).toBe('settled')
          await closing

          // @ts-expect-error: private access
          const answered = clip.tracks.map(({ segments }) => segments.length)

          late.resolve()
          await sleep(100)

          // @ts-expect-error: private access
          expect(clip.tracks.map(({ segments }) => segments.length)).toEqual(answered)
        })

        expect(rejections).toEqual([])
        expect(clip.state).toBe('ended')
        expect(enqueue.mock.calls.filter(([event]) => 'cmafSessionID' in event && event.cmafSessionID === clipID)).toHaveLength(1)
      })

      it('moves the folder at a 208 on the multivariant playlist before any track\'s object goes', async () => {
        await using camera = await levelCamera({
          answer: answers({
            'session_1/index.m3u8': [
              { status: 208 },
            ],
          }),
        })

        serveTracks(camera)

        const clipID = await startThrough(camera, 0)

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(paths(camera).slice(0, 2)).toEqual(['session_1/index.m3u8', 'session_2/index.m3u8'])
        expect(paths(camera).slice(2).filter(path => !path.startsWith('session_2/'))).toEqual([])
        expect(paths(camera)).toHaveLength(2 + (4 * TRACKS.length))
      })

      it('finishes the session once every lane\'s closing playlist is answered, the last answered a track\'s before the last listed', async () => {
        const put = vi.spyOn(IngestSession.prototype, 'put')
        const finish = IngestSession.prototype.finish
        const closed = deferred()
        const finishes: boolean[] = []
        let answered = false

        // Each finish is read with whether the high track's closing playlist had its answer when it began.
        vi.spyOn(IngestSession.prototype, 'finish').mockImplementation(async function (this: IngestSession): Promise<void> {
          finishes.push(answered)
          await finish.call(this)
        })

        await using camera = await levelCamera({
          answer: answers({
            'session_1/high/index.m3u8': [
              { status: 201 },
              { status: 201, until: closed.promise },
            ],
          }),
        })

        serveTracks(camera)

        const clipID = await startThrough(camera, 0)

        await eventually(() => expect(paths(camera).filter(path => path.endsWith('/index.m3u8'))).toHaveLength(1 + (2 * TRACKS.length)))

        for (const track of ['mid', 'low', 'audio1']) {
          await answeredAt(put, `session_1/${track}/index.m3u8`)
        }

        expect(finishes).toEqual([])
        answered = true
        closed.resolve()

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(finishes).toEqual([true])
      })

      it('wakes every waiting lane at a change, each sending its closing playlist at a Stop that comes once every segment is answered', async () => {
        const put = vi.spyOn(IngestSession.prototype, 'put')

        await using camera = await levelCamera()

        serveTracks(camera)
        await judge(camera, 0)

        const clipID = await startAt(camera, placeOf(camera, 0))

        for (const track of TRACKS) {
          await answeredAt(put, `session_1/${track}/segment_1001.m4s`)
        }

        await stopAt(camera, endOf(camera, 0))

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(foldersOf(paths(camera))).toEqual(clipObjects(1))
      })

      it('reports a fragment sent once every lane has answered its segments of it and every level is settled for it', async () => {
        const put = vi.spyOn(IngestSession.prototype, 'put')
        const sent = vi.spyOn(ServedReader.prototype, 'sent')
        const held = deferred()

        await using camera = await levelCamera({
          answer: answers({
            'session_1/mid/segment_1001.m4s': [
              { status: 201, until: held.promise },
            ],
          }),
        })

        // The low level's fragment of the first served fragment arrives late, its run not yet settled for that fragment.
        serveWithSound(camera)
        serveLevel(camera, 2, { decodeTime: 0n, hangsFrom: 0 })
        await judge(camera, 0)

        const clipID = await startAt(camera, placeOf(camera, 0))

        for (const track of ['high', 'audio1']) {
          await answeredAt(put, `session_1/${track}/segment_1001.m4s`)
        }

        await eventually(() => expect(paths(camera)).toContain('session_1/mid/segment_1001.m4s'))

        expect(sent).not.toHaveBeenCalled()
        held.resolve()
        await answeredAt(put, 'session_1/mid/segment_1001.m4s')

        expect(sent).not.toHaveBeenCalled()
        serveLevel(camera, 3, { decodeTime: 0n, hangsFrom: 0 })
        await answeredAt(put, 'session_1/low/segment_1001.m4s')
        await eventually(() => expect(sent.mock.calls.map(([index]) => index)).toEqual([0]))
        await stopAt(camera, endOf(camera, 0))

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      })

      it('spends the multivariant playlist\'s repeats from the served track\'s budget alone', async () => {
        const put = vi.spyOn(IngestSession.prototype, 'put')
        const refused = deferred()

        await using camera = await levelCamera({
          answer: answers({
            'session_1/high/segment_1001.m4s': [
              { status: 503, until: refused.promise },
              { status: 503 },
            ],
            'session_1/index.m3u8': [
              { status: 503 },
            ],
          }),
        })

        serveTracks(camera)
        await judge(camera, 0)

        const clipID = await startAt(camera, placeOf(camera, 0))
        // @ts-expect-error: private access
        const [clip] = camera.management.clips.keys()

        // The served track's refusals come once every other track has sent its segment, which leaves each refusal that track's alone.
        for (const track of ['mid', 'low', 'audio1']) {
          await answeredAt(put, `session_1/${track}/segment_1001.m4s`)
        }

        refused.resolve()

        expect(await ended(camera, clipID)).toMatchObject({ cmafError: CMAFError.HTTP_SERVICE_UNAVAILABLE, type: CameraBufferEventType.CMAF_ERROR })
        expect(paths(camera).filter(path => path === 'session_1/index.m3u8')).toHaveLength(2)
        expect(paths(camera).filter(path => path === 'session_1/high/segment_1001.m4s')).toHaveLength(2)
        expect(repeatsOf(clip)).toEqual({ audio1: 0, high: 2, low: 0, mid: 0 })
      })

      it('leaves the session another lane opened alone when a lane reads the failure of the session before it late, the clip finalizing on it', async () => {
        const open = vi.spyOn(IngestSession, 'open')
        const finish = IngestSession.prototype.finish
        const othersSent = deferred()
        const late = deferred()
        const resent = deferred()
        let reads = 0

        // The second lane to read the first session's failure reads it only once every other lane has sent again on the new session.
        vi.spyOn(IngestSession.prototype, 'finish').mockImplementation(async function (this: IngestSession): Promise<void> {
          reads++

          if (reads === 2) {
            await late.promise
          }

          await finish.call(this)
        })

        await using camera = await levelCamera({
          answer: answers({
            'session_1/audio1/segment_1001.m4s': [
              { hold: true },
              { status: 201, until: resent.promise },
            ],
            'session_1/high/segment_1001.m4s': [
              { hold: true },
              { status: 201, until: resent.promise },
            ],
            'session_1/low/segment_1001.m4s': [
              { hold: true },
              { status: 201, until: resent.promise },
            ],
            'session_1/mid/segment_1001.m4s': [
              { status: 201, until: othersSent.promise },
            ],
            'session_1/mid/segment_1002.m4s': [
              { reset: http2.constants.NGHTTP2_INTERNAL_ERROR },
              { status: 201, until: resent.promise },
            ],
          }),
        })

        serveTracks(camera, 2)

        const clipID = await startThrough(camera, 1)

        await eventually(() => expect(paths(camera).filter(path => path.endsWith('/segment_1001.m4s'))).toHaveLength(4))
        othersSent.resolve()

        // Every other lane sends again on the new session, its object in flight, before the late lane reads the first session's failure.
        await eventually(() => expect(paths(camera).filter(path => path.includes('/segment_'))).toHaveLength(8))
        late.resolve()
        await settle()
        await settle()
        resent.resolve()

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(open).toHaveBeenCalledTimes(2)
        expect(TRACKS.map(track => paths(camera).filter(path => path === `session_1/${track}/index.m3u8`).length)).toEqual([2, 2, 2, 2])
      })

      it('meets a GOAWAY with every lane\'s request in flight as each lane\'s failure, each track spending one repeat on one new session', async () => {
        const open = vi.spyOn(IngestSession, 'open')

        await using camera = await levelCamera({
          answer: answers(Object.fromEntries(TRACKS.map(track => [
            `session_1/${track}/segment_1001.m4s`,
            [
              { hold: true } as const,
            ],
          ]))),
        })

        serveTracks(camera)

        const clipID = await startThrough(camera, 0)
        // @ts-expect-error: private access
        const [clip] = camera.management.clips.keys()

        await eventually(() => expect(paths(camera).filter(path => path.endsWith('/segment_1001.m4s'))).toHaveLength(4))
        camera.mock.goaway()

        expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(repeatsOf(clip)).toEqual({ audio1: 1, high: 1, low: 1, mid: 1 })
        expect(open).toHaveBeenCalledTimes(2)
        expect(TRACKS.map(track => paths(camera).filter(path => path === `session_1/${track}/segment_1001.m4s`).length)).toEqual([2, 2, 2, 2])
      })

      it('reads an open every waiting lane shares that fails as each of those lanes\' own failure, each spending one repeat before one further open',
        async () => {
          const open = IngestSession.open.bind(IngestSession)
          const put = IngestSession.prototype.put
          const parked = deferred()
          const joined = deferred()
          let opened = 0

          // The first session carries the multivariant playlist alone: each lane's first object waits until that session has ended idle. The second
          // open waits until every lane has joined it, then fails.
          const opens = vi.spyOn(IngestSession, 'open').mockImplementation(async (sessionOptions) => {
            opened++

            if (opened === 2) {
              await joined.promise

              throw REFUSED_CONNECTION
            }

            return await open(sessionOptions)
          })
          const puts = vi.spyOn(IngestSession.prototype, 'put').mockImplementation(async function (this: IngestSession, ...object): Promise<IngestObject> {
            if (object[0] !== 'session_1/index.m3u8') {
              await parked.promise
            }

            return await put.apply(this, object)
          })

          await using camera = await levelCamera()

          serveTracks(camera)

          const clipID = await startThrough(camera, 0)
          // @ts-expect-error: private access
          const [clip] = camera.management.clips.keys()

          await answeredAt(puts, 'session_1/index.m3u8')

          const first: IngestSession = await opens.mock.results[0].value

          camera.mock.goaway()
          // @ts-expect-error: private access
          await eventually(() => expect(first.failure).toBeDefined())

          // Every lane reads the first session's idle end and needs a session, the second open, which fails once each lane waits on it.
          const lanesOpen = vi.spyOn(clip as unknown as { open: () => Promise<IngestSession> }, 'open')

          parked.resolve()
          await eventually(() => expect(lanesOpen).toHaveBeenCalledTimes(TRACKS.length))
          joined.resolve()

          expect((await ended(camera, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
          expect(repeatsOf(clip)).toEqual({ audio1: 1, high: 1, low: 1, mid: 1 })
          expect(opens).toHaveBeenCalledTimes(3)
          expect(foldersOf(paths(camera))).toEqual(clipObjects(1))
        })
    })

    describe('a clip\'s five minutes', () => {
      // A fragment of seven seconds on the clip camera's video timescale, which does not divide five minutes.
      const SEVEN_SECONDS = 7n * 90000n

      // The place whole seconds after the place of a fragment of the camera's recording, its first unless named.
      function after(camera: Pick<ClipCamera, 'recording'>, seconds: number, index = 0): bigint {
        return BigInt.asUintN(64, placeOf(camera, index) + (BigInt(seconds) << 32n))
      }

      // Serves fragments one at a time, each judged Should Record once it is served, as a hub judges a recording it watches.
      async function serveLive(camera: ClipCamera, count: number, ticks = FRAGMENT_TICKS): Promise<void> {
        for (let fragment = 0; fragment < count; fragment++) {
          serve(camera, 1, ticks)
          await judge(camera, camera.served.length - 1)
        }
      }

      // A clip a hub's Start opens at the camera's first fragment, the fragments after it served live through the index given.
      async function liveClip(camera: ClipCamera, through: number, ticks = FRAGMENT_TICKS): Promise<bigint> {
        serve(camera, 1, ticks)
        await judge(camera, 0)

        const clipID = await startAt(camera, placeOf(camera, 0))

        await serveLive(camera, through, ticks)

        return clipID
      }

      // Serves a clip opened at the first fragment its fragments live through the one before the crossing fragment, and that fragment unjudged: the cut
      // queues the next clip's open as the clip reads it, and no verdict then waits behind that open on the management's queue.
      async function cutUnjudged(camera: ClipCamera): Promise<void> {
        await serveLive(camera, 74)
        serve(camera)
      }

      // Each event a management queued, read through a spy on its private enqueue, which sees an event a boundary that drops the queue leaves unread.
      function eventsOf(enqueue: MockInstance): unknown[] {
        return enqueue.mock.calls.map(([event]) => event)
      }

      // Adds a fragment of tier 2's level that begins half a second into the served fragment of the index given, which it hangs from, and answers its bytes:
      // the one hanging from a cut clip's last fragment ends at 300.5 seconds.
      function levelHalfIn(camera: ClipCamera, index: number): Buffer {
        return serveLevel(camera, 2, { decodeTime: (BigInt(index) * FRAGMENT_TICKS) + 45000n, hangsFrom: index }).bytes
      }

      it('ends a clip before the fragment that would end past its five minutes and carries the recording on in the next clip there, under the next '
        + 'number with its Session Start and its own start', async () => {
        await using camera = await clipCamera()

        expect(await liveClip(camera, 75)).toBe(1n)
        expect((await ended(camera, 1n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        await eventually(() => expect(paths(camera)).toContain('session_2/high/segment_1001.m4s'))

        expect(paths(camera).filter(path => path.startsWith('session_1/'))).toEqual([
          'session_1/index.m3u8',
          'session_1/high/index.m3u8',
          'session_1/high/high.init',
          ...segmentsOf(1n, 75),
          'session_1/high/index.m3u8',
        ])
        expect(segmentsOf(1n, 75).map(path => body(camera, path))).toEqual(camera.served.slice(0, 75))
        expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(75))
        expect(body(camera, 'session_2/high/segment_1001.m4s')).toEqual(camera.served[75])
        expect((await clipEvents(camera, 2n)).map(({ type }) => type)).toEqual([CameraBufferEventType.CMAF_SESSION_START])
        expect(RecordingProvisioning.load(USERNAME, CAMERA)?.clipMark).toBe(2n)
        expect(startOf(camera, 'session_2/index.m3u8')).toBe(new Date(WALL_CLOCK + 75 * 4 * 1000).toISOString())
      })

      it('never requests the fragment that crosses a clip\'s five minutes, even where a verdict lets it into the window before the clip reads it', async () => {
        await using camera = await clipCamera()

        serve(camera)
        await judge(camera, 0)

        expect(await startAt(camera, placeOf(camera, 0))).toBe(1n)

        // The fragments after the Start are served and judged at once, before the clip has read them.
        serve(camera, 80)
        await judge(camera, 80)

        expect((await ended(camera, 1n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(paths(camera).filter(path => path.startsWith('session_1/high/segment_'))).toEqual(segmentsOf(1n, 75))
        expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(75))
      })

      it('answers the hub\'s Stop at five minutes under the cut clip\'s Session ID with its Clip ID, changing nothing, and joins its Start under a new '
        + 'Session ID to the next clip, which that Session ID then stops', async () => {
        await using camera = await clipCamera()

        await liveClip(camera, 75)
        await eventually(() => expect(paths(camera)).toContain('session_2/index.m3u8'))

        expect(await stopAt(camera, after(camera, 300))).toBe(1n)
        expect(await startAt(camera, after(camera, 300), SESSION + 1n)).toBe(2n)

        await serveLive(camera, 2)

        expect(await stopAt(camera, endOf(camera, 77), BufferUploadStopAction.FINALIZE, SESSION + 1n)).toBe(2n)
        expect((await ended(camera, 2n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect((await ended(camera, 1n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(paths(camera).filter(path => path.startsWith('session_1/high/segment_'))).toEqual(segmentsOf(1n, 75))
        expect(segmentsOf(2n, 3).map(path => body(camera, path))).toEqual(camera.served.slice(75))
        expect(paths(camera).filter(path => path.startsWith('session_3/'))).toEqual([])
      })

      it('declares audio1 in the next clip of a recording whose sound ended before the cut, and sends that clip no audio segment', async () => {
        await using camera = await clipCamera({ sound: true })

        serveWithSound(camera)
        await judge(camera, 0)

        expect(await startAt(camera, placeOf(camera, 0))).toBe(1n)

        // The recording's sound ends after its tenth fragment: each later fragment carries its picture alone, as the recorder writes every segment once
        // Recording Audio Active turns off.
        for (let fragment = 1; fragment < 76; fragment++) {
          serveWithSound(camera, 1, { sound: fragment < 10 })
          await judge(camera, fragment)
        }

        await eventually(() => expect(paths(camera)).toContain('session_2/index.m3u8'))

        expect(await stopAt(camera, after(camera, 300))).toBe(1n)
        expect(await startAt(camera, after(camera, 300), SESSION + 1n)).toBe(2n)

        for (let fragment = 76; fragment < 78; fragment++) {
          serveWithSound(camera, 1, { sound: false })
          await judge(camera, fragment)
        }

        expect(await stopAt(camera, endOf(camera, 77), BufferUploadStopAction.FINALIZE, SESSION + 1n)).toBe(2n)
        expect((await ended(camera, 2n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect((await ended(camera, 1n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(paths(camera).filter(path => path.startsWith('session_1/audio1/segment_'))).toHaveLength(10)
        expect(foldersOf(paths(camera).filter(path => path.startsWith('session_2/')))).toEqual(foldersOf([
          'session_2/index.m3u8',
          'session_2/high/index.m3u8',
          'session_2/high/high.init',
          'session_2/audio1/index.m3u8',
          'session_2/audio1/audio1.init',
          ...segmentsOf(2n, 3),
          'session_2/high/index.m3u8',
          'session_2/audio1/index.m3u8',
        ]))
        expect(body(camera, 'session_2/audio1/index.m3u8').toString()).toBe(closingOf(ClipTrack.audio, []))
        expect(body(camera, 'session_2/index.m3u8').toString()).toContain('\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Camera Audio",DEFAULT=YES,'
          + 'CHANNELS="1",URI="audio1/index.m3u8"\n')
      })

      it('routes the hub\'s commands at five minutes by Session ID over fragments of seven seconds, which do not divide five minutes', async () => {
        await using camera = await clipCamera()

        await liveClip(camera, 42, SEVEN_SECONDS)
        await eventually(() => expect(paths(camera)).toContain('session_2/index.m3u8'))

        // Fragment 42 would end at 301 seconds, which is why the first clip ends at fragment 41's end, 294 seconds, and the next opens at fragment 42.
        expect(await stopAt(camera, after(camera, 300))).toBe(1n)
        expect(await startAt(camera, after(camera, 300), SESSION + 1n)).toBe(2n)

        await serveLive(camera, 1, SEVEN_SECONDS)

        expect(await stopAt(camera, after(camera, 308), BufferUploadStopAction.FINALIZE, SESSION + 1n)).toBe(2n)
        expect((await ended(camera, 2n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect((await ended(camera, 1n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(segmentsOf(1n, 42).map(path => body(camera, path))).toEqual(camera.served.slice(0, 42))
        expect(segmentsOf(2n, 2).map(path => body(camera, path))).toEqual(camera.served.slice(42))
        expect(paths(camera).filter(path => path.startsWith('session_2/high/segment_'))).toEqual(segmentsOf(2n, 2))
      })

      it('stops the next clip at a Stop under the cut clip\'s Session ID whose place lies past five minutes', async () => {
        await using camera = await clipCamera()

        await liveClip(camera, 75)
        await eventually(() => expect(paths(camera)).toContain('session_2/index.m3u8'))
        await serveLive(camera, 2)

        expect(await stopAt(camera, endOf(camera, 77))).toBe(2n)
        expect((await ended(camera, 2n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(segmentsOf(2n, 3).map(path => body(camera, path))).toEqual(camera.served.slice(75, 78))
        expect(body(camera, 'session_2/high/index.m3u8').toString()).toBe(closing(3))
      })

      it('carries a hub that writes its Stop and Start every five minutes through a third clip over fragments of seven seconds', async () => {
        await using camera = await clipCamera()

        await liveClip(camera, 42, SEVEN_SECONDS)
        await eventually(() => expect(paths(camera)).toContain('session_2/index.m3u8'))

        expect(await stopAt(camera, after(camera, 300))).toBe(1n)
        expect(await startAt(camera, after(camera, 300), SESSION + 1n)).toBe(2n)

        // The second clip, opened at 294 seconds, ends at fragment 83's end, 588 seconds, since fragment 84 would end at 595.
        await serveLive(camera, 42, SEVEN_SECONDS)
        await eventually(() => expect(paths(camera)).toContain('session_3/index.m3u8'))

        expect(await stopAt(camera, after(camera, 600), BufferUploadStopAction.FINALIZE, SESSION + 1n)).toBe(2n)
        expect(await startAt(camera, after(camera, 600), SESSION + 2n)).toBe(3n)

        await serveLive(camera, 1, SEVEN_SECONDS)

        expect(await stopAt(camera, after(camera, 602), BufferUploadStopAction.FINALIZE, SESSION + 2n)).toBe(3n)
        expect((await ended(camera, 3n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect((await ended(camera, 2n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect((await ended(camera, 1n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect([1n, 2n, 3n].map(clip => paths(camera).filter(path => path.startsWith(`session_${clip}/high/segment_`)).length)).toEqual([42, 42, 2])
        expect(segmentsOf(3n, 2).map(path => body(camera, path))).toEqual(camera.served.slice(84))
      })

      it('answers a hub\'s Start at five minutes only once the next clip\'s number is on disk, with that clip\'s Clip ID, the first clip closing at its '
        + 'bound meanwhile', async () => {
        const key = RecordingProvisioning.persistKey(USERNAME)

        await using held = await clipCamera()
        let writes: ReturnType<typeof holdWrites> | undefined

        await liveClip(held, 0)
        // The Start's mark save lands before the record's writes are held.
        await HAPStorage.storage().idle()

        try {
          writes = holdWrites(key)
          await cutUnjudged(held)
          await writes.reached

          let answered = false
          const start = startAt(held, after(held, 300), SESSION + 1n).finally(() => {
            answered = true
          })

          // The first clip sends its closing playlist while the number waits, and the hub's Start waits on the queue behind the open, as an event's
          // query would.
          await eventually(() => expect(paths(held).filter(path => path === 'session_1/high/index.m3u8')).toHaveLength(2))
          await settle()

          expect(answered).toBe(false)
          expect(paths(held).filter(path => path.startsWith('session_2/'))).toEqual([])

          writes.release()

          expect(await start).toBe(2n)
        } finally {
          writes?.restore()
          await HAPStorage.storage().settled(key)
        }

        expect((await ended(held, 1n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(paths(held).filter(path => path.startsWith('session_1/high/segment_'))).toEqual(segmentsOf(1n, 75))
        await eventually(() => expect(paths(held)).toContain('session_2/high/segment_1001.m4s'))
      })

      it('leaves the first clip cut and the next unopened when the next clip\'s number cannot be saved, raising the storage problem, the hub\'s Start '
        + 'opening a clip of its own and the chain answering for its tail', async () => {
        vi.useFakeTimers({
          shouldAdvanceTime: true,
          toFake: ['setTimeout', 'clearTimeout'],
        })
        vi.spyOn(console, 'warn').mockImplementation(() => undefined)

        const key = RecordingProvisioning.persistKey(USERNAME)
        const { problems, reporter } = problemsOf(CAMERA)

        await using failed = await clipCamera({ reporter })
        let failing: ReturnType<typeof failWrites> | undefined

        await liveClip(failed, 0)
        await HAPStorage.storage().idle()

        try {
          failing = failWrites(key, 'ENOSPC')
          await serveLive(failed, 75)

          expect((await ended(failed, 1n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
          await eventually(() => expect(problems).toEqual([
            {
              accessoryUUID: CAMERA,
              error: expect.objectContaining({ code: 'ENOSPC' }),
              kind: 'storage-failed',
              level: 'warning',
              sentence: expect.stringMatching(/^The camera could not save the number of its own next clip, /),
            },
          ]))
        } finally {
          failing?.restore()
          await HAPStorage.storage().settled(key)
        }

        expect(paths(failed).filter(path => !path.startsWith('session_1/'))).toEqual([])

        // The hub's Start opens a clip of its own, the number the failed save spent passed over.
        expect(await startAt(failed, after(failed, 300), SESSION + 1n)).toBe(3n)
        await eventually(() => expect(paths(failed)).toContain('session_3/high/segment_1001.m4s'))
        await vi.advanceTimersByTimeAsync(60 * 1000)

        await expect(stopAt(failed, after(failed, 300))).rejects.toBe(HAPStatus.RESOURCE_DOES_NOT_EXIST)
      })

      it.each([
        ['a Finalize', BufferUploadStopAction.FINALIZE],
        ['a Pause', BufferUploadStopAction.PAUSE],
      ] as const)('finalizes a cut clip at its cut when the next clip\'s number cannot be saved and a Stop with %s past five minutes under its Session ID '
        + 'comes while it still sends, the Stop answered its Clip ID and changing nothing', async (_name, action) => {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined)

        const key = RecordingProvisioning.persistKey(USERNAME)
        const { problems, reporter } = problemsOf(CAMERA)
        const answered = deferred()

        await using camera = await clipCamera({
          answer: answers({
            'session_1/high/segment_1075.m4s': [
              { status: 201, until: answered.promise },
            ],
          }),
          reporter,
        })
        let failing: ReturnType<typeof failWrites> | undefined

        await liveClip(camera, 0)
        await HAPStorage.storage().idle()

        try {
          failing = failWrites(key, 'ENOSPC')
          await serveLive(camera, 76)

          // The storage problem is the next open's refusal, after which the chain holds no pending open and the cut clip is its last.
          await eventually(() => expect(problems.map(({ kind }) => kind)).toEqual(['storage-failed']))
        } finally {
          failing?.restore()
          await HAPStorage.storage().settled(key)
        }

        // The cut clip's last segment waits for its answer, and the Stop names the end of the fragment after the one the next clip would have opened at.
        await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1075.m4s'))

        expect(await stopAt(camera, endOf(camera, 76), action)).toBe(1n)

        answered.resolve()

        expect((await ended(camera, 1n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(paths(camera).filter(path => path.startsWith('session_1/high/segment_'))).toEqual(segmentsOf(1n, 75))
        expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(75))
        expect(paths(camera).filter(path => !path.startsWith('session_1/'))).toEqual([])
      })

      it('finalizes a paused clip at its pause\'s stop when its resume names a fragment ending past its five minutes, the Start opening the next clip '
        + 'there under its own Session ID', async () => {
        const put = vi.spyOn(IngestSession.prototype, 'put')

        await using camera = await clipCamera()

        await liveClip(camera, 49)

        expect(await stopAt(camera, endOf(camera, 49), BufferUploadStopAction.PAUSE)).toBe(1n)
        await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1050.m4s'))
        await lastAnswered(put)
        await serveLive(camera, 26)

        expect(await startAt(camera, after(camera, 300))).toBe(2n)
        expect((await ended(camera, 1n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        await eventually(() => expect(paths(camera)).toContain('session_2/high/segment_1001.m4s'))

        expect(await stopAt(camera, endOf(camera, 75))).toBe(2n)
        expect((await ended(camera, 2n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(paths(camera).filter(path => path.startsWith('session_1/high/segment_'))).toEqual(segmentsOf(1n, 50))
        expect(body(camera, 'session_1/high/index.m3u8').toString()).toBe(closing(50))
        expect(segmentsOf(2n, 1).map(path => body(camera, path))).toEqual([camera.served[75]])
      })

      it('cuts a clip at the bound and hands the next clip a Stop that came before the crossing fragment with its place past the bound', async () => {
        await using camera = await clipCamera()

        await liveClip(camera, 74)

        // The Stop names 310 seconds while the fragments served end at 300, which is why the clip keeps its place until the cut hands it on.
        expect(await stopAt(camera, after(camera, 310))).toBe(1n)
        await serveLive(camera, 3)

        expect((await ended(camera, 1n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect((await ended(camera, 2n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(paths(camera).filter(path => path.startsWith('session_1/high/segment_'))).toEqual(segmentsOf(1n, 75))
        expect(segmentsOf(2n, 2).map(path => body(camera, path))).toEqual(camera.served.slice(75, 77))
        expect(paths(camera).filter(path => path.startsWith('session_2/high/segment_'))).toEqual(segmentsOf(2n, 2))
      })

      it('hands the next clip a Stop that runs while that clip\'s open still waits on the queue, its place past the hub\'s own cut', async () => {
        const key = RecordingProvisioning.persistKey(USERNAME)

        await using camera = await clipCamera()
        let writes: ReturnType<typeof holdWrites> | undefined

        await liveClip(camera, 74)
        // The Start's mark save lands before the record's writes are held.
        await HAPStorage.storage().idle()

        try {
          writes = holdWrites(key)

          // Another session's Start holds the queue on its number's save and the Stop waits behind it. The crossing fragment then cuts the clip, which
          // queues the camera's own open behind the Stop.
          const other = startAt(camera, placeOf(camera, 74), SESSION + 9n)

          await writes.reached

          const stop = stopAt(camera, after(camera, 310))

          await settle()
          serve(camera)
          await settle()
          writes.release()

          expect(await other).toBe(2n)
          expect(await stop).toBe(1n)
        } finally {
          writes?.restore()
          await HAPStorage.storage().settled(key)
        }

        await serveLive(camera, 3)

        expect((await ended(camera, 1n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect((await ended(camera, 3n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(paths(camera).filter(path => path.startsWith('session_3/high/segment_'))).toEqual(segmentsOf(3n, 2))
      })

      it.each([
        [
          'recording switched off',
          (camera: ClipCamera): void => {
            camera.recordingService.updateCharacteristic(Characteristic.Active, false)
          },
        ],
        [
          'a factory reset',
          (camera: ClipCamera): void => {
            camera.management.handleFactoryReset()
            camera.feed.clear()
          },
        ],
        [
          'a context naming another identity',
          (camera: ClipCamera): void => {
            camera.management.handleAccessoryContext(context(OTHER_USERNAME))
          },
        ],
        [
          'a destroy',
          async (camera: ClipCamera): Promise<void> => {
            await camera.management.destroy()
          },
        ],
      ] as const)('ends a cut clip still sending and its next clip with CMAF Error CANCELED at %s, each queuing its event, and settles both', async (_name, boundary) => {
        await using camera = await clipCamera({
          answer: answers({
            'session_1/high/segment_1075.m4s': [
              { hold: true },
            ],
          }),
        })

        await liveClip(camera, 75)
        await eventually(() => expect(paths(camera)).toEqual(expect.arrayContaining(['session_1/high/segment_1075.m4s', 'session_2/high/segment_1001.m4s'])))

        const clips = [
          // @ts-expect-error: private access
          ...camera.management.clips.keys(),
        ]
        const enqueue = vi.spyOn(camera.management, 'enqueue')

        expect(clips.map(({ state }) => state)).toEqual(['uploading', 'uploading'])
        await boundary(camera)
        await Promise.all(clips.map(async clip => await clip.settled()))

        expect(clips.map(({ state }) => state)).toEqual(['ended', 'ended'])
        expect(eventsOf(enqueue)).toEqual([1n, 2n].map(cmafSessionID => ({ cmafError: CMAFError.CANCELED, cmafSessionID, type: CameraBufferEventType.CMAF_ERROR })))
      })

      it('opens no next clip after a clip that ends on a failure, the hub\'s next Start opening one of its own', async () => {
        await using camera = await clipCamera({
          answer: answers({
            'session_2/high/segment_1001.m4s': [
              { status: 400 },
            ],
          }),
        })

        await liveClip(camera, 75)

        expect(await ended(camera, 2n)).toMatchObject({ cmafError: CMAFError.HTTP_BAD_REQUEST, type: CameraBufferEventType.CMAF_ERROR })

        await serveLive(camera, 75)
        await sleep(100)

        expect(paths(camera).filter(path => path.startsWith('session_3/'))).toEqual([])
        expect(await startAt(camera, after(camera, 600), SESSION + 1n)).toBe(3n)
        await eventually(() => expect(paths(camera)).toContain('session_3/high/segment_1001.m4s'))
        expect(body(camera, 'session_3/high/segment_1001.m4s')).toEqual(camera.served[150])
      })

      it('opens no next clip at a cut once a hub has cleared the publishing point while the cut clip runs, warning why once', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
        const events = captureDebugEvents('HAP-NodeJS:Camera:CMAFRecording')

        await using camera = await clipCamera()

        expect(await liveClip(camera, 74)).toBe(1n)
        await write(camera.management, Characteristic.CameraRecordingPublishingPoint, '', camera.connection)
        await serveLive(camera, 1)

        expect((await ended(camera, 1n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        await sleep(100)

        expect(events.filter(event => event.kind === 'next-clip-refused')).toMatchObject([
          {
            refusal: 'unprovisioned',
            sentence: 'The camera opens no next clip at fragment 75, because the camera holds no upload credential or no publishing point from a home hub.',
          },
        ])
        expect(warn.mock.calls).toEqual([
          ['No clip is uploaded, because the camera holds no upload credential or no publishing point from a home hub.'],
        ])
        expect(paths(camera).filter(path => !path.startsWith('session_1/'))).toEqual([])
      })

      it('refuses a Stop under any of a chain\'s Session IDs sixty seconds after its last clip ended, its clips gone from the ones the management holds', async () => {
        vi.useFakeTimers({
          shouldAdvanceTime: true,
          toFake: ['setTimeout', 'clearTimeout'],
        })

        await using camera = await clipCamera()

        await liveClip(camera, 75)
        await eventually(() => expect(paths(camera)).toContain('session_2/index.m3u8'))

        expect(await startAt(camera, after(camera, 300), SESSION + 1n)).toBe(2n)
        expect(await stopAt(camera, endOf(camera, 75), BufferUploadStopAction.FINALIZE, SESSION + 1n)).toBe(2n)
        expect((await ended(camera, 2n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect((await ended(camera, 1n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        // @ts-expect-error: private access
        expect(camera.management.clips.size).toBe(2)
        expect(await stopAt(camera, endOf(camera, 75))).toBe(1n)

        await vi.advanceTimersByTimeAsync(60 * 1000)

        for (const sessionID of [SESSION, SESSION + 1n]) {
          await expect(stopAt(camera, endOf(camera, 75), BufferUploadStopAction.FINALIZE, sessionID)).rejects.toBe(HAPStatus.RESOURCE_DOES_NOT_EXIST)
        }

        // @ts-expect-error: private access
        expect(camera.management.clips.size).toBe(0)
      })

      it('answers the hub\'s Start at five minutes with the next clip\'s Clip ID once a 208 has moved that clip\'s folder', async () => {
        await using camera = await clipCamera({
          answer: answers({
            'session_2/index.m3u8': [
              { status: 208 },
            ],
          }),
        })

        await liveClip(camera, 75)
        await eventually(() => expect(paths(camera)).toContain('session_3/high/segment_1001.m4s'))

        expect(await startAt(camera, after(camera, 300), SESSION + 1n)).toBe(2n)

        await serveLive(camera, 1)

        expect(await stopAt(camera, endOf(camera, 76), BufferUploadStopAction.FINALIZE, SESSION + 1n)).toBe(2n)
        expect((await ended(camera, 2n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(segmentsOf(3n, 2).map(path => body(camera, path))).toEqual(camera.served.slice(75))
        expect(paths(camera).filter(path => path.startsWith('session_4/'))).toEqual([])
      })

      it('cuts a paused and resumed clip where its fragments pass five minutes from its first fragment\'s place, whatever the media it sent', async () => {
        const put = vi.spyOn(IngestSession.prototype, 'put')

        await using camera = await clipCamera()

        await liveClip(camera, 24)

        expect(await stopAt(camera, endOf(camera, 24), BufferUploadStopAction.PAUSE)).toBe(1n)
        await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1025.m4s'))
        await lastAnswered(put)
        await serveLive(camera, 13)

        expect(await startAt(camera, after(camera, 150))).toBe(1n)

        await serveLive(camera, 38)

        expect((await ended(camera, 1n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        await eventually(() => expect(paths(camera)).toContain('session_2/high/segment_1001.m4s'))

        // The clip sent fragments 0 to 24 and 37 to 74, 252 seconds of media, and fragment 75 would end at 304 seconds from its first place.
        expect(segmentsOf(1n, 63).map(path => body(camera, path))).toEqual([
          ...camera.served.slice(0, 25),
          ...camera.served.slice(37, 75),
        ])
        expect(paths(camera).filter(path => path.startsWith('session_1/high/segment_'))).toHaveLength(63)
        expect(body(camera, 'session_2/high/segment_1001.m4s')).toEqual(camera.served[75])
      })

      it.each([
        [
          'a context naming another identity',
          (camera: ClipCamera): void => {
            camera.management.handleAccessoryContext(context(OTHER_USERNAME))
          },
        ],
        [
          'recording switched off and on',
          (camera: ClipCamera): void => {
            camera.recordingService.updateCharacteristic(Characteristic.Active, false)
            camera.recordingService.updateCharacteristic(Characteristic.Active, true)
          },
        ],
        [
          'a destroy',
          async (camera: ClipCamera): Promise<void> => {
            await camera.management.destroy()
          },
        ],
        [
          'a factory reset',
          (camera: ClipCamera): void => {
            camera.management.handleFactoryReset()
            camera.feed.clear()
          },
        ],
        [
          'a clear of the served recordings',
          (camera: ClipCamera): void => {
            camera.feed.clear()
          },
        ],
      ] as const)('opens no next clip when %s comes while its number waits for the disk', async (_name, boundary) => {
        await using camera = await clipCamera()
        const key = RecordingProvisioning.persistKey(USERNAME)
        let writes: ReturnType<typeof holdWrites> | undefined
        const enqueue = vi.spyOn(camera.management, 'enqueue')

        await liveClip(camera, 0)
        // The Start's mark save lands before the record's writes are held.
        await HAPStorage.storage().idle()

        const rejections = await unhandledRejections(async () => {
          try {
            writes = holdWrites(key)
            await cutUnjudged(camera)
            await writes.reached
            await boundary(camera)
            writes.release()
          } finally {
            writes?.restore()
            await HAPStorage.storage().settled(key)
          }
        })

        expect(rejections).toEqual([])
        expect(paths(camera).filter(path => !path.startsWith('session_1/'))).toEqual([])
        expect(eventsOf(enqueue).filter(event => (event as { cmafSessionID?: bigint }).cmafSessionID === 2n)).toEqual([])
        expect(RecordingProvisioning.load(USERNAME, CAMERA)?.clipMark).toBe(2n)
      })

      it('opens its own clip at a Start under a new Session ID that names a later recording inside the next clip\'s five minutes', async () => {
        await using camera = await clipCamera()

        await liveClip(camera, 75)
        await eventually(() => expect(paths(camera)).toContain('session_2/index.m3u8'))
        begin(camera, WALL_CLOCK + 301 * 1000)
        serve(camera)
        await judge(camera, 0)

        expect(await startAt(camera, placeOf(camera, 0), SESSION + 1n)).toBe(3n)
        await eventually(() => expect(paths(camera)).toContain('session_3/high/segment_1001.m4s'))
        expect(body(camera, 'session_3/high/segment_1001.m4s')).toEqual(camera.served[0])
      })

      it('stops the next clip at a Stop under the cut clip\'s Session ID at seven minutes, and opens a clip of its own at a later Start under a new '
        + 'Session ID inside the stopped clip\'s five minutes', async () => {
        // The next clip's first segment is answered late, which is why it still holds its stop when the later Start comes.
        await using camera = await clipCamera({
          answer: answers({
            'session_2/high/segment_1001.m4s': [
              { delay: 1500, status: 201 },
            ],
          }),
        })

        await liveClip(camera, 75)
        await eventually(() => expect(paths(camera)).toContain('session_2/high/segment_1001.m4s'))
        await serveLive(camera, 29)

        expect(await stopAt(camera, after(camera, 420))).toBe(2n)

        await serveLive(camera, 6)

        expect(await startAt(camera, after(camera, 440), SESSION + 1n)).toBe(3n)
        expect((await ended(camera, 2n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(segmentsOf(2n, 30).map(path => body(camera, path))).toEqual(camera.served.slice(75, 105))
        expect(body(camera, 'session_3/high/segment_1001.m4s')).toEqual(camera.served[110])
      })

      it('opens the next clip holding the stop of a StartAndStop past five minutes with its action, finalizing there', async () => {
        await using camera = await clipCamera()

        serve(camera)
        await judge(camera, 0)

        expect(await command(camera, {
          command: BufferUploadCommandType.START_AND_STOP,
          sessionID: SESSION,
          start: placeOf(camera, 0),
          stop: after(camera, 320),
          stopAction: BufferUploadStopAction.FINALIZE,
        })).toBe(1n)

        await serveLive(camera, 80)

        expect((await ended(camera, 1n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect((await ended(camera, 2n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(paths(camera).filter(path => path.startsWith('session_1/high/segment_'))).toEqual(segmentsOf(1n, 75))
        expect(segmentsOf(2n, 5).map(path => body(camera, path))).toEqual(camera.served.slice(75, 80))
        expect(body(camera, 'session_2/high/index.m3u8').toString()).toBe(closing(5))
      })

      it('pauses and resumes the next clip, joined by no Start, at commands under the cut clip\'s Session ID past five minutes', async () => {
        const put = vi.spyOn(IngestSession.prototype, 'put')

        await using camera = await clipCamera()

        await liveClip(camera, 75)
        await eventually(() => expect(paths(camera)).toContain('session_2/index.m3u8'))
        await serveLive(camera, 29)

        expect(await stopAt(camera, after(camera, 420), BufferUploadStopAction.PAUSE)).toBe(2n)
        await eventually(() => expect(paths(camera)).toContain('session_2/high/segment_1030.m4s'))
        await lastAnswered(put)
        await serveLive(camera, 6)

        expect(await startAt(camera, after(camera, 440))).toBe(2n)
        await eventually(() => expect(paths(camera)).toContain('session_2/high/segment_1031.m4s'))
        expect(await stopAt(camera, endOf(camera, 110))).toBe(2n)
        expect((await ended(camera, 2n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(segmentsOf(2n, 31).map(path => body(camera, path))).toEqual([
          ...camera.served.slice(75, 105),
          camera.served[110],
        ])
      })

      it('sets the stop of the next clip, joined by no Start, at a StartAndStop under the cut clip\'s Session ID past five minutes', async () => {
        await using camera = await clipCamera()

        await liveClip(camera, 75)
        await eventually(() => expect(paths(camera)).toContain('session_2/index.m3u8'))
        await serveLive(camera, 3)

        expect(await command(camera, {
          command: BufferUploadCommandType.START_AND_STOP,
          sessionID: SESSION,
          start: after(camera, 310),
          stop: endOf(camera, 78),
          stopAction: BufferUploadStopAction.FINALIZE,
        })).toBe(2n)
        expect((await ended(camera, 2n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(segmentsOf(2n, 4).map(path => body(camera, path))).toEqual(camera.served.slice(75, 79))
        expect(body(camera, 'session_2/high/index.m3u8').toString()).toBe(closing(4))
      })

      it('joins a Start under a new Session ID to the clip the camera opened whose first place lies nearest it, of two open on one recording', async () => {
        await using camera = await clipCamera()

        serve(camera, 11)
        await judge(camera, 0)

        expect(await startAt(camera, placeOf(camera, 0))).toBe(1n)

        await judge(camera, 10)

        expect(await startAt(camera, placeOf(camera, 10), SESSION + 1n)).toBe(2n)

        await serveLive(camera, 75)
        await eventually(() => expect(paths(camera)).toEqual(expect.arrayContaining(['session_3/high/segment_1001.m4s', 'session_4/high/segment_1001.m4s'])))

        expect(body(camera, 'session_3/high/segment_1001.m4s')).toEqual(camera.served[75])
        expect(body(camera, 'session_4/high/segment_1001.m4s')).toEqual(camera.served[85])
        expect(await startAt(camera, placeOf(camera, 85), SESSION + 2n)).toBe(4n)
      })

      it('joins a Start under a new Session ID a second before the next clip\'s first place, inside half that clip\'s first fragment, to the next clip, '
        + 'opening no third', async () => {
        await using camera = await clipCamera()

        await liveClip(camera, 75)
        await eventually(() => expect(paths(camera)).toContain('session_2/index.m3u8'))

        // Fragment 75, the next clip's first, opens at 300 seconds and lasts four, which is why a Start at 299 seconds lies inside half of it.
        expect(await startAt(camera, after(camera, 299), SESSION + 1n)).toBe(2n)

        await serveLive(camera, 1)

        expect(await stopAt(camera, endOf(camera, 76), BufferUploadStopAction.FINALIZE, SESSION + 1n)).toBe(2n)
        expect((await ended(camera, 2n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(segmentsOf(2n, 2).map(path => body(camera, path))).toEqual(camera.served.slice(75, 77))
        expect(paths(camera).filter(path => path.startsWith('session_3/'))).toEqual([])
      })

      it('answers a Stop under the cut clip\'s Session ID a second past five minutes, inside half the next clip\'s first fragment, with the cut clip\'s '
        + 'Clip ID, the next clip holding no stop', async () => {
        await using camera = await clipCamera()

        await liveClip(camera, 75)
        await eventually(() => expect(paths(camera)).toContain('session_2/index.m3u8'))

        expect(await stopAt(camera, after(camera, 301))).toBe(1n)

        // @ts-expect-error: private access
        const [, next] = camera.management.clips.keys()

        expect(next.bounded).toBe(false)

        // A Stop past the margin reaches the next clip, which has sent every fragment since its first.
        await serveLive(camera, 2)

        expect(await stopAt(camera, endOf(camera, 77))).toBe(2n)
        expect((await ended(camera, 2n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(segmentsOf(2n, 3).map(path => body(camera, path))).toEqual(camera.served.slice(75, 78))
        expect(body(camera, 'session_2/high/index.m3u8').toString()).toBe(closing(3))
      })

      it('answers a Stop under the cut clip\'s Session ID sixty seconds after the next clip failed while the cut clip still sends, and cancels the cut '
        + 'clip at a destroy', async () => {
        vi.useFakeTimers({
          shouldAdvanceTime: true,
          toFake: ['setTimeout', 'clearTimeout'],
        })

        await using camera = await clipCamera({
          answer: answers({
            'session_1/high/segment_1075.m4s': [
              { hold: true },
            ],
            'session_2/high/segment_1001.m4s': [
              { status: 400 },
            ],
          }),
        })

        await liveClip(camera, 75)

        expect(await ended(camera, 2n)).toMatchObject({ cmafError: CMAFError.HTTP_BAD_REQUEST, type: CameraBufferEventType.CMAF_ERROR })
        await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1075.m4s'))
        // The chain's tail is sixty seconds, and a chain whose cut clip still sends has not begun it.
        await vi.advanceTimersByTimeAsync(60 * 1000)

        expect(await stopAt(camera, endOf(camera, 74))).toBe(1n)

        const enqueue = vi.spyOn(camera.management, 'enqueue')

        await camera.management.destroy()

        expect(eventsOf(enqueue)).toEqual([
          { cmafError: CMAFError.CANCELED, cmafSessionID: 1n, type: CameraBufferEventType.CMAF_ERROR },
        ])
      })

      it('keeps a paused clip paused, sending no closing playlist, when its resume on a fragment ending past five minutes is refused for a clip number '
        + 'that cannot be saved', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined)

        const put = vi.spyOn(IngestSession.prototype, 'put')
        const key = RecordingProvisioning.persistKey(USERNAME)

        await using camera = await clipCamera()
        let failing: ReturnType<typeof failWrites> | undefined

        await liveClip(camera, 49)

        expect(await stopAt(camera, endOf(camera, 49), BufferUploadStopAction.PAUSE)).toBe(1n)
        await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1050.m4s'))
        await lastAnswered(put)
        await serveLive(camera, 26)
        await HAPStorage.storage().idle()

        try {
          failing = failWrites(key, 'ENOSPC')
          await expect(startAt(camera, after(camera, 300))).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
        } finally {
          failing?.restore()
          await HAPStorage.storage().settled(key)
        }

        await sleep(100)

        // @ts-expect-error: private access
        const [clip] = camera.management.clips.keys()

        expect(clip.state).toBe('paused')
        expect(paths(camera).filter(path => path === 'session_1/high/index.m3u8')).toHaveLength(1)
        expect(paths(camera).filter(path => !path.startsWith('session_1/'))).toEqual([])
      })

      it('opens nothing at a resume on a fragment ending past five minutes when recording is switched off and on while the next clip\'s number waits '
        + 'for the disk', async () => {
        const put = vi.spyOn(IngestSession.prototype, 'put')
        const key = RecordingProvisioning.persistKey(USERNAME)

        await using camera = await clipCamera()
        const enqueue = vi.spyOn(camera.management, 'enqueue')
        let writes: ReturnType<typeof holdWrites> | undefined

        await liveClip(camera, 49)

        expect(await stopAt(camera, endOf(camera, 49), BufferUploadStopAction.PAUSE)).toBe(1n)
        await eventually(() => expect(paths(camera)).toContain('session_1/high/segment_1050.m4s'))
        await lastAnswered(put)
        await serveLive(camera, 26)
        await HAPStorage.storage().idle()

        try {
          writes = holdWrites(key)

          const start = startAt(camera, after(camera, 300))

          await writes.reached
          camera.recordingService.updateCharacteristic(Characteristic.Active, false)
          camera.recordingService.updateCharacteristic(Characteristic.Active, true)
          writes.release()

          await expect(start).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
        } finally {
          writes?.restore()
          await HAPStorage.storage().settled(key)
        }

        await sleep(100)

        expect(paths(camera).filter(path => !path.startsWith('session_1/'))).toEqual([])
        expect(eventsOf(enqueue).filter(event => (event as { cmafSessionID?: bigint }).cmafSessionID === 2n)).toEqual([])
      })

      it('joins a StartAndStop under a new Session ID at the next clip\'s first place to the next clip, which finalizes at its stop, opening no third', async () => {
        await using camera = await clipCamera()

        await liveClip(camera, 75)
        await eventually(() => expect(paths(camera)).toContain('session_2/index.m3u8'))

        // The stop names fragment 79's end, 320 seconds, before that fragment is served.
        expect(await command(camera, {
          command: BufferUploadCommandType.START_AND_STOP,
          sessionID: SESSION + 1n,
          start: placeOf(camera, 75),
          stop: after(camera, 320),
          stopAction: BufferUploadStopAction.FINALIZE,
        })).toBe(2n)

        await serveLive(camera, 4)

        expect((await ended(camera, 2n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(segmentsOf(2n, 5).map(path => body(camera, path))).toEqual(camera.served.slice(75, 80))
        expect(body(camera, 'session_2/high/index.m3u8').toString()).toBe(closing(5))
        expect(paths(camera).filter(path => path.startsWith('session_3/'))).toEqual([])
      })

      it('keeps no fragment in a cut clip that ends with its last segment in flight, no field of the clip or of its tracks holding one', async () => {
        await using camera = await clipCamera({
          answer: answers({
            'session_1/high/segment_1075.m4s': [
              { hold: true },
            ],
          }),
        })

        await liveClip(camera, 75)
        await eventually(() => expect(paths(camera)).toEqual(expect.arrayContaining(['session_1/high/segment_1075.m4s', 'session_2/high/segment_1001.m4s'])))

        // @ts-expect-error: private access
        const [clip] = camera.management.clips.keys()

        camera.recordingService.updateCharacteristic(Characteristic.Active, false)
        await clip.settled()

        // A fragment's bytes, or a fragment the clip read with its segments, standing alone or in a list.
        const holdsFragment = (value: unknown): boolean => Array.isArray(value)
          ? value.some(holdsFragment)
          : Buffer.isBuffer(value) || (typeof value === 'object' && value !== null && Object.hasOwn(value, 'fragment') && Object.hasOwn(value, 'segments'))
        // @ts-expect-error: private access
        const { pending, requested, tracks } = clip

        expect(clip.state).toBe('ended')
        expect([pending, requested]).toEqual([[], []])
        expect([clip, ...tracks!].flatMap(holder => Object.entries(holder).filter(([, value]) => holdsFragment(value)).map(([name]) => name))).toEqual([])
      })

      it('hands the next clip the stop of a StartAndStop under the cut clip\'s Session ID that runs while that clip\'s open still waits on the queue, '
        + 'the next clip finalizing there', async () => {
        const key = RecordingProvisioning.persistKey(USERNAME)

        await using camera = await clipCamera()
        let writes: ReturnType<typeof holdWrites> | undefined

        await liveClip(camera, 74)
        // The Start's mark save lands before the record's writes are held.
        await HAPStorage.storage().idle()

        try {
          writes = holdWrites(key)

          // Another session's Start holds the queue on its number's save and the StartAndStop waits behind it, its place past the hub's own cut and its
          // stop at fragment 79's end, 320 seconds. The crossing fragment then cuts the clip, which queues the camera's own open behind the StartAndStop.
          const other = startAt(camera, placeOf(camera, 74), SESSION + 9n)

          await writes.reached

          const both = command(camera, {
            command: BufferUploadCommandType.START_AND_STOP,
            sessionID: SESSION,
            start: after(camera, 304),
            stop: after(camera, 320),
            stopAction: BufferUploadStopAction.FINALIZE,
          })

          await settle()
          serve(camera)
          await settle()
          writes.release()

          expect(await other).toBe(2n)
          expect(await both).toBe(1n)
        } finally {
          writes?.restore()
          await HAPStorage.storage().settled(key)
        }

        await serveLive(camera, 4)

        expect((await ended(camera, 3n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect(segmentsOf(3n, 5).map(path => body(camera, path))).toEqual(camera.served.slice(75, 80))
        expect(body(camera, 'session_3/high/index.m3u8').toString()).toBe(closing(5))
      })

      it('carries a level whose run opens after a clip\'s multivariant playlist in the next clip alone, which lists it at the cut though no segment of its '
        + 'first fragment has closed', async () => {
        await using camera = await clipCamera({
          recorded: recordedOf([
            [1, CameraVideoQuality.HIGH],
            [2, CameraVideoQuality.MEDIUM],
          ]),
        })

        expect(await liveClip(camera, 73)).toBe(1n)
        await eventually(() => expect(paths(camera)).toContain('session_1/index.m3u8'))

        // The level's run opens after the fragments served, and its one fragment, which settles them, hangs from the cut clip's last.
        openLevel(camera, 2, levelTrack(1280, 720))
        serve(camera)
        serveLevel(camera, 2, { decodeTime: 74n * FRAGMENT_TICKS, hangsFrom: 74 })
        await judge(camera, 74)
        await serveLive(camera, 1)

        expect((await ended(camera, 1n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        await eventually(() => expect(foldersOf(paths(camera).filter(path => path.startsWith('session_2/')))).toEqual(foldersOf([
          'session_2/index.m3u8',
          'session_2/high/index.m3u8',
          'session_2/high/high.init',
          'session_2/mid/index.m3u8',
          'session_2/mid/mid.init',
          'session_2/high/segment_1001.m4s',
        ])))

        expect(paths(camera).filter(path => path.startsWith('session_1/mid/'))).toEqual([])
        expect(body(camera, 'session_2/index.m3u8').toString()).toContain('\nmid/index.m3u8\n')
      })

      it('sends each level fragment in the clip of the served fragment it hangs from, the cut clip leaving out a level segment that would end past five '
        + 'minutes and the next clip\'s level beginning at its next fragment', async () => {
        await using camera = await clipCamera({
          recorded: recordedOf([
            [1, CameraVideoQuality.HIGH],
            [2, CameraVideoQuality.MEDIUM],
          ]),
        })
        const levels: Buffer[] = []

        serve(camera)
        openLevel(camera, 2, levelTrack(1280, 720))
        levels.push(levelHalfIn(camera, 0))
        await judge(camera, 0)

        expect(await startAt(camera, placeOf(camera, 0))).toBe(1n)

        for (let index = 1; index <= 75; index++) {
          serve(camera)
          levels.push(levelHalfIn(camera, index))
          await judge(camera, index)
        }

        expect((await ended(camera, 1n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        await eventually(() => expect(paths(camera)).toContain('session_2/mid/segment_1001.m4s'))

        const sentLevel = paths(camera).filter(path => path.startsWith('session_1/mid/segment_'))

        expect(segmentsOf(1n, 75).map(path => body(camera, path))).toEqual(camera.served.slice(0, 75))
        expect(sentLevel.map(path => body(camera, path))).toEqual(levels.slice(0, 74))
        expect(body(camera, 'session_1/mid/index.m3u8').toString()).toBe(closingOf(ClipTrack.mid, Array.from({ length: 74 }, () => ({ initialization: 1, seconds: 4 }))))
        expect(body(camera, 'session_2/high/segment_1001.m4s')).toEqual(camera.served[75])
        expect(body(camera, 'session_2/mid/segment_1001.m4s')).toEqual(levels[75])
      })

      it('lists nowhere a level\'s lost segment that would end past five minutes, the cut clip\'s level ending at the segment before', async () => {
        const put = vi.spyOn(IngestSession.prototype, 'put')

        await using camera = await clipCamera({
          recorded: recordedOf([
            [1, CameraVideoQuality.HIGH],
            [2, CameraVideoQuality.MEDIUM],
          ]),
        })
        serve(camera)
        openLevel(camera, 2, levelTrack(1280, 720))
        levelHalfIn(camera, 0)
        await judge(camera, 0)

        expect(await startAt(camera, placeOf(camera, 0))).toBe(1n)

        for (let index = 1; index <= 74; index++) {
          serve(camera)

          if (index < 74) {
            levelHalfIn(camera, index)
          }

          await judge(camera, index)
        }

        // Once the level has sent its segment of the fragment before the cut clip's last, the ceiling takes every fragment through that last one, and the
        // level's fragment of it arrives after the release with no bytes.
        await answeredAt(put, 'session_1/mid/segment_1074.m4s')

        while (held(camera.recording)[74]) {
          camera.recording.releaseOldest()
        }

        levelHalfIn(camera, 74)
        serve(camera)
        await judge(camera, 75)

        expect((await ended(camera, 1n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect([
          levelBytesOf(camera, 2).slice(-1).map(bytes => bytes !== undefined),
          paths(camera).filter(path => path.startsWith('session_1/mid/segment_')).length,
          body(camera, 'session_1/mid/index.m3u8').toString(),
        ]).toEqual([
          [false],
          74,
          closingOf(ClipTrack.mid, Array.from({ length: 74 }, () => ({ initialization: 1, seconds: 4 }))),
        ])
      })

      it('tells clip-level-ended once, of cause past-bound, as a cut clip ends its level at the segment that would end past five minutes, and the next '
        + 'clip clip-level-fragment-passed once for that segment, which reaches into its first fragment, and for no segment that ends before it', async () => {
        const events = captureDebugEvents('HAP-NodeJS:Camera:CMAFRecording')

        await using camera = await clipCamera({
          recorded: recordedOf([
            [1, CameraVideoQuality.HIGH],
            [2, CameraVideoQuality.MEDIUM],
          ]),
        })
        // The level's fragment that hangs from the cut clip's last fragment ends half a second into the next clip's first.
        serve(camera)
        openLevel(camera, 2, levelTrack(1280, 720))
        levelHalfIn(camera, 0)
        await judge(camera, 0)

        expect(await startAt(camera, placeOf(camera, 0))).toBe(1n)

        for (let index = 1; index <= 75; index++) {
          serve(camera)
          levelHalfIn(camera, index)
          await judge(camera, index)
        }

        expect((await ended(camera, 1n)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        await eventually(() => expect(paths(camera)).toContain('session_2/mid/segment_1001.m4s'))

        expect([
          leftOutOf(events, 'clip-level-ended'),
          leftOutOf(events, 'clip-level-fragment-passed'),
        ]).toEqual([
          [
            ['1', 2, 'past-bound'],
          ],
          [
            ['2', 2, 4],
          ],
        ])
      })
    })
  })

  describe('clips of a camera that records two sensors', () => {
    const SECOND = 'c2b3c4d5-0000-4000-8000-00000000000b'

    // A clip as a row reads its state.
    interface ClipSessionState {
      readonly state: string
    }

    // A span of NTP units of the nanoseconds given, rounded down, as a hub's time stands from a stamp.
    const nanoseconds = (count: number): bigint => (BigInt(count) << 32n) / 1000000000n

    // The clip rows' High tier recorded on each of the two sensors, each clip naming its sensor.
    const TWO: CMAFRecordingManagementOptions['recorded'] = new Map([QUIET_SENSOR, SECOND].map(sensorUUID => [
      sensorUUID,
      {
        ...RECORDED_HIGH.get(QUIET_SENSOR)!,
        sensorUUID,
      },
    ]))

    // A clip camera recording both sensors, its recording the first's.
    async function twoSensorCamera(): Promise<ClipCamera> {
      return await clipCamera({
        recorded: TWO,
        sensors: [QUIET_SENSOR, SECOND],
      })
    }

    // The camera's recording of its second sensor, begun after the first's at one wall clock and cutting on the same instants, as a clip camera over the
    // same management.
    function secondOf(camera: ClipCamera): ClipCamera {
      const recording = camera.feed.begin(SECOND)
      const view: ClipCamera = {
        ...camera,
        recording,
        served: [],
        writer: new ProducerReferenceTimeWriter(recording.offset),
      }

      recording.add(view.writer.writePacket(initializationSegment(...tracksOf(false)), view.wallClock))

      return view
    }

    // Serves the fragments given on each recording live, each judged Should Record once it is served.
    async function serveBoth(cameras: readonly ClipCamera[], count: number): Promise<void> {
      for (let fragment = 0; fragment < count; fragment++) {
        for (const camera of cameras) {
          serve(camera)
          await judge(camera, camera.served.length - 1)
        }
      }
    }

    it('resumes a paused clip of the first sensor on that sensor\'s recording while the second\'s runs and is the newer', async () => {
      await using first = await twoSensorCamera()
      const second = secondOf(first)

      await serveBoth([first, second], 1)

      const clipID = await startAt(first, placeOf(first, 0))

      await stopAt(first, endOf(first, 0), BufferUploadStopAction.PAUSE)
      await serveBoth([first, second], 2)

      // @ts-expect-error: private access
      const [clip]: ClipSessionState[] = first.management.clips.keys()

      await eventually(() => expect(clip.state).toBe('paused'))

      expect(await startAt(first, placeOf(first, 2) - nanoseconds(64))).toBe(clipID)

      await stopAt(first, endOf(first, 2))

      expect((await ended(first, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(paths(first).filter(path => path.includes('/segment_')).map(path => body(first, path))).toEqual([first.served[0], first.served[2]])
    })

    it('reads a verdict and a Start whose own sensor\'s recording is gone as naming no fragment while the other sensor\'s runs: the verdict moves nothing '
      + 'of the other\'s and the Start is refused', async () => {
      await using first = await twoSensorCamera()
      const second = secondOf(first)

      await serveBoth([first, second], 3)

      const places = [0, 2].map(index => placeOf(first, index))

      first.recording.drop()
      await characteristic(first.management, Characteristic.BufferActivityCommand).handleSetRequest(encodeBufferActivityCommandRequest({
        activity: BufferActivity.SHOULD_NOT_RECORD,
        duration: FRAGMENT,
        start: places[1],
      }), first.connection)

      expect(second.recording.latestShouldRecord).toBe(2)
      await expect(startAt(first, places[0])).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
    })

    it('joins each hub session\'s second Start at its five-minute cut, 64 nanoseconds before or 700 after, to its own sensor\'s next clip', async () => {
      await using first = await twoSensorCamera()
      const second = secondOf(first)

      await serveBoth([first, second], 1)

      const opened = [
        await startAt(first, placeOf(first, 0)),
        await startAt(second, placeOf(second, 0), SESSION + 1n),
      ]

      await serveBoth([first, second], 75)
      await eventually(() => expect(new Set(paths(first).filter(path => /^session_\d+\/index\.m3u8$/.test(path))).size).toBe(4))
      await stopAt(first, placeOf(first, 75))
      await stopAt(second, placeOf(second, 75), BufferUploadStopAction.FINALIZE, SESSION + 1n)

      const joined = [
        await startAt(first, placeOf(first, 75) - nanoseconds(64), SESSION + 2n),
        await startAt(second, placeOf(second, 75) + nanoseconds(700), SESSION + 3n),
      ]

      await serveBoth([first, second], 1)
      await stopAt(first, endOf(first, 76), BufferUploadStopAction.FINALIZE, SESSION + 2n)
      await stopAt(second, endOf(second, 76), BufferUploadStopAction.FINALIZE, SESSION + 3n)

      expect((await Promise.all([
        ...opened,
        ...joined,
      ].map(async clipID => await ended(first, clipID)))).map(({ type }) => type)).toEqual([
        CameraBufferEventType.CMAF_SESSION_STOP,
        CameraBufferEventType.CMAF_SESSION_STOP,
        CameraBufferEventType.CMAF_SESSION_STOP,
        CameraBufferEventType.CMAF_SESSION_STOP,
      ])
      expect(joined.map(clipID => body(first, `session_${clipID}/high/segment_1001.m4s`))).toEqual([first.served[75], second.served[75]])
    })

    it('joins a hub session\'s Start at its five-minute cut to a clip of its own sensor alone: a Start whose sensor\'s recording is gone joins no clip the '
      + 'camera cut of the other sensor and is refused, and that sensor\'s own Start joins it', async () => {
      await using first = await twoSensorCamera()
      const second = secondOf(first)

      await serveBoth([first, second], 1)

      const opened = await startAt(second, placeOf(second, 0))

      first.recording.drop()
      await serveBoth([second], 75)
      await eventually(() => expect(new Set(paths(second).filter(path => /^session_\d+\/index\.m3u8$/.test(path))).size).toBe(2))
      await stopAt(second, placeOf(second, 75))

      // The first sensor's time at the instant of the second's cut, which the first's recording would have stamped had it run on.
      const cut = placeOf(second, 75) - second.recording.offset

      await expect(startAt(first, cut - nanoseconds(64), SESSION + 1n)).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)

      const joined = await startAt(second, placeOf(second, 75) + nanoseconds(700), SESSION + 2n)

      await serveBoth([second], 1)
      await stopAt(second, endOf(second, 76), BufferUploadStopAction.FINALIZE, SESSION + 2n)

      expect((await Promise.all([opened, joined].map(async clipID => await ended(second, clipID)))).map(({ type }) => type)).toEqual([
        CameraBufferEventType.CMAF_SESSION_STOP,
        CameraBufferEventType.CMAF_SESSION_STOP,
      ])
      expect(body(second, `session_${joined}/high/segment_1001.m4s`)).toEqual(second.served[75])
    })
  })

  describe('camera controller wiring', () => {
    const KEYS = CMAFRecordingManagement.SERVICE_KEYS
    const ACCESSORY_UUID = uuid.generate('cmaf recording management wiring')

    // A selected recording configuration the fixtures' recording options accept, as a hub writes it.
    const SELECTED_CONFIGURATION = 'AR0BBKAPAAACCAEAAAAAAAAAAwsBAQACBgEEoA8AAAIkAQEAAhIBAQECAQIDBNAHAAAEBKAPAAADCwECsAQCAkAGAwEYAxQBAQACDwEBAQIBAAMBAwQEQAAAAA=='

    // The frames of a segment the recorder cuts from the recorded tier's stream of a keyframe every second, at its target of 4 seconds.
    const SEGMENT_FRAMES = 120

    // The target duration a wired camera's media playlist states in its opening and its closing form: the longest segment its recording can cut at a
    // prebuffer of nothing, the camera buffer's keyframe allowance.
    const WIRED_TARGET_DURATION = 10

    // The accessories and cameras a row builds, destroyed and removed after it. No clip, session or policy outlives its row.
    const accessories: Accessory[] = []
    const cameras: CameraController[] = []

    afterEach(async () => {
      for (const accessory of accessories.splice(0)) {
        await accessory.destroy()
      }

      for (const camera of cameras.splice(0)) {
        camera.handleControllerRemoved()
      }
    })

    // A recording delegate whose recording yields each packet a row hands it, as it is handed, until the hub's close aborts it.
    class LiveDelegate extends MockDelegate {
      private readonly queued: RecordingPacket[] = []

      private arrival = deferred()

      push(...packets: RecordingPacket[]): void {
        this.queued.push(...packets)
        this.arrival.resolve()
      }

      override async* handleRecordingStreamRequest(_streamId?: number, signal?: AbortSignal): AsyncGenerator<RecordingPacket> {
        const aborted = new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))

        while (signal?.aborted !== true) {
          const packet = this.queued.shift()

          if (packet === undefined) {
            this.arrival = deferred()
            await Promise.race([this.arrival.promise, aborted])
            continue
          }

          yield packet

          if (packet.isLast) {
            return
          }
        }
      }
    }

    /* Which video sensors a wired camera lists and which it records: the fixtures' two, recording the first, every tier of the second viewed alone; the
     * first alone, a camera of one sensor; or the fixtures' two, recording the second, every tier of the first viewed alone.
     */
    type WiredSensors = 'first' | 'alone' | 'second'

    /* A camera with the capabilities block over the fixtures' video sensors that records its first sensor's best tier alone from its camera buffer,
     * buffered at the prebuffer given, and with none given on demand, its recorded tier marked keepRunning: a running tier whose buffer spans nothing.
     * Given false, the tier is on demand and nothing keeps it running, which means a hub's open raises its start. Beside it, its scripted streaming
     * delegate and the stream its recorded tier's demand handed out, which a row writes as fragmented MP4. Given a shouldRecord, the camera asks it, and
     * given the sensors, it lists and records those.
     */
    function wiredCamera(prebuffer?: number | false, shouldRecord?: CameraBufferRecordingOptions['shouldRecord'], sensors: WiredSensors = 'first'): {
      camera: CameraController
      delegate: ScriptedTierDelegate
      tier: () => TierStream
    } {
      const { delegate, options, stream } = bufferCamera({ prebuffer: prebuffer ?? false, shouldRecord })
      const block = options.cameraCapabilities
      const [first, second] = block.videoSensors
      const recordedSensor = (sensors === 'second')
        ? second
        : first

      if (sensors === 'alone') {
        block.videoSensors = [first]
      }

      if (sensors === 'second') {
        first.tiers = recordingUses([])
      }

      recordedSensor.tiers = recordingUses([1])

      if (prebuffer === undefined) {
        recordedSensor.tiers = recordedSensor.tiers.map(tier => keptRunning(tier, tier.id === 1))
      }

      const camera = new CameraController(options)

      cameras.push(camera)

      return { camera, delegate, tier: stream }
    }

    // A legacy camera without the block, recording through the delegate given with the legacy recording options.
    function legacyCamera(delegate: MockDelegate): CameraController {
      const camera = new CameraController(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions, 2, delegate))

      cameras.push(camera)

      return camera
    }

    function managementOf(camera: CameraController): CMAFRecordingManagement {
      // @ts-expect-error: private access
      return camera.cmafRecordingManagement
    }

    // The target duration each clip of the camera's first sensor states, the sensor a wired camera records.
    function targetDurationOf(camera: CameraController): number {
      // @ts-expect-error: private access
      return managementOf(camera).clipContext.recorded.get(FIRST_VIDEO_SENSOR.uuid.toLowerCase())!.targetDuration as number
    }

    function feedOf(camera: CameraController): ServedRecordings {
      // @ts-expect-error: private access
      return camera.servedRecordings
    }

    function prefixedKeys(map: Record<string, unknown>): string[] {
      return Object.keys(map).filter(key => key.startsWith('cameraCapabilities:'))
    }

    // An accessory carrying the camera, published behind the bridge given or else through the advertiser the suite mocks, which means nothing is announced.
    async function publishedWith(camera: CameraController, bridge?: Bridge): Promise<Accessory> {
      const accessory = new Accessory('Camera', ACCESSORY_UUID)

      accessories.push(accessory)
      accessory.configureController(camera)
      bridge?.addBridgedAccessory(accessory)
      await (bridge ?? accessory).publish({
        advertiser: MDNSAdvertiser.BONJOUR,
        category: Categories.CAMERA,
        pincode: '031-45-154',
        username: USERNAME,
      })

      return accessory
    }

    /* Switches the camera's recording on as a hub does, a configuration selected on a camera that offers one and recording Active, and opens a recording
     * over a data stream connection. A camera that records from its camera buffer is first handed its recorded tier's initialization segment and first
     * keyframe, which its recording's first segment opens on.
     */
    async function pull(camera: CameraController, tier?: () => TierStream, sound = false): Promise<DataStreamClient> {
      const { dataStreamManagement, options, recordingManagementService } = camera.recordingManagement!

      if (options) {
        recordingManagementService.getCharacteristic(Characteristic.SelectedCameraRecordingConfiguration).setValue(SELECTED_CONFIGURATION)
      }

      // A recording carries sound where Recording Audio Active reads on at its open.
      if (sound) {
        recordingManagementService.getCharacteristic(Characteristic.RecordingAudioActive).updateValue(true)
      }

      recordingManagementService.getCharacteristic(Characteristic.Active).setValue(Characteristic.Active.ACTIVE)
      await settle()

      if (tier) {
        tier().write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS, sound }))
        frames(tier(), 0, 1, { sound })
      }

      const client = await DataStreamClient.connect(dataStreamManagement)

      client.request(Protocols.DATA_SEND, Topics.OPEN, {
        reason: 'motion',
        streamId: 1,
        target: 'controller',
        type: 'ipcamera.recording',
      })
      await settle()

      return client
    }

    // A published camera that records from its camera buffer, whose HKSV3 recording management is provisioned against a mock publishing point, with its
    // recording open over a data stream connection and the recording its stream serves, which the row's frames on the recorded tier's stream feed.
    interface WiredClip extends AsyncDisposable {
      readonly accessory: Accessory
      readonly camera: CameraController
      readonly client: DataStreamClient
      readonly connection: HAPConnection
      readonly management: CMAFRecordingManagement
      readonly mock: MockIngestServer
      readonly recording: ServedRecording
      // Whether the recording carries sound, the recorded tier's stream, and the frames the row has written to it.
      readonly sound: boolean
      readonly tier: () => TierStream
      written: number
    }

    async function wiredClip(mockOptions: MockIngestServerOptions = {}, { bridge, sensors, shouldRecord, sound = false }: {
      bridge?: Bridge
      sensors?: WiredSensors
      shouldRecord?: CameraBufferRecordingOptions['shouldRecord']
      sound?: boolean
    } = {}): Promise<WiredClip> {
      const { camera, tier } = wiredCamera(undefined, shouldRecord, sensors)
      const accessory = await publishedWith(camera, bridge)
      const management = managementOf(camera)
      const connection = buildEmitterConnection()
      const mock = await MockIngestServer.start({ clientCAs: authority.pem, ...mockOptions })

      await writeCertificate(management, await certify(management, connection), connection)
      await writeKey(management, CAMERA_KEY, connection)
      await writePoint(management, {
        serverCACertificates: [
          {
            certificate: new X509Certificate(INGEST_CERTIFICATES.serverCA).raw,
          },
        ],
        url: mock.url,
      }, connection)

      const begin = vi.spyOn(feedOf(camera), 'begin')
      const client = await pull(camera, tier, sound)
      const recording = begin.mock.results[0].value as ServedRecording

      await eventually(() => expect(recording.run).toBeDefined())

      return {
        accessory,
        async [Symbol.asyncDispose]() {
          await mock[Symbol.asyncDispose]()
        },
        camera,
        client,
        connection,
        management,
        mock,
        recording,
        sound,
        tier,
        written: 1,
      }
    }

    // Writes the recorded tier's frames on until the recorder has cut the given number of segments more, each from a keyframe to the one 4 seconds on,
    // and waits until the camera's stream serves them.
    async function stream(clip: WiredClip, count = 1): Promise<void> {
      const served = clip.recording.length
      const closing = (served + count) * SEGMENT_FRAMES

      frames(clip.tier(), clip.written, closing + 1, { sound: clip.sound })
      clip.written = closing + 1
      await eventually(() => expect(clip.recording.length).toBe(served + count))
    }

    // Each media packet the hub received over the data stream, its chunks joined in order, which is a fragment's bytes as served.
    function mediaPacketsOf(client: DataStreamClient): Buffer[] {
      const packets = new Map<number, Buffer[]>()

      for (const { data, metadata } of client.events(Protocols.DATA_SEND, Topics.DATA).flatMap(({ packets: sent }) => sent)) {
        if (metadata.dataType === PacketDataType.MEDIA_FRAGMENT) {
          packets.set(metadata.dataSequenceNumber, [
            ...packets.get(metadata.dataSequenceNumber) ?? [],
            data,
          ])
        }
      }

      return [
        ...packets.values(),
      ].map(chunks => Buffer.concat(chunks))
    }

    it('builds its services under their keys at the end of the block, and adopts them at a restore, building one the saved map lacks', () => {
      const map = wiredCamera().camera.constructServices()

      expect(prefixedKeys(map).slice(-3)).toEqual([KEYS.buffer, KEYS.key, KEYS.certificate])
      expect(map[KEYS.buffer]!.UUID).toBe(Service.CameraBufferManagement.UUID)
      expect(map[KEYS.key]!.UUID).toBe(Service.CameraKeyManagement.UUID)
      expect(map[KEYS.certificate]!.UUID).toBe(Service.CameraClientCertificateManagement.UUID)

      const saved = savedMapOf(wiredCamera().camera)
      const adopting = wiredCamera().camera

      expect(adopting.initWithServices(saved)).toBeUndefined()
      expect(managementOf(adopting).services).toEqual({ buffer: saved[KEYS.buffer], certificate: saved[KEYS.certificate], key: saved[KEYS.key] })

      const lacking = savedMapOf(wiredCamera().camera)

      delete lacking[KEYS.key]

      const restored = wiredCamera().camera.initWithServices(lacking)!

      expect(prefixedKeys(restored).slice(-3)).toEqual([KEYS.buffer, KEYS.key, KEYS.certificate])
      expect(restored[KEYS.key]!.UUID).toBe(Service.CameraKeyManagement.UUID)
    })

    it('makes its management with the longest segment the camera\'s recording can cut as each clip\'s target duration, the camera buffer\'s longest reach '
      + 'at its prebuffer in whole seconds rounded up', () => {
      // A camera on demand, its settled prebuffer 0, first.
      expect([undefined, 2400, 5000, 30000].map((prebuffer) => {
        const { camera } = wiredCamera(prebuffer)

        camera.constructServices()

        return targetDurationOf(camera)
      })).toEqual([10, 13, 15, 40])
    })

    it('makes its management\'s target duration from the camera\'s prebuffer where it records a tier on demand beside a buffered one, and 10 seconds '
      + 'where every tier it records is on demand whatever prebuffer it states', () => {
      // The target of a camera buffering at 5000 milliseconds and recording tiers 1 and 2 alone, those given on demand.
      const targetOf = (onDemand: readonly number[]): number => {
        const { options } = bufferCamera({ prebuffer: 5000 })
        const [recordedSensor] = options.cameraCapabilities.videoSensors

        recordedSensor.tiers = recordingUses([1, 2], onDemand)

        const camera = new CameraController(options)

        cameras.push(camera)
        camera.constructServices()

        return targetDurationOf(camera)
      }

      expect([
        targetOf([2]),
        targetOf([1]),
        targetOf([1, 2]),
      ]).toEqual([15, 15, 10])
    })

    it('writes the producer reference time box into a capability camera\'s recording and serves it to the feed, and a legacy camera\'s goes out as yielded', async () => {
      const { camera, tier } = wiredCamera()

      camera.constructServices()
      camera.configureServices()
      handPublishedContext(camera)

      const begin = vi.spyOn(feedOf(camera), 'begin')
      const client = await pull(camera, tier)

      frames(tier(), 1, SEGMENT_FRAMES + 1, { sound: false })
      await eventually(() => expect(client.events(Protocols.DATA_SEND, Topics.DATA)).toHaveLength(2))

      const segment = client.events(Protocols.DATA_SEND, Topics.DATA)[1].packets[0].data as Buffer

      expect(segment.subarray(4, 8).toString('latin1')).toBe('prft')
      expect((begin.mock.results[0].value as ServedRecording).length).toBe(1)
      client.event(Protocols.DATA_SEND, Topics.CLOSE, { reason: HDSProtocolSpecificErrorReason.NORMAL, streamId: 1 })

      const [initialization, fragment] = skeletonPackets()
      const delegate = new LiveDelegate()
      const legacy = legacyCamera(delegate)

      legacy.constructServices()
      legacy.configureServices()

      const legacyClient = await pull(legacy)

      delegate.push({ data: initialization, isLast: false }, { data: fragment, isLast: false })
      await eventually(() => expect(legacyClient.events(Protocols.DATA_SEND, Topics.DATA)).toHaveLength(2))

      expect(legacyClient.events(Protocols.DATA_SEND, Topics.DATA)[1].packets[0].data).toEqual(fragment)
      expect(feedOf(legacy)).toBeUndefined()
      legacyClient.event(Protocols.DATA_SEND, Topics.CLOSE, { reason: HDSProtocolSpecificErrorReason.NORMAL, streamId: 1 })
    })

    it('loads a published camera\'s record at its context, and reads it again at a factory reset', async () => {
      const connection = buildEmitterConnection()

      RecordingProvisioning.save(USERNAME, ACCESSORY_UUID, { cameraKey: CAMERA_KEY })

      const { camera } = wiredCamera()

      await publishedWith(camera)

      expect(decodeCameraKeyID(await read(managementOf(camera), Characteristic.CameraKeyID, connection)).keyID).toBe(CAMERA_KEY.keyNumber)

      RecordingProvisioning.save(USERNAME, ACCESSORY_UUID, {
        cameraKey: { ...CAMERA_KEY, keyNumber: 9n },
      })
      camera.handleFactoryReset()

      expect(decodeCameraKeyID(await read(managementOf(camera), Characteristic.CameraKeyID, connection)).keyID).toBe(9n)
    })

    it('reports a Buffer Event Sequence Number listener\'s throw at the camera\'s first context as its warning, and saves the event mark', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { camera } = wiredCamera()
      const accessory = new Accessory('Camera', ACCESSORY_UUID)
      const warnings: string[] = []

      accessories.push(accessory)
      accessory.configureController(camera)
      accessory.on(AccessoryEventTypes.CHARACTERISTIC_WARNING, ({ message }) => warnings.push(message))
      managementOf(camera).services.buffer.getCharacteristic(Characteristic.BufferEventSequenceNumber).on(CharacteristicEventTypes.CHANGE, () => {
        throw new Error('The listener failed.')
      })
      await accessory.publish({
        advertiser: MDNSAdvertiser.BONJOUR,
        category: Categories.CAMERA,
        pincode: '031-45-154',
        username: USERNAME,
      })

      expect(error.mock.calls.filter(([text]) => String(text).includes('A controller failed to take its accessory\'s context'))).toEqual([])
      expect(warnings).toEqual([LISTENER_FAILURE])
      expect(RecordingProvisioning.load(USERNAME, ACCESSORY_UUID)?.sequenceMark).toBe(0n)
    })

    it('writes the marks alone at an unpairing whose motion zones reset raises a motion edge that takes the counter across the half step', async () => {
      vi.spyOn(EventedHTTPServer, 'destroyExistingConnectionsAfterUnpair').mockImplementation(() => undefined)

      const hub = 'AB:CD:EF:00:11:23'
      const zones = motionZonesFunction()
      const camera = new CameraController(twoSensorCameraOptions({ first: zones }))

      cameras.push(camera)

      const accessory = await publishedWith(camera)
      const management = managementOf(camera)
      const connection = buildEmitterConnection()

      await provision(management, connection)

      const sequenceNumber = management.services.buffer.getCharacteristic(Characteristic.BufferEventSequenceNumber)
      const motionDetected = camera.motionService!.getCharacteristic(Characteristic.MotionDetected)

      // The counter also numbers the error event an overflow queues, which is why the loop drives edges until the counter is one short of the half step.
      while ((sequenceNumber.value as number) < Number(SKIP_AHEAD / 2n) - 1) {
        management.motionChanged((sequenceNumber.value as number) % 2 === 0)
      }

      // The zones function raises Motion Detected inside its reset call, which the controller's reset makes before the HKSV3 recording management's.
      zones.mockImplementation(async (_zones, reason) => {
        if (reason === 'reset') {
          motionDetected.updateValue(motionDetected.value !== true)
        }
      })
      accessory._accessoryInfo!.addPairedClient(hub, randomBytes(32), PermissionTypes.ADMIN)
      // @ts-expect-error: private access
      accessory.handleRemovePairing({ username: hub } as HAPConnection, hub, () => undefined)
      // the unpairing runs its resets once the accessory's pairing record is on disk
      await HAPStorage.storage().idle()

      expect(zones).toHaveBeenCalledWith(expect.anything(), 'reset', expect.any(AbortSignal))
      expect(RecordingProvisioning.load(USERNAME, ACCESSORY_UUID)).toStrictEqual({ sequenceMark: SKIP_AHEAD / 2n })
    })

    it('ends its clip and drops it at a removal mid-clip, the record kept, and builds it again at the next configure, which loads the record', async () => {
      const open = vi.spyOn(IngestSession, 'open')

      await using clip = await wiredClip({
        answer: answers({
          'session_1/high/segment_1001.m4s': [
            { hold: true },
          ],
        }),
      })

      await stream(clip)
      await judge(clip, 0)
      await startAt(clip, placeOf(clip, 0))
      await eventually(() => expect(paths(clip)).toContain('session_1/high/segment_1001.m4s'))

      const entry = RecordingProvisioning.load(USERNAME, ACCESSORY_UUID)
      const feed = feedOf(clip.camera)
      const place = placeOf(clip, 0)

      clip.accessory.removeController(clip.camera)

      const sessions = await Promise.all(open.mock.results.map(async ({ value }) => await (value as Promise<IngestSession>)))

      // @ts-expect-error: private access
      await eventually(() => expect(sessions.every(session => session.session.destroyed)).toBe(true))
      // @ts-expect-error: private access
      expect(clip.recording.readers.size).toBe(0)
      expect(feed.fragmentAt(place, 'start')).toBeUndefined()
      await expect(queried(clip.management, clip.connection)).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
      expect(RecordingProvisioning.load(USERNAME, ACCESSORY_UUID)).toEqual(entry)

      clip.accessory.configureController(clip.camera)

      const rebuilt = managementOf(clip.camera)

      expect(rebuilt).not.toBe(clip.management)
      expect(rebuilt.services.buffer).not.toBe(clip.management.services.buffer)
      expect(await read(rebuilt, Characteristic.CameraRecordingPublishingPoint, clip.connection)).not.toBe('')
    })

    it('ends its clip as canceled once its accessory\'s unpublish takes the camera out of service, and refuses a Start while it is out', async () => {
      await using clip = await wiredClip()

      await stream(clip)
      await judge(clip, 0)

      const clipID = await startAt(clip, placeOf(clip, 0))

      await eventually(() => expect(paths(clip)).toContain('session_1/index.m3u8'))

      const lines = captureDebug('HAP-NodeJS:Camera:CMAFRecording')

      await clip.accessory.unpublish()

      expect(await ended(clip, clipID)).toMatchObject({ cmafError: CMAFError.CANCELED, type: CameraBufferEventType.CMAF_ERROR })
      await expect(startAt(clip, placeOf(clip, 0), SESSION + 1n)).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
      expect(lines.filter(line => line.startsWith('Buffer Upload Command refuses a Start'))).toEqual([
        'Buffer Upload Command refuses a Start while recording is disallowed or the accessory is unpublished.',
      ])
    })

    it('refuses a Start with no warning on a camera no hub has provisioned while its accessory is unpublished', async () => {
      const { camera } = wiredCamera()
      const accessory = await publishedWith(camera)
      const { recordingManagementService } = camera.recordingManagement!

      recordingManagementService.getCharacteristic(Characteristic.Active).setValue(Characteristic.Active.ACTIVE)
      await settle()
      await accessory.unpublish()

      const connection = buildEmitterConnection()
      const management = managementOf(camera)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const lines = captureDebug('HAP-NodeJS:Camera:CMAFRecording')

      await expect(startAt({ connection, management }, 0n)).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
      expect(warn).not.toHaveBeenCalled()
      expect(lines).toEqual(['Buffer Upload Command refuses a Start while recording is disallowed or the accessory is unpublished.'])
    })

    it('ends its clip as canceled once the camera is manually disabled, and refuses a Start while it is', async () => {
      await using clip = await wiredClip()

      await stream(clip)
      await judge(clip, 0)

      const clipID = await startAt(clip, placeOf(clip, 0))

      await eventually(() => expect(paths(clip)).toContain('session_1/index.m3u8'))

      // Manually Disabled as the Camera Capabilities service projects it.
      clip.accessory.services.find(service => service.UUID === Service.CameraCapabilities.UUID)!
        .getCharacteristic(Characteristic.ManuallyDisabled)
        .updateValue(1)

      expect(await ended(clip, clipID)).toMatchObject({ cmafError: CMAFError.CANCELED, type: CameraBufferEventType.CMAF_ERROR })
      await expect(startAt(clip, placeOf(clip, 0), SESSION + 1n)).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
    })

    describe('a source stated away', () => {
      // The fragments the rows' recordings serve before the camera's source is stated away.
      const SERVED = 2

      /* A clip uploading the first of the fragments a recording served, each judged Should Record, when the camera's source is stated away, and its Clip
       * ID. The recorder ends its recording at the statement, its data events ending with one marked as the end of the stream, which a row acknowledges as
       * HAP has a hub acknowledge an end of stream.
       */
      async function uploadingAway(clip: WiredClip): Promise<bigint> {
        await stream(clip, SERVED)

        for (let index = 0; index < SERVED; index++) {
          await judge(clip, index)
        }

        const clipID = await startAt(clip, placeOf(clip, 0))

        await eventually(() => expect(paths(clip)).toContain(`session_${clipID}/index.m3u8`))
        clip.camera.updateSourceState('away')

        return clipID
      }

      // The hub acknowledges the recording's end of stream, which closes the recording its stream served.
      async function acknowledged(clip: WiredClip): Promise<void> {
        await eventually(() => expect(clip.client.events(Protocols.DATA_SEND, Topics.DATA).at(-1)?.endOfStream).toBe(true))
        clip.client.event(Protocols.DATA_SEND, Topics.ACK, { endOfStream: true, streamId: 1 })
        await eventually(() => expect(clip.recording.closed).toBe(true))
      }

      it.each([
        { available: false, state: 'away' },
        { available: true, state: 'available again before the hub\'s Stop' },
      ])('finishes a clip uploading as the source is stated away, the source $state, at the hub\'s Stop with Session Stop and its closing playlist', async ({
        available,
      }) => {
        await using clip = await wiredClip()

        const clipID = await uploadingAway(clip)

        expect((await clipEvents(clip, clipID)).map(({ type }) => type)).not.toContain(CameraBufferEventType.CMAF_ERROR)

        await acknowledged(clip)

        if (available) {
          clip.camera.updateSourceState('available')
        }

        // The Stop names the end of the last fragment served before the statement, never a moment past the recording's last.
        await stopAt(clip, endOf(clip, SERVED - 1))

        expect((await ended(clip, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect((await clipEvents(clip, clipID)).map(({ type }) => type)).not.toContain(CameraBufferEventType.CMAF_ERROR)
        expect(paths(clip).filter(path => path.includes('/segment_'))).toEqual(segmentsOf(clipID, SERVED))
        expect(body(clip, `session_${clipID}/high/index.m3u8`).toString()).toBe(closingMediaPlaylist({
          keyAttributes: keyAttributes(contentKeyOf(CAMERA_KEY)),
          segments: Array.from({ length: SERVED }, () => ({ initialization: 1, seconds: 4 })),
          targetDuration: WIRED_TARGET_DURATION,
          track: ClipTrack.high,
        }))
      })

      it('uploads the segment its recorder closes as the source is stated away as its last, once the hub judges it, and finalizes at the hub\'s Stop with '
        + 'every segment its recording served', async () => {
        await using clip = await wiredClip()

        const clipID = await uploadingAway(clip)

        await acknowledged(clip)

        // The recording serves the segment in progress the recorder closed at the statement, after those served before it.
        expect(clip.recording.length).toBe(SERVED + 1)

        await judge(clip, SERVED)
        await stopAt(clip, endOf(clip, SERVED))

        expect((await ended(clip, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect((await clipEvents(clip, clipID)).map(({ type }) => type)).not.toContain(CameraBufferEventType.CMAF_ERROR)
        expect(paths(clip).filter(path => path.includes('/segment_'))).toEqual(segmentsOf(clipID, SERVED + 1))
      })

      it('ends a clip uploading as the source is stated away with CMAF Error CANCELED once recording is switched off, sending nothing more', async () => {
        await using clip = await wiredClip()
        // Each object the clip puts and each event it queues, in the order of the calls: a request the mock reads only after the end still counts as one
        // the clip wrote before it.
        const put = vi.spyOn(IngestSession.prototype, 'put')
        const enqueue = vi.spyOn(clip.management, 'enqueue')
        const clipID = await uploadingAway(clip)

        clip.camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.Active).setValue(Characteristic.Active.INACTIVE)

        expect(await ended(clip, clipID)).toMatchObject({ cmafError: CMAFError.CANCELED, type: CameraBufferEventType.CMAF_ERROR })

        await sleep(100)

        const end = enqueue.mock.invocationCallOrder[enqueue.mock.calls.findIndex(([event]) => event.type === CameraBufferEventType.CMAF_ERROR)]
        const written = put.mock.calls.filter((_, index) => put.mock.invocationCallOrder[index] < end).map(([path]) => path)

        // Every request the mock read is one the clip put before its end, each put read once at most.
        for (const path of paths(clip)) {
          expect(written).toContain(path)
          written.splice(written.indexOf(path), 1)
        }
      })

      it('ends a clip uploading as the source is stated away with CMAF Error CANCELED once its accessory is unpublished, and refuses a Start then', async () => {
        await using clip = await wiredClip()

        const clipID = await uploadingAway(clip)

        await clip.accessory.unpublish()

        expect(await ended(clip, clipID)).toMatchObject({ cmafError: CMAFError.CANCELED, type: CameraBufferEventType.CMAF_ERROR })
        await expect(startAt(clip, placeOf(clip, 0), SESSION + 1n)).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
      })

      it.each([
        { end: 'its management\'s factory reset' },
        { end: 'the controller\'s removal' },
      ])('ends a clip uploading as the source is stated away with CMAF Error CANCELED at $end', async ({ end }) => {
        await using clip = await wiredClip()
        // The event each ended clip queues, read as it is queued, since a reset acknowledges the queue it empties and a removal drops the management.
        const enqueue = vi.spyOn(clip.management, 'enqueue')
        const clipID = await uploadingAway(clip)

        // The management's own reset, which the controller's runs before it turns recording off: the clip ends by the reset's path alone.
        if (end === 'its management\'s factory reset') {
          clip.management.handleFactoryReset()
        } else {
          clip.accessory.removeController(clip.camera)
        }

        expect(enqueue.mock.calls.map(([event]) => event)).toContainEqual(expect.objectContaining({
          cmafError: CMAFError.CANCELED,
          cmafSessionID: clipID,
          type: CameraBufferEventType.CMAF_ERROR,
        }))
      })

      it('opens a clip at a Start for a fragment served before the statement while the source is away', async () => {
        await using clip = await wiredClip()

        await stream(clip)
        await judge(clip, 0)
        clip.camera.updateSourceState('away')

        const clipID = await startAt(clip, placeOf(clip, 0))

        expect((await clipEvents(clip, clipID)).map(({ type }) => type)).toEqual([CameraBufferEventType.CMAF_SESSION_START])
      })

      it('resumes a clip paused before the source is stated away at a Start under its Session ID, answering its own Clip ID and finishing at the hub\'s '
        + 'Stop', async () => {
        await using clip = await wiredClip()

        await stream(clip, SERVED)
        await judge(clip, 0)
        await judge(clip, 1)

        const clipID = await startAt(clip, placeOf(clip, 0))

        expect(await stopAt(clip, endOf(clip, 0), BufferUploadStopAction.PAUSE)).toBe(clipID)
        await eventually(() => expect(paths(clip)).toContain(`session_${clipID}/high/segment_1001.m4s`))
        clip.camera.updateSourceState('away')

        expect(await startAt(clip, placeOf(clip, 1))).toBe(clipID)
        expect((await clipEvents(clip, clipID)).map(({ type }) => type)).not.toContain(CameraBufferEventType.CMAF_ERROR)

        await eventually(() => expect(paths(clip)).toContain(`session_${clipID}/high/segment_1002.m4s`))
        await stopAt(clip, endOf(clip, 1))

        expect((await ended(clip, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      })
    })

    it('queues a Motion event at each edge the controller\'s one motion listener hands it, beside the attribution\'s list', async () => {
      const { camera } = wiredCamera()

      await publishedWith(camera)

      const attribution = vi.spyOn(MotionAttribution.prototype, 'motionChanged')
      const management = managementOf(camera)
      const motionDetected = camera.motionService!.getCharacteristic(Characteristic.MotionDetected)
      const connection = buildEmitterConnection()

      camera.updateMotionDetected(true)
      motionDetected.updateValue(true)
      motionDetected.updateValue(false)

      expect((await queried(management, connection)).filter(({ type }) => type === CameraBufferEventType.MOTION)).toEqual([
        expect.objectContaining({ active: true }),
        expect.objectContaining({ active: false }),
      ])
      expect(attribution.mock.calls).toEqual([
        [true],
        [false],
      ])
    })

    it('serves a recording its plugin\'s signal ends with its last fragment whole and usable, a clip on it finalizing at that fragment with Session Stop',
      async () => {
        const segments = 2
        const event = new AbortController()

        await using clip = await wiredClip({}, {
          shouldRecord: () => event.signal,
        })

        await stream(clip, segments)

        for (let index = 0; index < segments; index++) {
          await judge(clip, index)
        }

        const clipID = await startAt(clip, placeOf(clip, 0))

        // The plugin's signal ends the recording, the segment in progress the recorder closes as it stands sent as its last fragment.
        event.abort()
        await eventually(() => expect(clip.client.events(Protocols.DATA_SEND, Topics.DATA).at(-1)?.endOfStream).toBe(true))
        clip.client.event(Protocols.DATA_SEND, Topics.ACK, { endOfStream: true, streamId: 1 })
        await eventually(() => expect(clip.recording.closed).toBe(true))
        await stopAt(clip, BigInt.asUintN(64, placeOf(clip, segments - 1) + (60n << 32n)))

        expect((await ended(clip, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
        expect((await clipEvents(clip, clipID)).map(({ type }) => type)).not.toContain(CameraBufferEventType.CMAF_ERROR)
        expect(clip.recording.length).toBe(segments + 1)
        // @ts-expect-error: private access
        expect(clip.recording.unusable).toBe(false)
        expect(paths(clip).filter(path => path.includes('/segment_'))).toEqual(segmentsOf(clipID, segments + 1))
      })

    it('uploads a clip from a recording its recorder serves from the recorded tier\'s stream, end to end, with nothing selected', async () => {
      const updateRecordingConfiguration = vi.spyOn(BufferRecorder.prototype, 'updateRecordingConfiguration')

      await using clip = await wiredClip()

      await stream(clip, 2)

      const served = [0, 1].map(index => clip.recording.fragment(index)?.bytes)

      await judge(clip, 0)
      await judge(clip, 1)

      const clipID = await startAt(clip, placeOf(clip, 0))

      await stopAt(clip, endOf(clip, 1))

      expect((await ended(clip, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(paths(clip).filter(path => path.includes('/segment_'))).toEqual(segmentsOf(clipID, 2))
      expect(segmentsOf(clipID, 2).map(path => body(clip, path))).toEqual(served)
      expect(body(clip, `session_${clipID}/high/high.init`)).toEqual(clip.recording.run?.initialization)
      expect(clip.camera.recordingManagement!.recordingManagementService.testCharacteristic(Characteristic.SelectedCameraRecordingConfiguration)).toBe(false)
      expect(updateRecordingConfiguration).not.toHaveBeenCalled()
    })

    it.each([
      ['first', FIRST_VIDEO_SENSOR.uuid],
      ['second', SECOND_VIDEO_SENSOR.uuid],
    ] as const)('names the recorded sensor, the %s of two, on the line after the date line of each clip\'s multivariant playlist, its UUID in capitals', async (
      sensors,
      sensorUUID,
    ) => {
      await using clip = await wiredClip({}, { sensors })

      await stream(clip)
      await judge(clip, 0)

      const clipID = await startAt(clip, placeOf(clip, 0))

      await stopAt(clip, endOf(clip, 0))

      expect((await ended(clip, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)

      // The camera holds each sensor's UUID in lowercase, which the line states in capitals.
      const lines = body(clip, `session_${clipID}/index.m3u8`).toString().split('\n')
      const date = lines.findIndex(line => line.startsWith('#EXT-X-SESSION-DATA:DATA-ID="com.apple.encrypted-datetime.timestamp",'))

      expect(lines.slice(date + 1, date + 4)).toEqual([
        `#EXT-X-SESSION-DATA:DATA-ID="com.apple.homekit.sensor-id",VALUE="${sensorUUID.toUpperCase()}"`,
        '',
        expect.stringMatching(/^#EXT-X-STREAM-INF:/),
      ])
    })

    /* A published camera that records both its sensors, the first's High tier 1 and the second's Medium tier 2 and Low tier 3, every other tier viewed
     * alone and each recorded tier kept running on demand, its HKSV3 management provisioned against a mock publishing point, with a recording of each
     * sensor opened over one data stream connection in the order given, the streams cutting on the same instants, and each sensor's recording once it
     * serves two segments of each tier it records.
     */
    async function twoSensorClips(order: readonly string[]): Promise<{
      camera: CameraController
      clips: Map<string, Pick<WiredClip, 'connection' | 'management' | 'mock' | 'recording'>>
      mock: MockIngestServer
    }> {
      const { delegate, options } = bufferCamera({ prebuffer: false })
      const [firstSensor, secondSensor] = options.cameraCapabilities.videoSensors

      firstSensor.tiers = recordingUses([1]).map(tier => keptRunning(tier, tier.id === 1))
      secondSensor.tiers = recordingUses([2, 3]).map(tier => keptRunning(tier, tier.id !== 1))

      const camera = new CameraController(options)

      cameras.push(camera)
      await publishedWith(camera)

      const management = managementOf(camera)
      const connection = buildEmitterConnection()
      const mock = await MockIngestServer.start({ clientCAs: authority.pem })

      await writeCertificate(management, await certify(management, connection), connection)
      await writeKey(management, CAMERA_KEY, connection)
      await writePoint(management, {
        serverCACertificates: [
          {
            certificate: new X509Certificate(INGEST_CERTIFICATES.serverCA).raw,
          },
        ],
        url: mock.url,
      }, connection)

      const begin = vi.spyOn(feedOf(camera), 'begin')
      const { dataStreamManagement, recordingManagementService } = camera.recordingManagement!
      // Every recorded tier's stream states its picture's decode time zero at one synthetic wall clock, which lines both sensors' keyframes up.
      const clock = ntpTime(Date.parse('2026-12-01T00:00:00.000Z'))
      const streams = [
        [FIRST_VIDEO_SENSOR, 1],
        [SECOND_VIDEO_SENSOR, 2],
        [SECOND_VIDEO_SENSOR, 3],
      ].map(([sensor, tierId]) => streamsOf(delegate, tierId as number).find(({ tier }) => tier.sensorUUID === (sensor as typeof FIRST_VIDEO_SENSOR).uuid.toLowerCase())!)

      recordingManagementService.getCharacteristic(Characteristic.Active).setValue(Characteristic.Active.ACTIVE)
      await settle()

      const client = await DataStreamClient.connect(dataStreamManagement)

      for (const [index, sensorUUID] of order.entries()) {
        client.request(Protocols.DATA_SEND, Topics.OPEN, {
          metadata: {
            sensorUUID: uuid.write(sensorUUID),
          },
          reason: 'motion',
          streamId: index + 1,
          target: 'controller',
          type: 'ipcamera.recording',
        })
      }

      await settle()

      for (const stream of streams) {
        stream.write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }))
        frames(stream, 0, 2 * SEGMENT_FRAMES + 1, { clock })
      }

      const recordings = begin.mock.results.map(({ value }) => value as ServedRecording)
      const clips = new Map(recordings.map(recording => [
        recording.sensorUUID,
        {
          connection,
          management,
          mock,
          recording,
        },
      ]))

      await eventually(() => expect(recordings.map(({ length }) => length)).toEqual([2, 2]))
      await eventually(() => expect(clips.get(SECOND_VIDEO_SENSOR.uuid.toLowerCase())!.recording.levels.get(3)?.at(-1)?.fragments).toHaveLength(2))

      return { camera, clips, mock }
    }

    it.each([
      [
        'first',
        [FIRST_VIDEO_SENSOR, SECOND_VIDEO_SENSOR],
      ],
      [
        'second',
        [SECOND_VIDEO_SENSOR, FIRST_VIDEO_SENSOR],
      ],
    ])('uploads a clip of each sensor of a camera that records two, its %s sensor opened and started first, each Start 64 nanoseconds before or 700 after '
      + 'its recording\'s first stamp, each clip of its own sensor\'s tiers, bit rates and name', async (_name, sensors) => {
      const order = sensors.map(({ uuid: sensorUUID }) => sensorUUID.toLowerCase())
      const { clips, mock } = await twoSensorClips(order)
      const clipIDs = new Map<string, bigint>()
      // A span of NTP units of the nanoseconds given, rounded down.
      const nanoseconds = (count: number): bigint => (BigInt(count) << 32n) / 1000000000n

      await using _ = mock

      for (const [index, sensorUUID] of order.entries()) {
        const clip = clips.get(sensorUUID)!
        const stray = (index === 0)
          ? -nanoseconds(64)
          : nanoseconds(700)

        await judge(clip, 0)
        clipIDs.set(sensorUUID, await startAt(clip, BigInt.asUintN(64, placeOf(clip, 0) + stray), SESSION + BigInt(index)))
      }

      for (const [index, sensorUUID] of order.entries()) {
        const clip = clips.get(sensorUUID)!

        await judge(clip, 1)
        await stopAt(clip, endOf(clip, 1), BufferUploadStopAction.FINALIZE, SESSION + BigInt(index))
      }

      const [first, second] = [FIRST_VIDEO_SENSOR, SECOND_VIDEO_SENSOR].map(({ uuid: sensorUUID }) => sensorUUID.toLowerCase())
      const linesOf = (sensorUUID: string): string[] => body(clips.get(sensorUUID)!, `session_${clipIDs.get(sensorUUID)}/index.m3u8`).toString().split('\n')

      expect(await Promise.all([first, second].map(async sensorUUID => (await ended(clips.get(sensorUUID)!, clipIDs.get(sensorUUID)!)).type))).toEqual([
        CameraBufferEventType.CMAF_SESSION_STOP,
        CameraBufferEventType.CMAF_SESSION_STOP,
      ])
      expect([first, second].map(sensorUUID => linesOf(sensorUUID).filter(line => line.includes('sensor-id') || line.startsWith('#EXT-X-STREAM-INF:')
        || line.endsWith('/index.m3u8')))).toEqual([
        [
          `#EXT-X-SESSION-DATA:DATA-ID="com.apple.homekit.sensor-id",VALUE="${first.toUpperCase()}"`,
          expect.stringMatching(/^#EXT-X-STREAM-INF:BANDWIDTH=1800000,AVERAGE-BANDWIDTH=1700000,/),
          'high/index.m3u8',
        ],
        [
          `#EXT-X-SESSION-DATA:DATA-ID="com.apple.homekit.sensor-id",VALUE="${second.toUpperCase()}"`,
          expect.stringMatching(/^#EXT-X-STREAM-INF:BANDWIDTH=800000,AVERAGE-BANDWIDTH=768000,/),
          'mid/index.m3u8',
          expect.stringMatching(/^#EXT-X-STREAM-INF:BANDWIDTH=190000,AVERAGE-BANDWIDTH=180000,/),
          'low/index.m3u8',
        ],
      ])
      expect([first, second].map(sensorUUID => paths(clips.get(sensorUUID)!).filter(path => path.startsWith(`session_${clipIDs.get(sensorUUID)}/`)
        && path.includes('/segment_')).length)).toEqual([2, 4])
    })

    it('names no sensor in the multivariant playlist of a clip of a camera of one video sensor, its date line followed by the empty line', async () => {
      await using clip = await wiredClip({}, { sensors: 'alone' })

      await stream(clip)
      await judge(clip, 0)

      const clipID = await startAt(clip, placeOf(clip, 0))

      await stopAt(clip, endOf(clip, 0))

      expect((await ended(clip, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)

      const playlist = body(clip, `session_${clipID}/index.m3u8`).toString()
      const lines = playlist.split('\n')
      const date = lines.findIndex(line => line.startsWith('#EXT-X-SESSION-DATA:DATA-ID="com.apple.encrypted-datetime.timestamp",'))

      expect(lines.slice(date + 1, date + 3)).toEqual([
        '',
        expect.stringMatching(/^#EXT-X-STREAM-INF:/),
      ])
      expect(playlist).not.toContain('com.apple.homekit.sensor-id')
    })

    it('uploads a wired recording\'s sound as audio1 segments under its own track\'s box, and sends the hub each fragment over the data stream as served, '
      + 'one prft, one moof of both tracks\' runs and one mdat', async () => {
      await using clip = await wiredClip({}, { sound: true })

      await stream(clip, 2)

      const served = [0, 1].map(index => clip.recording.fragment(index)!.bytes!)

      await judge(clip, 0)
      await judge(clip, 1)

      const clipID = await startAt(clip, placeOf(clip, 0))

      await stopAt(clip, endOf(clip, 1))

      expect((await ended(clip, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(paths(clip).filter(path => path.includes('/segment_'))).toEqual(trackSegmentsOf(clipID, 2))

      for (const path of trackSegmentsOf(clipID, 2).filter(sent => sent.includes('/audio1/'))) {
        const segment = body(clip, path)
        const [prft] = walkBoxes(segment).boxes

        expect(prft.type).toBe('prft')
        expect(readProducerReferenceTime(segment, prft)?.trackId).toBe(2)
      }

      // Each media packet of the data stream, its chunks joined in order, is a fragment's bytes as served.
      expect(mediaPacketsOf(clip.client).slice(0, 2)).toEqual(served)

      for (const packet of served) {
        const boxes = walkBoxes(packet).boxes
        const moof = boxes[1]

        expect(boxes.map(({ type }) => type)).toEqual(['prft', 'moof', 'mdat'])
        expect(walkBoxes(packet, moof.payload, moof.end).boxes.map(({ type }) => type)).toEqual(['mfhd', 'traf', 'traf'])
      }
    })

    it('sends the hub no sound run and uploads no audio1 segment for each segment a wired recording writes once Recording Audio Active turns off during '
      + 'it, its clip still declaring audio1', async () => {
      await using clip = await wiredClip({}, { sound: true })

      await stream(clip)
      await judge(clip, 0)

      const clipID = await startAt(clip, placeOf(clip, 0))

      // The segment in progress from the keyframe of 4 seconds holds that keyframe and its sound as the setting turns off, while the clip uploads.
      clip.camera.recordingManagement!.recordingManagementService.getCharacteristic(Characteristic.RecordingAudioActive).updateValue(false)

      for (const index of [1, 2]) {
        await stream(clip)
        await judge(clip, index)
      }

      await stopAt(clip, endOf(clip, 2))

      expect((await ended(clip, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      await eventually(() => expect(mediaPacketsOf(clip.client)).toHaveLength(3))
      expect(mediaPacketsOf(clip.client).map((packet) => {
        const moof = walkBoxes(packet).boxes[1]

        return walkBoxes(packet, moof.payload, moof.end).boxes.filter(({ type }) => type === 'traf').length
      })).toEqual([2, 1, 1])
      expect(foldersOf(paths(clip).filter(path => path.includes('/segment_')))).toEqual({
        [`session_${clipID}/audio1`]: [`session_${clipID}/audio1/segment_1001.m4s`],
        [`session_${clipID}/high`]: segmentsOf(clipID, 3),
      })
      expect(paths(clip)).toContain(`session_${clipID}/audio1/audio1.init`)
      expect(body(clip, `session_${clipID}/index.m3u8`).toString()).toContain('\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Camera Audio",DEFAULT=YES,'
        + 'CHANNELS="1",URI="audio1/index.m3u8"\n')
    })

    it('sends the hub the served fragments alone from a camera recording three tiers with sound, each one prft, one moof of both tracks\' runs and one '
      + 'mdat, and keeps each level\'s runs on the served recording', async () => {
      const { delegate, options } = bufferCamera({ prebuffer: false })
      const [recordedSensor] = options.cameraCapabilities.videoSensors

      recordedSensor.tiers = recordedSensor.tiers.map(tier => keptRunning(tier, tier.id === 1))

      const camera = new CameraController(options)

      cameras.push(camera)
      await publishedWith(camera)
      feedOf(camera).holding = true

      const begin = vi.spyOn(feedOf(camera), 'begin')
      const tier = (tierId: number): TierStream => streamsOf(delegate, tierId)[0]
      // Every tier's stream states its picture's decode time zero at one synthetic wall clock, which lines its keyframes up with the served tier's.
      const clock = ntpTime(Date.parse('2026-12-01T00:00:00.000Z'))
      const client = await pull(camera, undefined, true)
      const recording = begin.mock.results[0].value as ServedRecording

      for (const tierId of [1, 2, 3]) {
        tier(tierId).write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS, sound: true }))
        frames(tier(tierId), 0, 2 * SEGMENT_FRAMES + 1, { clock, sound: true })
      }

      await eventually(() => expect(recording.length).toBe(2))
      await settle()

      const served = [0, 1].map(index => recording.fragment(index)!.bytes!)

      expect(mediaPacketsOf(client)).toEqual(served)

      for (const packet of served) {
        const boxes = walkBoxes(packet).boxes
        const moof = boxes[1]

        expect(boxes.map(({ type }) => type)).toEqual(['prft', 'moof', 'mdat'])
        expect(walkBoxes(packet, moof.payload, moof.end).boxes.map(({ type }) => type)).toEqual(['mfhd', 'traf', 'traf'])
      }

      expect([...recording.levels].map(([tierId, runs]) => [
        tierId,
        runs.map(({ fragments }) => fragments.map(({ hangsFrom }) => hangsFrom)),
      ])).toEqual([
        [
          2,
          [
            [0, 1],
          ],
        ],
        [
          3,
          [
            [0, 1],
          ],
        ],
      ])
    })

    /* A published camera that records the tiers given from its camera buffer on demand, its first tier the served one and marked keepRunning, provisioned
     * against a mock publishing point, with its recording open over a data stream connection, the recording its stream serves, and each tier's stream,
     * its initialization segment written.
     */
    async function wiredTiers(tierIds: CameraRecordingTierIds): Promise<Pick<ClipCamera, 'connection' | 'management' | 'mock' | 'recording'> & AsyncDisposable & {
      readonly tier: (tierId: number) => TierStream
    }> {
      const { delegate, options } = bufferCamera({ prebuffer: false })
      const [recordedSensor] = options.cameraCapabilities.videoSensors

      recordedSensor.tiers = recordingUses(tierIds).map(tier => keptRunning(tier, tier.id === tierIds[0]))

      const camera = new CameraController(options)

      cameras.push(camera)
      await publishedWith(camera)

      const management = managementOf(camera)
      const connection = buildEmitterConnection()
      const mock = await MockIngestServer.start({ clientCAs: authority.pem })

      await writeCertificate(management, await certify(management, connection), connection)
      await writeKey(management, CAMERA_KEY, connection)
      await writePoint(management, {
        serverCACertificates: [
          {
            certificate: new X509Certificate(INGEST_CERTIFICATES.serverCA).raw,
          },
        ],
        url: mock.url,
      }, connection)

      const begin = vi.spyOn(feedOf(camera), 'begin')

      await pull(camera)

      const tier = (tierId: number): TierStream => streamsOf(delegate, tierId)[0]

      for (const tierId of tierIds) {
        tier(tierId).write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS, sound: false }))
      }

      return {
        async [Symbol.asyncDispose]() {
          await mock[Symbol.asyncDispose]()
        },
        connection,
        management,
        mock,
        recording: begin.mock.results[0].value as ServedRecording,
        tier,
      }
    }

    it('lists a level in a clip whose multivariant playlist goes out after the served run\'s first segment and before the level\'s first fragment closes, '
      + 'its initialization segment gone at its begin', async () => {
      await using clip = await wiredTiers([1, 2])

      const { tier } = clip

      // Each tier's stream states its picture's decode time zero at one synthetic wall clock. The served tier's first segment goes before the level begins,
      // and the level's first fragment has not closed as the clip opens.
      const clock = ntpTime(Date.parse('2026-12-01T00:00:00.000Z'))

      frames(tier(1), 0, SEGMENT_FRAMES + 1, { clock, sound: false })
      frames(tier(2), 0, SEGMENT_FRAMES / 2, { clock, sound: false })
      await eventually(() => expect(clip.recording.levels.get(2)?.at(-1)?.settled).toBe(0))
      await judge(clip, 0)

      const clipID = await startAt(clip, placeOf(clip, 0))

      await eventually(() => expect(paths(clip)).toContain('session_1/index.m3u8'))

      const listed = clip.recording.levels.get(2)!.at(-1)!.fragments.length

      frames(tier(2), SEGMENT_FRAMES / 2, 2 * SEGMENT_FRAMES + 1, { clock, sound: false })
      frames(tier(1), SEGMENT_FRAMES + 1, 2 * SEGMENT_FRAMES + 1, { clock, sound: false })
      await eventually(() => expect(clip.recording.length).toBe(2))
      await judge(clip, 1)
      await stopAt(clip, endOf(clip, 1))

      expect((await ended(clip, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect([
        listed,
        body(clip, 'session_1/index.m3u8').toString().split('\n').filter(line => line.endsWith('/index.m3u8')),
        paths(clip).filter(path => path.startsWith('session_1/mid/segment_')),
      ]).toEqual([
        0,
        ['high/index.m3u8', 'mid/index.m3u8'],
        ['session_1/mid/segment_1001.m4s', 'session_1/mid/segment_1002.m4s'],
      ])
    })

    // This row sends five minutes of video through the camera's own stream path a picture at a time, on each tier it records, which is the work the
    // five-minute cut needs. A small shared runner under coverage takes longer over it than the suite's limit allows, which is why the row states a limit
    // of its own.
    it('ends a level that shares the served tier\'s keyframes from a later keyframe a served segment opens on with the served tier in a clip the camera cuts '
      + 'at five minutes, its keyframes standing off whole milliseconds, and a level whose keyframes the served tier does not share a segment early, as the '
      + 'five-minute rule stands', { timeout: 60000 }, async () => {
      await using clip = await wiredTiers([1, 2, 3])

      const { recording, tier } = clip
      // Every tier's stream states its picture's decode time zero at one synthetic wall clock, a keyframe every 35 pictures but the unshared level's, one
      // every 36. Each served segment runs 140 pictures, and the served tier's first run, ended after 40, places the next run's segments to end at 300
      // seconds on the recording, from the first's opening: the clip cut there carries the shared level's segment that ends there too.
      const clock = ntpTime(Date.parse('2026-12-01T00:00:00.000Z'))
      const write = (tierId: number, from: number, to: number): void => {
        frames(tier(tierId), from, to, {
          clock,
          gop: (tierId === 3)
            ? 36
            : 35,
          sound: false,
        })
      }
      // The picture each served fragment from the second on closes at, on the served tier's stream.
      const closing = (index: number): number => 70 + (140 * index)

      write(1, 0, 40)
      write(3, 0, 40)
      tier(1).discontinuity()
      write(1, 40, closing(1) + 1)
      write(3, 40, closing(1) + 1)

      // The shared level's stream begins at 7 seconds, the keyframe that opens the second run's second segment.
      write(2, closing(1), closing(1) + 1)
      await eventually(() => expect(recording.length).toBe(2))

      for (const index of [0, 1]) {
        await judge(clip, index)
      }

      const clipID = await startAt(clip, placeOf(clip, 0))

      for (let index = 2; index <= 65; index++) {
        for (const tierId of [1, 2, 3]) {
          write(tierId, closing(index - 1) + 1, closing(index) + 1)
        }

        await eventually(() => expect(recording.length).toBe(index + 1))
        await judge(clip, index)
      }

      expect((await ended(clip, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)

      // The level fragments of each level's run that hang from a fragment of the cut clip, its last the 65th.
      const within = (tierId: number): number => recording.levels.get(tierId)!.at(-1)!.fragments.filter(({ hangsFrom }) => hangsFrom <= 64).length
      const sent = (track: string): number => paths(clip).filter(path => path.startsWith(`session_1/${track}/segment_`)).length

      expect([
        sent('high'),
        sent('mid'),
        within(2),
        sent('low'),
      ]).toEqual([
        65,
        63,
        63,
        within(3) - 1,
      ])
    })

    it('uploads a camera\'s recorded tiers end to end with sound, its served Medium tier as mid and its Low tier as low, each stream line stating the bit '
      + 'rates its tier states with its sound\'s added', async () => {
      const { delegate, options } = bufferCamera({ prebuffer: false })
      const [recordedSensor] = options.cameraCapabilities.videoSensors

      recordedSensor.tiers = recordingUses([2, 3]).map(tier => keptRunning(tier, tier.id === 2))

      const camera = new CameraController(options)

      cameras.push(camera)
      await publishedWith(camera)

      const management = managementOf(camera)
      const connection = buildEmitterConnection()

      await using mock = await MockIngestServer.start({ clientCAs: authority.pem })

      await writeCertificate(management, await certify(management, connection), connection)
      await writeKey(management, CAMERA_KEY, connection)
      await writePoint(management, {
        serverCACertificates: [
          {
            certificate: new X509Certificate(INGEST_CERTIFICATES.serverCA).raw,
          },
        ],
        url: mock.url,
      }, connection)

      const begin = vi.spyOn(feedOf(camera), 'begin')
      const tier = (tierId: number): TierStream => streamsOf(delegate, tierId)[0]
      // Each recorded tier's stream states its picture's decode time zero at one synthetic wall clock, which lines the level's keyframes up with the served
      // tier's.
      const clock = ntpTime(Date.parse('2026-12-01T00:00:00.000Z'))

      await pull(camera, undefined, true)

      const recording = begin.mock.results[0].value as ServedRecording
      const clip = {
        connection,
        management,
        mock,
        recording,
      }

      for (const tierId of [2, 3]) {
        tier(tierId).write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS, sound: true }))
        frames(tier(tierId), 0, 2 * SEGMENT_FRAMES + 1, { clock, sound: true })
      }

      await eventually(() => expect(recording.levels.get(3)?.at(-1)?.fragments).toHaveLength(2))
      await judge(clip, 0)

      const clipID = await startAt(clip, placeOf(clip, 0))

      await judge(clip, 1)
      await stopAt(clip, endOf(clip, 1))

      expect((await ended(clip, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(foldersOf(paths(clip).filter(path => !path.endsWith('.m3u8')))).toEqual(foldersOf([
        'session_1/mid/mid.init',
        'session_1/low/low.init',
        'session_1/audio1/audio1.init',
        'session_1/mid/segment_1001.m4s',
        'session_1/low/segment_1001.m4s',
        'session_1/audio1/segment_1001.m4s',
        'session_1/mid/segment_1002.m4s',
        'session_1/low/segment_1002.m4s',
        'session_1/audio1/segment_1002.m4s',
      ]))

      // Each video line states its tier's bit rates with the fixture's stated sound of 24 kbps added.
      const lines = body(clip, 'session_1/index.m3u8').toString().split('\n')

      expect(lines.filter(line => line.startsWith('#EXT-X-STREAM-INF:')).map(line => /^#EXT-X-STREAM-INF:(BANDWIDTH=\d+,AVERAGE-BANDWIDTH=\d+),/.exec(line)![1]))
        .toEqual(['BANDWIDTH=824000,AVERAGE-BANDWIDTH=792000', 'BANDWIDTH=214000,AVERAGE-BANDWIDTH=204000'])
      expect(lines.filter(line => line.endsWith('/index.m3u8'))).toEqual(['mid/index.m3u8', 'low/index.m3u8'])
    })

    it('uploads a tier no viewer is offered as a level of its clip under its quality, the form\'s example recording its 4K tier and its Low tier on demand '
      + 'beside its buffered Medium tier, which it serves', async () => {
      const { delegate, options } = bufferCamera({ prebuffer: 1 })
      const [recordedSensor] = options.cameraCapabilities.videoSensors

      // The form's example, its tier 4 on demand: tier 1 viewed alone, tier 2 recorded buffered, the served tier, and marked keepRunning, which means its
      // buffer holds a keyframe as the hub opens, tier 3 recorded on demand and the 4K tier 4 recorded alone on demand.
      recordedSensor.tiers = [
        ...recordingUses([2, 3], [3]),
        recordedAlone(true),
      ].map(tier => keptRunning(tier, tier.id === 2))

      const camera = new CameraController(options)

      cameras.push(camera)
      await publishedWith(camera)

      const management = managementOf(camera)
      const connection = buildEmitterConnection()

      await using mock = await MockIngestServer.start({ clientCAs: authority.pem })

      await writeCertificate(management, await certify(management, connection), connection)
      await writeKey(management, CAMERA_KEY, connection)
      await writePoint(management, {
        serverCACertificates: [
          {
            certificate: new X509Certificate(INGEST_CERTIFICATES.serverCA).raw,
          },
        ],
        url: mock.url,
      }, connection)

      const begin = vi.spyOn(feedOf(camera), 'begin')
      // Each recorded tier's stream states its picture's decode time zero at one synthetic wall clock, which lines each level's keyframes up with the served
      // tier's.
      const clock = ntpTime(Date.parse('2026-12-01T00:00:00.000Z'))
      const [served] = streamsOf(delegate, 2)

      served.write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS, sound: false }))
      frames(served, 0, 2, { clock, sound: false })

      await pull(camera)

      const recording = begin.mock.results[0].value as ServedRecording
      const clip = {
        connection,
        management,
        mock,
        recording,
      }

      // Each stream the open started, one for each tier the camera records on demand, written from the served tier's first keyframe on.
      for (const stream of streamsOf(delegate).filter(started => started !== served)) {
        stream.write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS, sound: false }))
        frames(stream, 0, 2 * SEGMENT_FRAMES + 1, { clock, sound: false })
      }

      frames(served, 2, 2 * SEGMENT_FRAMES + 1, { clock, sound: false })
      await eventually(() => expect([3, 4].map(tierId => recording.levels.get(tierId)?.at(-1)?.fragments.length)).toEqual([2, 2]))
      await judge(clip, 0)

      const clipID = await startAt(clip, placeOf(clip, 0))

      await judge(clip, 1)
      await stopAt(clip, endOf(clip, 1))

      expect((await ended(clip, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)

      const lines = body(clip, 'session_1/index.m3u8').toString().split('\n')

      expect([
        lines.filter(line => line.endsWith('/index.m3u8')),
        lines.filter(line => line.startsWith('#EXT-X-STREAM-INF:')).map(line => /^#EXT-X-STREAM-INF:(BANDWIDTH=\d+,AVERAGE-BANDWIDTH=\d+),/.exec(line)![1]),
        foldersOf(paths(clip).filter(path => !path.endsWith('.m3u8'))),
      ]).toEqual([
        ['mid/index.m3u8', 'high/index.m3u8', 'low/index.m3u8'],
        ['BANDWIDTH=800000,AVERAGE-BANDWIDTH=768000', 'BANDWIDTH=5000000,AVERAGE-BANDWIDTH=4500000', 'BANDWIDTH=190000,AVERAGE-BANDWIDTH=180000'],
        foldersOf([
          'session_1/mid/mid.init',
          'session_1/high/high.init',
          'session_1/low/low.init',
          'session_1/mid/segment_1001.m4s',
          'session_1/high/segment_1001.m4s',
          'session_1/low/segment_1001.m4s',
          'session_1/mid/segment_1002.m4s',
          'session_1/high/segment_1002.m4s',
          'session_1/low/segment_1002.m4s',
        ]),
      ])
    })

    it('resumes a paused clip on a later recording its recorder serves, sending that recording\'s initialization segment after a discontinuity', async () => {
      const realNow = Date.now

      await using clip = await wiredClip()

      await stream(clip, 2)
      await judge(clip, 0)
      await judge(clip, 1)

      const clipID = await startAt(clip, placeOf(clip, 0))

      expect(await stopAt(clip, endOf(clip, 1), BufferUploadStopAction.PAUSE)).toBe(clipID)
      await eventually(() => expect(paths(clip)).toContain(`session_${clipID}/high/segment_1002.m4s`))

      // The hub closes the first recording and opens the next a minute later on its timeline, which the recorder serves from its buffer's latest keyframe.
      clip.client.event(Protocols.DATA_SEND, Topics.CLOSE, { reason: HDSProtocolSpecificErrorReason.NORMAL, streamId: 1 })
      await eventually(() => expect(clip.recording.closed).toBe(true))
      vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 60 * 1000)

      const begin = vi.spyOn(feedOf(clip.camera), 'begin')

      clip.client.request(Protocols.DATA_SEND, Topics.OPEN, {
        reason: 'motion',
        streamId: 2,
        target: 'controller',
        type: 'ipcamera.recording',
      })
      await eventually(() => expect(begin).toHaveBeenCalledTimes(2))

      const later = begin.mock.results[1].value as ServedRecording

      frames(clip.tier(), clip.written, 2 * SEGMENT_FRAMES + clip.written, { sound: false })
      await eventually(() => expect(later.length).toBe(2))
      await judge(clip, 0, true, later)
      await judge(clip, 1, true, later)

      expect(await startAt(clip, placeOf(clip, 0, later))).toBe(clipID)
      await eventually(() => expect(paths(clip)).toContain(`session_${clipID}/high/segment_1004.m4s`))
      await stopAt(clip, endOf(clip, 1, later))

      expect((await ended(clip, clipID)).type).toBe(CameraBufferEventType.CMAF_SESSION_STOP)
      expect(paths(clip).filter(path => !path.endsWith('index.m3u8'))).toEqual([
        `session_${clipID}/high/high.init`,
        ...segmentsOf(clipID, 2),
        `session_${clipID}/high/high_2.init`,
        ...segmentsOf(clipID, 4).slice(2),
      ])
      expect(body(clip, `session_${clipID}/high/high_2.init`)).toEqual(later.run?.initialization)

      const playlist = body(clip, `session_${clipID}/high/index.m3u8`).toString()

      expect(playlist).toContain(`segment_1002.m4s\n#EXT-X-DISCONTINUITY\n#EXT-X-KEY:${keyAttributes(contentKeyOf(CAMERA_KEY))}\n#EXT-X-MAP:URI="high_2.init"\n`)
      expect(playlist).toBe(closingMediaPlaylist({
        keyAttributes: keyAttributes(contentKeyOf(CAMERA_KEY)),
        segments: [1, 1, 2, 2].map(initialization => ({ initialization, seconds: 4 })),
        targetDuration: WIRED_TARGET_DURATION,
        track: ClipTrack.high,
      }))
    })

    it('walks each packet of a capability camera\'s recording once, the served recording taking what the writer\'s walk read', async () => {
      const walks = vi.fn()

      vi.resetModules()
      vi.doMock('../mp4/mp4Boxes.js', async (importOriginal) => {
        const original = await importOriginal<typeof import('../mp4/mp4Boxes.js')>()

        return {
          ...original,
          walkBoxes: (...parameters: Parameters<typeof original.walkBoxes>) => {
            walks()

            return original.walkBoxes(...parameters)
          },
        }
      })

      try {
        await import('../../definitions/index.js')

        const { RecordingManagement } = await import('../RecordingManagement.js')
        const { ServedRecordings: FreshServedRecordings } = await import('./ServedRecording.js')
        const { DataStreamClient: FreshDataStreamClient } = await import('../../../test-utils/dataStreamClient.js')
        const delegate = new LiveDelegate()
        const feed = new FreshServedRecordings(QUIET_FEED)
        const begin = vi.spyOn(feed, 'begin')
        const management = new RecordingManagement(mockRecordingOptions, delegate, new Set([EventTriggerOption.MOTION]), undefined, undefined, {
          feed,
          recorders: new Map([
            [QUIET_SENSOR, delegate],
          ]),
          reporter: detachedReporter(),
          sensors: [QUIET_SENSOR],
        })
        const packets = skeletonPackets()

        management.recordingManagementService.getCharacteristic(Characteristic.SelectedCameraRecordingConfiguration).setValue(SELECTED_CONFIGURATION)
        management.recordingManagementService.getCharacteristic(Characteristic.Active).setValue(Characteristic.Active.ACTIVE)

        const client = await FreshDataStreamClient.connect(management.dataStreamManagement)

        client.request(Protocols.DATA_SEND, Topics.OPEN, {
          reason: 'motion',
          streamId: 1,
          target: 'controller',
          type: 'ipcamera.recording',
        })
        await settle()
        walks.mockClear()
        delegate.push(...packets.map((data, index) => ({ data, isLast: index === packets.length - 1 })))
        await eventually(() => expect(client.events(Protocols.DATA_SEND, Topics.DATA)).toHaveLength(packets.length))

        expect(walks).toHaveBeenCalledTimes(packets.length)
        expect((begin.mock.results[0].value as ServedRecording).length).toBe(packets.length - 1)
        client.event(Protocols.DATA_SEND, Topics.ACK, { endOfStream: true, streamId: 1 })
        management.destroy()
        feed[Symbol.dispose]()
      } finally {
        vi.doUnmock('../mp4/mp4Boxes.js')
        vi.resetModules()
      }
    })

    it('ends its clip and its upload at a factory reset, emptying the queue and dropping every served recording, which the recording\'s end adds '
      + 'nothing to', async () => {
      const open = vi.spyOn(IngestSession, 'open')

      await using clip = await wiredClip({
        answer: answers({
          'session_1/high/segment_1001.m4s': [
            { hold: true },
          ],
        }),
      })
      const sequenceNumber = clip.management.services.buffer.getCharacteristic(Characteristic.BufferEventSequenceNumber)

      await stream(clip)
      await judge(clip, 0)
      await startAt(clip, placeOf(clip, 0))
      await eventually(() => expect(paths(clip)).toContain('session_1/high/segment_1001.m4s'))

      const counter = sequenceNumber.value as number
      const feed = feedOf(clip.camera)
      const place = placeOf(clip, 0)

      clip.camera.handleFactoryReset()

      const sessions = await Promise.all(open.mock.results.map(async ({ value }) => await (value as Promise<IngestSession>)))

      // @ts-expect-error: private access
      await eventually(() => expect(sessions.every(session => session.session.destroyed)).toBe(true))
      expect(await queried(clip.management, clip.connection)).toEqual([])
      expect(sequenceNumber.value as number).toBeGreaterThan(counter)
      expect(clip.recording.closed).toBe(true)
      expect(feed.fragmentAt(place, 'start')).toBeUndefined()

      const kept = clip.recording.length
      const sent = clip.mock.requests.length

      // The recorder ends its recording at the reset, and its end marker reaches the hub after the feed has dropped the recording.
      await eventually(() => expect(clip.client.events(Protocols.DATA_SEND, Topics.DATA).at(-1)?.endOfStream).toBe(true))

      expect(clip.recording.length).toBe(kept)
      expect(held(clip.recording)).not.toContain(true)
      expect(clip.mock.requests).toHaveLength(sent)

      clip.accessory.removeController(clip.camera)

      expect(feedOf(clip.camera)).toBeUndefined()
    })

    it('drops its identity, its queue and its clip at an accessory\'s destroy mid-clip, its unpublish\'s end of the clip saving the sequence mark before the '
      + 'data is removed and nothing written to the record after it', async () => {
      await using clip = await wiredClip()
      const sequenceNumber = clip.management.services.buffer.getCharacteristic(Characteristic.BufferEventSequenceNumber)

      await stream(clip)
      await judge(clip, 0)

      // The counter also numbers the error event an overflow queues, which is why the loop drives edges until the counter reaches its target: the Start's Session Start
      // takes it to one short of the half step, and the clip's end would reach it.
      while ((sequenceNumber.value as number) < Number(SKIP_AHEAD / 2n) - 2) {
        clip.management.motionChanged((sequenceNumber.value as number) % 2 === 0)
      }

      await startAt(clip, placeOf(clip, 0))
      await eventually(() => expect(paths(clip)).toContain('session_1/index.m3u8'))

      // Switching the recording on saved the controller storage at the end of its turn, which the row lets land first. The spy reads only what the destroy
      // causes.
      await HAPStorage.storage().idle()

      const held = RecordingProvisioning.load(USERNAME, ACCESSORY_UUID)?.sequenceMark ?? -1n
      const key = RecordingProvisioning.persistKey(USERNAME)
      const setItem = vi.spyOn(HAPStorage.storage(), 'setItem')
      const removeItem = vi.spyOn(HAPStorage.storage(), 'removeItem')

      await clip.accessory.destroy()
      await sleep(100)

      // The destroy's unpublish takes the camera out of service, and the clip's end that causes saves a sequence mark past the one the record held, before
      // the data's removal deletes the record, which nothing writes after it.
      const removed = removeItem.mock.invocationCallOrder[removeItem.mock.calls.findIndex(([removing]) => removing === key)]
      const writes = setItem.mock.calls.map(([written, value], index) => [
        written,
        BigInt((value as { accessories: Record<string, { sequenceMark: string }> }).accessories[ACCESSORY_UUID].sequenceMark) > held,
        setItem.mock.invocationCallOrder[index] < removed,
      ])

      // @ts-expect-error: private access
      expect(clip.camera.accessoryContext.username).toBeUndefined()
      // @ts-expect-error: private access
      expect(clip.management.clips.size).toBe(0)
      await expect(queried(clip.management, clip.connection)).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
      expect(writes).toEqual([
        [key, true, true],
      ])
      expect(RecordingProvisioning.load(USERNAME, ACCESSORY_UUID)).toBeUndefined()
      expect(storedText(key)).toBeUndefined()
    })

    it('drops a bridged camera\'s identity and its clip at its bridge\'s destroy mid-clip, writing nothing to the record after the data is removed', async () => {
      const bridge = new Bridge('Bridge', uuid.generate('cmaf recording management wiring bridge'))

      accessories.push(bridge)

      await using clip = await wiredClip({}, { bridge })

      await stream(clip)
      await judge(clip, 0)
      await startAt(clip, placeOf(clip, 0))
      await eventually(() => expect(paths(clip)).toContain('session_1/index.m3u8'))

      // Switching the recording on saved the controller storage at the end of its turn, which the row lets land first. The spy reads only what the destroy
      // causes.
      await HAPStorage.storage().idle()

      const setItem = vi.spyOn(HAPStorage.storage(), 'setItem')

      await bridge.destroy()
      await sleep(100)

      // @ts-expect-error: private access
      expect(clip.camera.accessoryContext.username).toBeUndefined()
      // @ts-expect-error: private access
      expect(clip.management.clips.size).toBe(0)
      expect(setItem).not.toHaveBeenCalled()
      expect(RecordingProvisioning.load(USERNAME, ACCESSORY_UUID)).toBeUndefined()
    })

    describe('a camera replaced on its published accessory', () => {
      it('ends its open recording as cancelled inside the call, told to the running camera\'s listener before the call returns', async () => {
        const { camera, tier } = wiredCamera()
        const accessory = await publishedWith(camera)
        const log: string[] = []

        camera.on('recording-started', () => void log.push('started'))
        camera.on('recording-ended', ({ outcome }) => void log.push(`ended ${outcome}`))
        await pull(camera, tier)
        log.push('call')
        accessory.replaceController(camera, wiredCamera().camera)
        log.push('returned')

        expect(log).toEqual([
          'started',
          'call',
          'ended cancelled',
          'returned',
        ])
      })

      it('ends a clip still uploading inside the call, its upload canceled before the call returns, and the replacement loads the record, its marks raised '
        + 'as at a restart', async () => {
        const open = vi.spyOn(IngestSession, 'open')

        await using clip = await wiredClip({
          answer: answers({
            'session_1/high/segment_1001.m4s': [
              { hold: true },
            ],
          }),
        })

        await stream(clip)
        await judge(clip, 0)
        await startAt(clip, placeOf(clip, 0))
        await eventually(() => expect(paths(clip)).toContain('session_1/high/segment_1001.m4s'))

        const entry = RecordingProvisioning.load(USERNAME, ACCESSORY_UUID)!
        const sessions = await Promise.all(open.mock.results.map(async ({ value }) => await (value as Promise<IngestSession>)))
        const replacement = wiredCamera().camera

        clip.accessory.replaceController(clip.camera, replacement)

        // @ts-expect-error: private access
        expect(sessions.map(session => session.failure?.message)).toEqual(sessions.map(() => 'The ingest session was canceled.'))
        // @ts-expect-error: private access
        await eventually(() => expect(sessions.every(session => session.session.destroyed)).toBe(true))
        // The credential, the Camera Key and the publishing point stay, and the replacement raises the marks as a restart raises them.
        expect(RecordingProvisioning.load(USERNAME, ACCESSORY_UUID)).toStrictEqual({
          ...entry,
          clipMark: entry.clipMark! + 16n,
          sequenceMark: entry.sequenceMark! + SKIP_AHEAD,
        })
        expect(await read(managementOf(replacement), Characteristic.CameraRecordingPublishingPoint, clip.connection)).not.toBe('')
      })

      it('ends a hub\'s data stream connection inside the call, and the hub\'s next connection reaches the replacement\'s', async () => {
        const { camera } = wiredCamera()
        const accessory = await publishedWith(camera)
        const replacement = wiredCamera().camera
        const client = await DataStreamClient.connect(camera.recordingManagement!.dataStreamManagement)

        await settle()

        expect(client.socket.end).not.toHaveBeenCalled()

        accessory.replaceController(camera, replacement)

        expect(client.socket.end).toHaveBeenCalledOnce()

        client.closeSocket()

        const next = await DataStreamClient.connect(replacement.recordingManagement!.dataStreamManagement)

        expect(next.answerTo(1)?.header).toMatchObject({ protocol: 'control', response: 'hello', status: 0 })
      })

      it('allows a replacement inside the start of a tier on demand that a hub\'s recording open raised, which prints nothing a turn later', async () => {
        const warn = vi.spyOn(console, 'warn')
        const error = vi.spyOn(console, 'error')
        const { camera, delegate } = wiredCamera(false)
        const replacement = wiredCamera(false).camera
        const accessory = await publishedWith(camera)
        const thrown: unknown[] = []

        delegate.tierDemandStarted.mockImplementationOnce(async () => {
          try {
            accessory.replaceController(camera, replacement)
          } catch (cause) {
            thrown.push(cause)
          }
        })
        await pull(camera)
        await new Promise(resolve => setImmediate(resolve))
        await settle()

        expect(streamsOf(delegate).map(({ reason }) => reason)).toEqual(['recording'])
        expect(thrown).toEqual([])
        // @ts-expect-error: private access
        expect(accessory.activeCameraController).toBe(replacement)
        expect([warn.mock.calls, error.mock.calls]).toEqual([[], []])
      })
    })
  })
})

// What the accessory cache holds of a characteristic.
function CharacteristicSerialize(characteristic: CharacteristicType): unknown {
  return Characteristic.serialize(characteristic)
}
