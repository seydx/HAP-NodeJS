import type { Socket } from 'node:dgram'
import type { Mock } from 'vitest'

import type { ScriptedTierDelegate } from '../../test-utils/cameraFixtures.js'
import type { SampleFixture, WrittenFrame } from '../../test-utils/mp4Fixtures.js'
import type { RTPVectorStream } from '../../test-utils/rtpVectors.js'
import type { Deferred } from '../../test-utils/settle.js'
import type { KeepingSink } from '../../test-utils/talkbackSink.js'
import type {
  CameraControllerServiceMap,
  CameraLiveView,
  CameraLiveViewBitrateRequest,
  CameraLiveViewEnd,
  CameraLiveViewLoss,
  CameraRecordingEnd,
} from '../controller/index.js'
import type { AccessoryInformation, CameraGlobalOperatingMode, CameraMultiTierRTPStreamManagement } from '../definitions/index.js'
import type { AsyncDisposableStack } from '../util/asyncDisposableStack.js'
import type { HAPConnection } from '../util/eventedhttp.js'
import type { RTPStreamingControlRequest, RTPStreamingControlResponse } from './capabilities/rtpStreaming.js'
import type { SetupEndpointsResponse, SRTPParameters } from './capabilities/setupEndpoints.js'
import type { CameraDebugEvent } from './diagnostics/debugChannels.js'
import type { CameraProblem } from './diagnostics/problems.js'
import type { MultiTierStreamManagementOptions, MultiTierStreamManagementState } from './MultiTierStreamManagement.js'
import type { StreamingEnabledChange } from './OperatingModePolicy.js'
import type { RecordingPacket } from './RecordingManagement.js'
import type {
  CameraVideoSensor,
  MultiTierStreamingDelegate,
  SensorStreamTiers,
  StreamTierMedium,
  TalkbackSink,
  TierFrame,
  TierStream,
} from './StreamingOptions.js'
import type { FrameConsumer, TierDemand, TierHolder } from './TierTable.js'
import type { WebRTCStreamManagementOptions } from './WebRTCStreamManagement.js'

import { Buffer } from 'node:buffer'
import crypto from 'node:crypto'
import dgram from 'node:dgram'

import tweetnacl from 'tweetnacl'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import {
  advanceAsync,
  buildEmitterConnection,
  capabilitiesCameraOptions,
  createCameraControllerOptions,
  disposableFor,
  disposedOf,
  endsOf,
  frames,
  handPublishedContext,
  idleStreaming,
  keepStreaming,
  keptRunning,
  NUMBERED_ACCESSORY_UUID,
  openingStamp,
  pendingStart,
  recordedAlone,
  recordingUses,
  savedMapOf,
  scriptedTierDelegate,
  signalOf,
  streamsOf,
  tierSetOf,
  videoSensor,
  webRTCStreamingOptions,
} from '../../test-utils/cameraFixtures.js'
import { captureDebug, captureDebugEvents } from '../../test-utils/engineDebug.js'
import { HAPHTTPClient } from '../../test-utils/HAPHTTPClient.js'
import {
  hvcC,
  initializationSegment,
  opusSampleEntry,
  pictureSample,
  soundSample,
  TIER_STREAM_PARAMETER_SETS,
  tierStreamFragment,
  tierStreamInitialization,
  visualSampleEntry,
  withParameterSets,
  writeTierFrame,
} from '../../test-utils/mp4Fixtures.js'
import { PairVerifyClient } from '../../test-utils/PairVerifyClient.js'
import { ReferenceSRTP } from '../../test-utils/ReferenceSRTP.js'
import { detachedReporter, problemsOf } from '../../test-utils/reporterFixtures.js'
import { nalUnit, RTP_VECTORS, tierFrameData, vectorFrameData } from '../../test-utils/rtpVectors.js'
import { deferred, fakeTimeoutSignals, settle, until } from '../../test-utils/settle.js'
import { keepingSink } from '../../test-utils/talkbackSink.js'
import { Accessory, AccessoryEventTypes, Categories, MDNSAdvertiser } from '../Accessory.js'
import { Bridge } from '../Bridge.js'
import { Characteristic, CharacteristicEventTypes } from '../Characteristic.js'
import { CameraController, CameraControllerEvents } from '../controller/index.js'
import { HDSProtocolError, HDSProtocolSpecificErrorReason } from '../datastream/index.js'
import { HAPHTTPCode, HAPStatus } from '../HAPServer.js'
import { AccessoryInfo, PermissionTypes } from '../model/AccessoryInfo.js'
import { Service, ServiceEventTypes } from '../Service.js'
import { ntpTime } from '../util/ntp.js'
import { awaitEventOnce } from '../util/promise-utils.js'
import * as uuid from '../util/uuid.js'
import { TierBuffer } from './buffer/CameraBuffer.js'
import { CameraSensorIntent, CameraSensorType, decodeCameraCapabilities } from './capabilities/cameraSensors.js'
import { decodeRTPStreamingControlResponse, encodeRTPStreamingControlRequest, RTPStreamingCommand, RTPStreamingStatus } from './capabilities/rtpStreaming.js'
import { decodeSetupEndpointsResponse, encodeSetupEndpointsRequest, SetupEndpointsStatus, SRTPCryptoSuites } from './capabilities/setupEndpoints.js'
import { encodeSupportedAudioStreamTiers, encodeSupportedVideoStreamTiers } from './capabilities/streamTiers.js'
import { GlobalOperatingMode } from './GlobalOperatingMode.js'
import { MultiTierStreamManagement } from './MultiTierStreamManagement.js'
import { OperatingModePolicy } from './OperatingModePolicy.js'
import { FrameCutter } from './rtp/FrameCutter.js'
import { SEQUENCE_RANGE } from './rtp/packetRules.js'
import { DELEGATE_CALL_TIMEOUT } from './session/settleWithin.js'
import { SRTPContext } from './srtp/SRTPContext.js'
import { bestStreamTier } from './StreamingOptions.js'
import { TierPacer } from './TierPacer.js'
import { TierHold, TierTable } from './TierTable.js'

import '../definitions/index.js'

const SENSOR_UUID = 'A1B2C3D4-0000-4000-8000-000000000001'
const SERVICE_KEY = 'cameraCapabilities:multiTierStream:a1b2c3d4-0000-4000-8000-000000000001'
const UNKNOWN_SESSION = 'e7f1c3a2-5b4d-4e6f-9a8b-0c1d2e3f4a5b'

const SENSOR = videoSensor(SENSOR_UUID)

// The fixture's tiers: video tiers 1 to 3 at payload type 99 and audio tier 1 at payload type 110.
const TIERS = tierSetOf(SENSOR)

// The first sensor with tier 1 viewed alone, tiers 2 and 3 viewed and recorded and a 4K tier 4 recorded alone, which no viewer is offered.
const RECORDED_ALONE_SENSOR: CameraVideoSensor = {
  ...SENSOR,
  tiers: [
    ...recordingUses([2, 3], [3]),
    recordedAlone(),
  ],
}

// The master keys and salts the controller writes for its own streams, and the SSRCs its Start names.
const CONTROLLER_KEYS: Record<StreamTierMedium, SRTPParameters> = {
  video: {
    cryptoSuite: SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80,
    masterKey: Buffer.alloc(16, 0x11),
    masterSalt: Buffer.alloc(14, 0x22),
  },
  audio: {
    cryptoSuite: SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80,
    masterKey: Buffer.alloc(16, 0x33),
    masterSalt: Buffer.alloc(14, 0x44),
  },
}
const CONTROLLER_SSRCS: Record<StreamTierMedium, number> = { video: 0xAABBCCDD, audio: 0x11223344 }

// The RTCP packets a controller sends: a receiver report with one report block, a picture loss indication and a full intra request.
const RECEIVER_REPORT = '81c90007aabbccdd112233440000000000000064000000000000000000000000'
const PICTURE_LOSS = '81ce0002aabbccdd11223344'
const FULL_INTRA_REQUEST = '84ce0004aabbccdd000000001122334407000000'

interface Harness {
  delegate: ScriptedTierDelegate
  policy: OperatingModePolicy
  global: CameraGlobalOperatingMode
  management: MultiTierStreamManagement
  service: CameraMultiTierRTPStreamManagement
  table: TierTable
  changes: StreamingEnabledChange[]
}

// The controller's end of a session's media: one socket per medium on loopback port 0, each recording every datagram the accessory sends it.
interface Endpoint {
  sockets: Record<StreamTierMedium, Socket>
  ports: Record<StreamTierMedium, number>
  received: Record<StreamTierMedium, Buffer[]>
}

type Prepared = Extract<SetupEndpointsResponse, { status: SetupEndpointsStatus.SUCCESS }> & { sessionIdentifier: string }

// A view a row ends by one of its paths: its management's harness, the session's answer and the connection that opened it.
type EndingView = Harness & { readonly answer: Prepared, readonly connection: HAPConnection }

// The managements and sockets a row creates, ended and closed after it.
const managements: MultiTierStreamManagement[] = []
const sockets: Socket[] = []

/* A management over a policy that projects the camera's state through a Camera Global Operating Mode service alone: HomeKit Camera Active has one
 * projection, configured as the camera controller configures it unless a row configures it itself. Its tier table is built from the delegate and the tiers
 * a row hands it, the fixture's by default, as the camera controller builds a sensor's table, and a row's delegate reaches every demand call. It holds the
 * specification's floor of five sessions unless a row hands its own bound, as the camera controller hands the bound its options boundary defaulted, and
 * reads the Speaker unmuted unless a row hands its own reader.
 */
function harness(options: Partial<Omit<MultiTierStreamManagementOptions, 'table'>> & {
  configure?: boolean
  service?: CameraMultiTierRTPStreamManagement
  tiers?: SensorStreamTiers
} = {}): Harness {
  const scripted = scriptedTierDelegate()
  const { configure = true, delegate = scripted, reporter = detachedReporter(), service, speakerMuted = () => false, tiers = TIERS, ...overrides } = options
  const policy = new OperatingModePolicy()
  const global = new GlobalOperatingMode(policy).service
  const changes: StreamingEnabledChange[] = []
  const table = new TierTable(delegate, tiers, tier => new TierBuffer(tier), reporter)
  const management = new MultiTierStreamManagement({
    delegate,
    table,
    maxSessions: 5,
    onStreamingEnabledChange: change => changes.push(change),
    reporter,
    speakerMuted,
    ...overrides,
  }, policy, service)

  managements.push(management)

  if (configure) {
    management.configureServices()
  }

  return {
    delegate: scripted,
    policy,
    global,
    management,
    service: management.getService(),
    table,
    changes,
  }
}

// The UDP sockets the process holds open.
function udpSockets(): number {
  return process.getActiveResourcesInfo().filter(name => name === 'UDPWrap').length
}

async function endpoint(): Promise<Endpoint> {
  const bound = async (): Promise<Socket> => new Promise((resolve) => {
    const socket = dgram.createSocket('udp4')
    sockets.push(socket)
    socket.bind(0, '127.0.0.1', () => resolve(socket))
  })
  const video = await bound()
  const audio = await bound()
  const received: Record<StreamTierMedium, Buffer[]> = { video: [], audio: [] }

  video.on('message', datagram => received.video.push(datagram))
  audio.on('message', datagram => received.audio.push(datagram))

  return {
    sockets: { video, audio },
    ports: { video: video.address().port, audio: audio.address().port },
    received,
  }
}

function setupRequest(from: Endpoint, sessionIdentifier: string, keys: Record<StreamTierMedium, SRTPParameters> = CONTROLLER_KEYS): string {
  return encodeSetupEndpointsRequest({
    sessionIdentifier,
    controllerAddress: {
      addressVersion: 'ipv4',
      address: '127.0.0.1',
      videoRTPPort: from.ports.video,
      audioRTPPort: from.ports.audio,
    },
    videoSRTPParameters: keys.video,
    audioSRTPParameters: keys.audio,
  })
}

async function readSetupEndpoints(service: CameraMultiTierRTPStreamManagement, connection?: HAPConnection): Promise<unknown> {
  return service.getCharacteristic(Characteristic.SetupEndpoints).handleGetRequest(connection)
}

// Writes Setup Endpoints for a new session and answers the write's own settlement, for a row that reads a write the management fails.
async function writeSetup(service: CameraMultiTierRTPStreamManagement, connection: HAPConnection, from: Endpoint): Promise<unknown> {
  return await service.getCharacteristic(Characteristic.SetupEndpoints).handleSetRequest(setupRequest(from, crypto.randomUUID()), connection)
}

// Writes Setup Endpoints and reads the writer's answer back on its connection, as a hub does.
async function prepare(service: CameraMultiTierRTPStreamManagement, connection: HAPConnection, from: Endpoint, sessionIdentifier: string, request?: string):
Promise<SetupEndpointsResponse> {
  await service.getCharacteristic(Characteristic.SetupEndpoints).handleSetRequest(request ?? setupRequest(from, sessionIdentifier), connection)

  return decodeSetupEndpointsResponse(await readSetupEndpoints(service, connection) as string)
}

async function control(service: CameraMultiTierRTPStreamManagement, connection: HAPConnection, request: RTPStreamingControlRequest):
Promise<RTPStreamingControlResponse> {
  return decodeRTPStreamingControlResponse(await service.getCharacteristic(Characteristic.RTPStreamingControl)
    .handleSetRequest(encodeRTPStreamingControlRequest(request), connection) as string)
}

async function start(service: CameraMultiTierRTPStreamManagement, connection: HAPConnection, sessionIdentifier: string, videoTier = 1, audioTier = 1):
Promise<RTPStreamingStatus> {
  return (await control(service, connection, {
    sessionIdentifier,
    command: RTPStreamingCommand.START,
    videoTier,
    videoSSRC: CONTROLLER_SSRCS.video,
    audioTier,
    audioSSRC: CONTROLLER_SSRCS.audio,
  })).status
}

async function end(service: CameraMultiTierRTPStreamManagement, connection: HAPConnection, sessionIdentifier: string): Promise<RTPStreamingStatus> {
  return (await control(service, connection, { sessionIdentifier, command: RTPStreamingCommand.END })).status
}

// The accessory's answer for a session the row prepares and starts, which every packet the controller receives is verified under.
async function streaming(service: CameraMultiTierRTPStreamManagement, connection: HAPConnection, from: Endpoint, videoTier = 1): Promise<Prepared> {
  const sessionIdentifier = crypto.randomUUID()
  const answer = await prepare(service, connection, from, sessionIdentifier)

  if (answer.status !== SetupEndpointsStatus.SUCCESS) {
    throw new Error(`The Setup Endpoints answered status ${answer.status}.`)
  }

  expect(await start(service, connection, sessionIdentifier, videoTier)).toBe(RTPStreamingStatus.SUCCESS)

  return answer as Prepared
}

// The stream the delegate was handed for a video tier's demand, the latest when the tier had several.
function streamOf(delegate: ScriptedTierDelegate, tierId = 1): TierStream {
  return streamsOf(delegate, tierId).at(-1)!
}

// A holder that holds a tier on the table itself rather than through a session, with a route for a failed tier the row reads.
function scriptedHolder(): TierHolder & { tierFailed: Mock<() => void> } {
  return {
    tierFailed: vi.fn<() => void>(),
  }
}

// One frame a frame consumer took: the frame as handed over, a copy of its bytes at the hand-over, its timestamp and whether it opened a run.
interface TakenFrame {
  readonly frame: TierFrame
  readonly data: Buffer
  readonly timestamp: number
  readonly opensRun: boolean
}

// A frame consumer that keeps each frame it takes, its bytes copied before the hand-over returns as the contract asks.
function scriptedFrameConsumer(): FrameConsumer & { taken: TakenFrame[] } {
  const taken: TakenFrame[] = []

  return {
    taken,
    take: (frame, timestamp, opensRun) => {
      taken.push({
        frame,
        data: Buffer.from(frame.data),
        timestamp,
        opensRun,
      })
    },
  }
}

// The ends of a video tier's demands: each release of the disposable a start registered, one at each end, a withdrawal's among them.
function endedCalls(delegate: ScriptedTierDelegate, tierId = 1): number {
  return endsOf(delegate, tierId)
}

// Each demand the delegate started has ended once, through the disposable its start registered on the very stream its start handed out, released once
// whether its start settled or was withdrawn while pending.
function expectEndsNameTheirStreams(delegate: ScriptedTierDelegate, demands: number): void {
  const streams = streamsOf(delegate)

  expect([
    streams.length,
    endsOf(delegate),
  ]).toEqual([demands, demands])

  for (const stream of streams) {
    expect(disposedOf(delegate, stream)).toBe(1)
  }
}

// The vectors' HEVC stream, whose frames the rows write, cut at the 1228 octets a demand under the fixture's IPv6 connection cuts.
const HEVC = RTP_VECTORS.stream
const CUT = 1228

// The NAL unit header of an HEVC picture slice, TRAIL_R in the lowest temporal sub-layer, which a row's own units open with.
const SLICE = Buffer.from([0x02, 0x01])

// A frame of one vector frame's units, at a time in microseconds.
function vectorFrame(stream: RTPVectorStream, index: number, time = 0): TierFrame {
  return {
    data: vectorFrameData(stream.frames[index]),
    time,
  }
}

// A frame of one HEVC slice of a given length, at a time in microseconds.
function sliceFrame(length: number, time = 0, discontinuity = false): WrittenFrame {
  return {
    data: tierFrameData([
      nalUnit(SLICE, length),
    ]),
    time,
    discontinuity,
  }
}

// A frame written as a keyframe that opens its stream or its run, HEVC's parameter sets in band before its units: a consumer of the live pictures, which
// is sent no picture before a keyframe, is sent it first, and its demand raises no parameter-set problem.
function keyframeWithSets(frame: WrittenFrame): WrittenFrame {
  return {
    ...frame,
    data: withParameterSets(frame.data),
    keyframe: true,
  }
}

// A picture sample of a keyframe of one 300-octet slice, its parameter sets in band, which opens its stream or its run.
function keyframeSample(): SampleFixture {
  return pictureSample(keyframeWithSets(sliceFrame(300)).data, true)
}

// The payload of the one aggregation packet a keyframe of a slice of a given length cuts into with its parameter sets: the packet's header, and each unit
// behind its length in two octets.
function setsAggregated(length: number): number {
  return 2 + TIER_STREAM_PARAMETER_SETS.reduce((total, unit) => total + 2 + unit.length, 0) + 2 + length
}

// Each RTP packet a session's medium received, in the order it arrived and unprotected under the session's keys, its sender reports passed over.
function unprotected(answer: Prepared, from: Endpoint, medium: StreamTierMedium): Buffer[] {
  const reference = new ReferenceSRTP(medium === 'video'
    ? answer.videoSRTPParameters
    : answer.audioSRTPParameters)

  return from.received[medium].filter(datagram => datagram[1] !== 200).map(datagram => reference.unprotect(datagram)!)
}

// The payload a fragmentation unit carries after its three octets of headers at the vectors' size: a unit two octets of header longer than a whole
// number of them is cut into exactly that number of packets.
const FRAGMENT_PAYLOAD = CUT - 12 - 3

// A frame of one HEVC slice the cutter makes into exactly the given number of packets, at a time in microseconds.
function burstFrame(packets: number, time = 0): TierFrame {
  return {
    data: tierFrameData([
      nalUnit(SLICE, SLICE.length + packets * FRAGMENT_PAYLOAD),
    ]),
    time,
  }
}

// A keyframe the cutter makes into exactly the given number of packets, at a time in microseconds: an aggregation packet of its parameter sets, and the
// fragments of one slice after it.
function burstKeyframe(packets: number, time = 0): WrittenFrame {
  return keyframeWithSets(burstFrame(packets - 1, time))
}

// One datagram an accessory's socket was handed: the view it was handed, a copy of the view's bytes at the send, and the send's completion, which reports
// no error or the one a row hands it.
interface HeldSend {
  readonly view: Buffer
  readonly sent: Buffer
  readonly complete: () => void
  readonly fail: (error: Error) => void
}

// Holds every packet an accessory's socket is handed with a completion, rather than sending it. A row decides when each send completes and fills a
// sender's pool with sends in flight. A sender report, which takes no completion, is passed over.
function holdSends(socket: Socket): HeldSend[] {
  const held: HeldSend[] = []

  vi.spyOn(socket, 'send').mockImplementation(((view: Buffer, completion?: unknown) => {
    if (typeof completion === 'function') {
      held.push({
        view,
        sent: Buffer.from(view),
        complete: () => completion(null),
        fail: error => completion(error),
      })
    }
  }) as unknown as Socket['send'])

  return held
}

// Completes the first held sends in the order they were made, answering how many of their datagrams still held their bytes from the send at their completion.
function complete(held: HeldSend[], count = held.length): number {
  let intact = 0

  for (const send of held.splice(0, count)) {
    intact += send.view.equals(send.sent)
      ? 1
      : 0
    send.complete()
  }

  return intact
}

// Completes every send a socket holds, in the order they were made, answering the datagrams they sent.
function flush(held: HeldSend[]): Buffer[] {
  const sent = held.map(send => send.sent)

  complete(held)

  return sent
}

// Holds every packet each of a session's sockets is handed, as holdSends holds one socket's.
function heldSockets(sessionSockets: Record<StreamTierMedium, Socket>): Record<StreamTierMedium, HeldSend[]> {
  return {
    video: holdSends(sessionSockets.video),
    audio: holdSends(sessionSockets.audio),
  }
}

// Whether a medium's packets, in the order a session sent them, carry sequence numbers that run on one at a time from the first, wrapping as RTP's do.
function unbroken(packets: readonly Buffer[]): boolean {
  return packets.every((packet, index) => ((packet.readUInt16BE(2) - packets[0].readUInt16BE(2)) & 0xFFFF) === index)
}

// A plain RTP packet: version 2, a payload type of 96 and an SSRC of its own, which a talkback row rewrites as a controller's.
function rtpPacket(sequence: number, payloadLength: number): Buffer {
  const packet = Buffer.alloc(12 + payloadLength)
  packet[0] = 0x80
  packet[1] = 96
  packet.writeUInt16BE(sequence, 2)
  packet.writeUInt32BE((sequence * 3000) >>> 0, 4)
  packet.writeUInt32BE(0x01020304, 8)

  for (let octet = 12; octet < packet.length; octet++) {
    packet[octet] = (octet * 7 + sequence) & 0xFF
  }

  return packet
}

// Sends a datagram, already protected, from the controller's socket for a medium to the accessory's port for it.
function sendDatagram(from: Endpoint, answer: Prepared, medium: StreamTierMedium, packet: Buffer): void {
  const port = medium === 'video'
    ? answer.accessoryAddress.videoRTPPort
    : answer.accessoryAddress.audioRTPPort

  from.sockets[medium].send(packet, port, '127.0.0.1')
}

/* A controller's reports for one session, as a controller sends them throughout a view: each call sends the accessory one authenticated receiver report
 * from the controller's audio socket, under the one SRTCP context the controller keeps for the session, which restarts the session's liveness window, and
 * waits for the accessory to read it.
 */
function reports(from: Endpoint, answer: Prepared): () => Promise<void> {
  const reference = new ReferenceSRTP(CONTROLLER_KEYS.audio)
  const unprotect = vi.spyOn(SRTPContext.prototype, 'unprotectRTCP')

  return async () => {
    const read = unprotect.mock.calls.length

    sendDatagram(from, answer, 'audio', reference.protectRTCP(Buffer.from(RECEIVER_REPORT, 'hex')))
    await until(() => unprotect.mock.calls.length > read)
  }
}

// A plain talkback packet as a controller sends it: by default the fixture's audio payload type, 110, and the SSRC the controller's Start names for audio.
// A receiver report from the controller's video SSRC with one report block about the SSRC given (RFC 3550 6.4.2).
function receiverReport(ssrc: number, fractionLost: number, packetsLost: number, highestSequence: number, jitter: number, lsr = 0, dlsr = 0): Buffer {
  const report = Buffer.alloc(32)

  report[0] = 0x81
  report[1] = 201
  report.writeUInt16BE(7, 2)
  report.writeUInt32BE(CONTROLLER_SSRCS.video, 4)
  report.writeUInt32BE(ssrc, 8)
  report[12] = fractionLost
  report.writeUIntBE(packetsLost & 0xFFFFFF, 13, 3)
  report.writeUInt32BE(highestSequence, 16)
  report.writeUInt32BE(jitter, 20)
  report.writeUInt32BE(lsr, 24)
  report.writeUInt32BE(dlsr, 28)

  return report
}

// A temporary maximum media stream bitrate request (RFC 5104 4.2.1) with one entry: the SSRC, then the exponent, the mantissa and the overhead.
function bitrateRequest(ssrc: number, exponent: number, mantissa: number): Buffer {
  const request = Buffer.alloc(20)

  request[0] = 0x83
  request[1] = 205
  request.writeUInt16BE(4, 2)
  request.writeUInt32BE(CONTROLLER_SSRCS.video, 4)
  request.writeUInt32BE(ssrc, 12)
  request.writeUInt32BE(((exponent << 26) | (mantissa << 9) | 40) >>> 0, 16)

  return request
}

function talkbackPacket(sequence: number, { payloadType = 110, ssrc = CONTROLLER_SSRCS.audio } = {}): Buffer {
  const packet = rtpPacket(sequence, 40)
  packet[1] = payloadType
  packet.writeUInt32BE(ssrc, 8)

  return packet
}

// The accessory's sockets for the session a row prepared last, as a createSocket spy saw them made: its last two, video then audio.
function accessorySockets(createSocket: { mock: { results: { value: unknown }[] } }): Record<StreamTierMedium, Socket> {
  const [video, audio] = createSocket.mock.results.slice(-2).map(result => result.value as Socket)

  return { video, audio }
}

// The mocks are restored before the real timers return, which is why a row that spies on a mock timer leaves the real one in place for the rows after it.
afterEach(async () => {
  vi.restoreAllMocks()
  vi.useRealTimers()

  await Promise.all(managements.splice(0).map(async management => management.destroy()))
  await Promise.all(sockets.splice(0).map(async socket => new Promise<void>(resolve => socket.close(() => resolve()))))
  // A closed socket leaves the process's resources a turn or two after its close callback: the next row reads its base only once every one has gone, and a
  // socket a row leaves open holds this hook until it fails.
  await until(() => udpSockets() === 0)
})

// Lets two turns of the event loop run, which a closed socket takes to leave the process's resources after its close callback returns.
async function released(): Promise<void> {
  await settle()
  await settle()
}

describe('multiTierStreamManagement', () => {
  describe('construction and status active', () => {
    it('builds the service under its sensor with streaming enabled and its static characteristics, and adopts a saved one with its streaming enabled', () => {
      const { management, service } = harness()

      expect(service.UUID).toBe(Service.CameraMultiTierRTPStreamManagement.UUID)
      expect(service.subtype).toBe(SENSOR_UUID.toLowerCase())
      expect(management.serviceKey).toBe(SERVICE_KEY)
      expect(MultiTierStreamManagement.serviceKey(SENSOR_UUID)).toBe(SERVICE_KEY)
      expect(service.getCharacteristic(Characteristic.StreamingEnabled).value).toBe(true)
      expect(service.getCharacteristic(Characteristic.SensorUUID).value).toBe(uuid.write(SENSOR_UUID).toString('base64'))
      expect(service.getCharacteristic(Characteristic.SupportedVideoStreamTiers).value).toBe(encodeSupportedVideoStreamTiers(TIERS.videoStreamTiers))
      expect(service.getCharacteristic(Characteristic.SupportedAudioStreamTiers).value).toBe(encodeSupportedAudioStreamTiers(TIERS.audioStreamTiers))
      expect(service.getCharacteristic(Characteristic.SupportedRTPConfiguration).value).toBe('AgEA')
      expect(service.getCharacteristic(Characteristic.SetupEndpoints).props).toMatchObject({ transient: true, sensitive: true })
      expect(service.getCharacteristic(Characteristic.RTPStreamingControl).props.transient).toBe(true)

      const saved = new Service.CameraMultiTierRTPStreamManagement('', 'saved')
      saved.updateCharacteristic(Characteristic.StreamingEnabled, false)
      const adopted = harness({ service: saved })

      expect(adopted.service).toBe(saved)
      expect(saved.getCharacteristic(Characteristic.StreamingEnabled).value).toBe(false)
      expect(saved.getCharacteristic(Characteristic.SupportedRTPConfiguration).value).toBe('AgEA')
    })

    it('writes status active from the policy at writeStatusActive, on for a camera that is on and off for one turned off before it, its configure services '
      + 'writing none', () => {
      const on = harness()
      const saved = new Service.CameraMultiTierRTPStreamManagement('', 'saved')
      saved.updateCharacteristic(Characteristic.StatusActive, true)
      const off = harness({ configure: false, service: saved })
      const read = (): unknown[] => [on, off].map(({ service }) => service.getCharacteristic(Characteristic.StatusActive).value)
      off.global.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)

      off.management.configureServices()

      const configured = read()

      on.management.writeStatusActive()
      off.management.writeStatusActive()

      expect([
        configured,
        read(),
      ]).toEqual([
        [false, true],
        [true, false],
      ])
    })

    it('reads status active through the policy and refuses a start for a direct assignment the derivation never hears', async () => {
      const { global, service } = harness()
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const sessionIdentifier = crypto.randomUUID()
      expect(await prepare(service, connection, from, sessionIdentifier)).toMatchObject({ status: SetupEndpointsStatus.SUCCESS })

      global.getCharacteristic(Characteristic.HomeKitCameraActive).value = Characteristic.HomeKitCameraActive.OFF

      expect(await start(service, connection, sessionIdentifier)).toBe(RTPStreamingStatus.ERROR)
      await expect(service.getCharacteristic(Characteristic.StatusActive).handleGetRequest()).resolves.toBe(false)
    })
  })

  describe('setup endpoints', () => {
    it('answers success with the accessory\'s address, its two bound ports, its own keys and two 32-bit SSRCs, for the writer\'s read alone', async () => {
      const { service } = harness()
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const sessionIdentifier = crypto.randomUUID()

      const answer = await prepare(service, connection, from, sessionIdentifier)

      expect(answer).toMatchObject({
        status: SetupEndpointsStatus.SUCCESS,
        sessionIdentifier,
        accessoryAddress: { addressVersion: 'ipv4', address: '127.0.0.1' },
      })

      const { accessoryAddress, audioSRTPParameters, audioSSRC, videoSRTPParameters, videoSSRC } = answer as Prepared

      expect(accessoryAddress.videoRTPPort).toBeGreaterThan(0)
      expect(accessoryAddress.audioRTPPort).toBeGreaterThan(0)
      expect(accessoryAddress.videoRTPPort).not.toBe(accessoryAddress.audioRTPPort)
      for (const parameters of [videoSRTPParameters, audioSRTPParameters]) {
        expect(parameters.cryptoSuite).toBe(SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80)
        expect(parameters.masterKey).toHaveLength(16)
        expect(parameters.masterSalt).toHaveLength(14)
        expect(parameters.masterKey.equals(CONTROLLER_KEYS.video.masterKey)).toBe(false)
      }
      for (const ssrc of [videoSSRC, audioSSRC]) {
        expect(Number.isInteger(ssrc) && ssrc >= 0 && ssrc < 0x100000000).toBe(true)
      }
      expect(videoSSRC).not.toBe(audioSSRC)
      await expect(readSetupEndpoints(service, buildEmitterConnection())).resolves.toBe('AgEC')
      await expect(readSetupEndpoints(service)).resolves.toBe('AgEC')
    })

    // An unpaired connection is one a server in insecure mode lets through: alive, and never authenticated.
    it('serves a write from an unpaired connection that is alive, its read on that connection answering the write', async () => {
      const { service } = harness()
      const from = await endpoint()
      const sessionIdentifier = crypto.randomUUID()

      expect(await prepare(service, buildEmitterConnection('IPv6', { paired: false }), from, sessionIdentifier)).toMatchObject({
        status: SetupEndpointsStatus.SUCCESS,
        sessionIdentifier,
      })
    })

    it('answers error naming the session for a refused suite, a short key, status active off and no local address, binding nothing', async () => {
      const { service } = harness()
      const from = await endpoint()
      const createSocket = vi.spyOn(dgram, 'createSocket')
      const refusedAs = async (connection: HAPConnection, request: string, sessionIdentifier: string): Promise<void> => {
        expect(await prepare(service, connection, from, sessionIdentifier, request)).toEqual({ status: SetupEndpointsStatus.ERROR, sessionIdentifier })
      }

      const suite = crypto.randomUUID()
      await refusedAs(buildEmitterConnection(), setupRequest(from, suite, {
        ...CONTROLLER_KEYS,
        video: { ...CONTROLLER_KEYS.video, cryptoSuite: SRTPCryptoSuites.AES_CM_256_HMAC_SHA1_80 },
      }), suite)

      const key = crypto.randomUUID()
      await refusedAs(buildEmitterConnection(), setupRequest(from, key, {
        ...CONTROLLER_KEYS,
        audio: {
          ...CONTROLLER_KEYS.audio,
          masterKey: Buffer.alloc(15, 0x33),
        },
      }), key)

      const addressless = buildEmitterConnection()
      vi.spyOn(addressless, 'getLocalAddress').mockImplementation(() => {
        throw new Error('The interface has no IPv4 address.')
      })
      const local = crypto.randomUUID()
      await refusedAs(addressless, setupRequest(from, local), local)

      service.updateCharacteristic(Characteristic.StreamingEnabled, false)
      const disabled = crypto.randomUUID()
      await refusedAs(buildEmitterConnection(), setupRequest(from, disabled), disabled)

      expect(createSocket).not.toHaveBeenCalled()
    })

    it('answers busy once prepared sessions over five connections fill the service, and admits a sixth at a maxSessions of 6', async () => {
      const from = await endpoint()
      const sessionIdentifier = crypto.randomUUID()
      const filled = async (service: CameraMultiTierRTPStreamManagement): Promise<void> => {
        for (let index = 0; index < 5; index++) {
          expect(await prepare(service, buildEmitterConnection(), from, crypto.randomUUID())).toMatchObject({ status: SetupEndpointsStatus.SUCCESS })
        }
      }

      const { service } = harness()
      await filled(service)

      expect(await prepare(service, buildEmitterConnection(), from, sessionIdentifier)).toEqual({ status: SetupEndpointsStatus.BUSY, sessionIdentifier })

      const wider = harness({ maxSessions: 6 })
      await filled(wider.service)

      expect(await prepare(wider.service, buildEmitterConnection(), from, sessionIdentifier)).toMatchObject({ status: SetupEndpointsStatus.SUCCESS })
    })

    it('answers error to another connection naming a held identifier, and unknown session identifier to its start and its end', async () => {
      const { service } = harness()
      const from = await endpoint()
      const owner = buildEmitterConnection()
      const other = buildEmitterConnection()
      const sessionIdentifier = crypto.randomUUID()
      await prepare(service, owner, from, sessionIdentifier)

      expect(await prepare(service, other, from, sessionIdentifier)).toEqual({ status: SetupEndpointsStatus.ERROR, sessionIdentifier })
      expect(await start(service, other, sessionIdentifier)).toBe(RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER)
      expect(await end(service, other, sessionIdentifier)).toBe(RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER)
      expect(await start(service, owner, sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
    })

    it('replaces a connection\'s prepared session at its next write, closing its sockets, and refuses a streaming session\'s identifier', async () => {
      const { service } = harness()
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const base = udpSockets()
      const first = crypto.randomUUID()
      const second = crypto.randomUUID()

      const replaced = await prepare(service, connection, from, first)
      const again = await prepare(service, connection, from, first)
      await released()

      expect(again).toMatchObject({ status: SetupEndpointsStatus.SUCCESS, sessionIdentifier: first })
      expect(again).not.toEqual(replaced)
      expect(udpSockets()).toBe(base + 2)

      expect(await prepare(service, connection, from, second)).toMatchObject({ status: SetupEndpointsStatus.SUCCESS })
      await released()

      expect(udpSockets()).toBe(base + 2)
      expect(await start(service, connection, first)).toBe(RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER)
      expect(await start(service, connection, second)).toBe(RTPStreamingStatus.SUCCESS)
      expect(await prepare(service, connection, from, second)).toEqual({ status: SetupEndpointsStatus.ERROR, sessionIdentifier: second })
    })

    it('ends a prepared session at the prepare timeout and releases its answer, and never a started one', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      })
      fakeTimeoutSignals()
      const { delegate, service } = harness()
      const from = await endpoint()
      const base = udpSockets()
      const idle = buildEmitterConnection()
      const active = buildEmitterConnection()
      const abandoned = crypto.randomUUID()
      await prepare(service, idle, from, abandoned)
      const started = await streaming(service, active, from)
      const report = reports(from, started)

      // The started session's tier hands over pictures through the wait, which keeps its demand inside its silence bounds, and its controller reports
      // inside each liveness window, as a controller does throughout a view.
      for (const elapsed of [0, 20000]) {
        await keepStreaming([
          streamOf(delegate),
        ], 20000, { advance: advanceAsync, from: elapsed * 1000 })
        await report()
      }

      await keepStreaming([
        streamOf(delegate),
      ], 19999, { advance: advanceAsync, from: 40000000 })

      expect(decodeSetupEndpointsResponse(await readSetupEndpoints(service, idle) as string)).toMatchObject({ status: SetupEndpointsStatus.SUCCESS })

      await vi.advanceTimersByTimeAsync(1)
      await until(() => udpSockets() === base + 2)

      await expect(readSetupEndpoints(service, idle)).resolves.toBe('AgEC')
      expect(await start(service, idle, abandoned)).toBe(RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER)
      expect(await end(service, active, started.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
      await until(() => udpSockets() === base)
    })

    it('refuses an undecodable write to either control point and a plugin\'s write with invalid value in request, holding nothing', async () => {
      const { service } = harness()
      const connection = buildEmitterConnection()

      for (const type of [Characteristic.SetupEndpoints, Characteristic.RTPStreamingControl]) {
        const characteristic = service.getCharacteristic(type)
        const plugin = encodeRTPStreamingControlRequest({ sessionIdentifier: UNKNOWN_SESSION, command: RTPStreamingCommand.END })

        await expect(characteristic.handleSetRequest('AAAA', connection)).rejects.toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
        await expect(characteristic.handleSetRequest(plugin)).rejects.toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
      }

      await expect(readSetupEndpoints(service, connection)).resolves.toBe('AgEC')
      await expect(service.getCharacteristic(Characteristic.RTPStreamingControl).handleGetRequest(connection)).resolves.toBe('')
      expect(connection.listenerCount('closed')).toBe(0)
    })

    it('writes the key and salt lengths in its debug events and never their bytes, in a sentence or in any detail', async () => {
      const { service } = harness()
      const from = await endpoint()
      const events = captureDebugEvents('HAP-NodeJS:Camera:MultiTier')
      const answer = await prepare(service, buildEmitterConnection(), from, crypto.randomUUID())
      const { audioSRTPParameters, videoSRTPParameters } = answer as Prepared

      // Each debug event is read whole, its sentence and every detail it carries, as a subscriber of the channel hears it.
      const written = events.map(event => JSON.stringify(event))

      expect(events.map(({ sentence }) => sentence).join('\n')).toContain('controller key lengths 16 and 16 and salt lengths 14 and 14')

      for (const event of written) {
        for (const secret of [
          CONTROLLER_KEYS.video.masterKey,
          CONTROLLER_KEYS.video.masterSalt,
          CONTROLLER_KEYS.audio.masterKey,
          CONTROLLER_KEYS.audio.masterSalt,
          videoSRTPParameters.masterKey,
          videoSRTPParameters.masterSalt,
          audioSRTPParameters.masterKey,
          audioSRTPParameters.masterSalt,
        ]) {
          expect(event).not.toContain(secret.toString('hex'))
          expect(event).not.toContain(secret.toString('base64'))
        }

        expect(event).not.toContain('"type":"Buffer"')
      }
    })
  })

  describe('start and the tier demands', () => {
    it('starts one demand for the video tier a Start joins, its picture and its sound alike, calling the delegate with the sensor, the tier and the '
      + 'stream', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const { delegate, service } = harness()
      const from = await endpoint()
      await streaming(service, buildEmitterConnection(), from)

      expect(delegate.tierDemandStarted.mock.calls).toEqual([
        [
          streamOf(delegate),
          expect.any(AbortSignal),
        ],
      ])
      expect(streamOf(delegate).tier).toMatchObject({
        id: 1,
        sensorUUID: SENSOR_UUID.toLowerCase(),
      })
      expect(streamOf(delegate).statistics().consumers).toBe(2)

      // The plugin writes a keyframe, which the first session is sent, before a second session's Start joins the same demand.
      writeTierFrame(streamOf(delegate), 'video', keyframeWithSets(sliceFrame(300)))
      await vi.advanceTimersByTimeAsync(0)
      await until(() => from.received.video.length === 1)
      await streaming(service, buildEmitterConnection(), from)

      expect(delegate.tierDemandStarted).toHaveBeenCalledOnce()
    })

    it('calls the delegate once for each video tier a consumer raises, picture or sound, with the stream its demand hands out, and never for the audio tier',
      async () => {
        const { delegate, table } = harness()
        const tiers = [
          ...table.videoTiers.values(),
        ]
        const holds = tiers.map((tier, index) => table.joinFrames(tier, index === 0
          ? 'audio'
          : 'video', scriptedHolder(), scriptedFrameConsumer()))

        expect(tiers.length).toBeGreaterThan(1)
        expect(delegate.tierDemandStarted.mock.calls).toEqual(tiers.map(({ demand }) => [
          demand,
          expect.any(AbortSignal),
        ]))
        expect(streamsOf(delegate).map(({ tier }) => [tier.sensorUUID, tier.id])).toEqual(tiers.map(({ tierId }) => [
          SENSOR_UUID.toLowerCase(),
          tierId,
        ]))

        for (const hold of holds) {
          hold.release()
        }

        await settle()
      })

    it('cuts a demand\'s frames at the size the listening family decides, a 1300-octet unit whole under IPv4 and in two fragments under the default', async () => {
      const unit = nalUnit(SLICE, 1300)

      for (const [family, types] of [
        [
          'IPv4',
          [1],
        ],
        [
          'IPv6',
          [49, 49],
        ],
      ] as const) {
        vi.useFakeTimers({
          toFake: ['setTimeout', 'clearTimeout', 'performance'],
        })
        fakeTimeoutSignals()
        const { delegate, service } = harness()
        const from = await endpoint()
        const answer = await streaming(service, family === 'IPv4'
          ? buildEmitterConnection('IPv4')
          : buildEmitterConnection(), from)

        // The stream opens on a keyframe of one aggregation packet, and the unit's frame a frame's length after it is the one the row reads.
        writeTierFrame(streamOf(delegate), 'video', keyframeWithSets(sliceFrame(300)))
        writeTierFrame(streamOf(delegate), 'video', {
          data: tierFrameData([unit]),
          time: 33333,
        })
        await vi.advanceTimersByTimeAsync(34)
        await until(() => from.received.video.length === 1 + types.length)
        await settle()

        const packets = unprotected(answer, from, 'video').slice(1)

        // A single NAL unit packet carries the unit with its own header, and a fragmentation unit carries the bytes after that header behind three octets.
        const data = packets.map(packet => packet.subarray(types.length === 1
          ? 14
          : 15))

        expect({
          family,
          types: packets.map(packet => (packet[12] >> 1) & 0x3F),
        }).toEqual({ family, types })
        expect(Buffer.concat(data).equals(unit.subarray(SLICE.length))).toBe(true)
      }
    })

    it('sends the session whose Start raises a demand the stream written inside its tierDemandStarted, timed and counted, throwing nothing from the write',
      async () => {
        // The row reads the steady clock through its own spies: the mock clock runs the pacer's timer alone. The clock's origin is held at a whole
        // millisecond as the table is made, and each moment the row compares stands whole milliseconds after it, which puts no timestamp on a half tick,
        // where the timestamps the row compares could round apart and miss their distance by one.
        vi.useFakeTimers({
          toFake: ['setTimeout', 'clearTimeout'],
        })
        fakeTimeoutSignals()
        const origin = Math.ceil(performance.now())
        const made = vi.spyOn(performance, 'now').mockReturnValue(origin)
        const { delegate, service } = harness()
        made.mockRestore()
        const from = await endpoint()
        const moment = origin + 1000
        const thrown: unknown[] = []
        // A fragment of one picture sample of a 300-octet slice at a decode time, each run's first a keyframe carrying its parameter sets.
        const picture = (decodeTime: bigint, keyframe = false): Buffer => tierStreamFragment({
          picture: [
            keyframe
              ? keyframeSample()
              : pictureSample(sliceFrame(300).data),
          ],
          pictureTime: decodeTime,
        })

        delegate.tierDemandStarted.mockImplementationOnce(async (stream) => {
          const now = vi.spyOn(performance, 'now').mockReturnValue(moment)

          try {
            stream.write(tierStreamInitialization())
            stream.write(picture(0n, true))
          } catch (error) {
            thrown.push(error)
          } finally {
            now.mockRestore()
          }
        })

        const answer = await streaming(service, buildEmitterConnection(), from)
        const stream = streamOf(delegate)
        const opening = vi.spyOn(performance, 'now').mockReturnValue(moment)

        await vi.advanceTimersByTimeAsync(0)
        opening.mockRestore()

        // A sample one interval after the first, five seconds later, is placed by its time's distance from the first, and the sample after a discontinuity at
        // that moment at the moment's own timestamp: the reopened run stands 450000 ticks after the first sample, and the later sample one interval after it.
        const later = vi.spyOn(performance, 'now').mockReturnValue(moment + 5000)
        stream.write(picture(3000n))
        stream.discontinuity()
        stream.write(picture(0n, true))
        await vi.advanceTimersByTimeAsync(0)
        later.mockRestore()
        await until(() => from.received.video.length === 3)

        const [inside, placed, reopened] = unprotected(answer, from, 'video').map(packet => packet.readUInt32BE(4))

        expect(thrown).toEqual([])
        expect([(placed - inside) >>> 0, (reopened - inside) >>> 0]).toEqual([3000, 450000])
        expect(stream.statistics()).toEqual({
          packets: 3,
          bytes: 2 * (12 + setsAggregated(300)) + (12 + 300),
          drops: 0,
          consumers: 2,
        })
      })

    it('sends the session whose Start raises a demand the picture and the sound its plugin writes inside tierDemandStarted, in a turn after the Start\'s '
      + 'joins', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const { delegate, service } = harness()
      const from = await endpoint()

      delegate.tierDemandStarted.mockImplementationOnce(async (stream) => {
        stream.write(tierStreamInitialization())
        stream.write(tierStreamFragment({
          picture: [
            keyframeSample(),
          ],
          sound: [
            soundSample(Buffer.alloc(60, 0x78)),
          ],
        }))
      })

      const answer = await streaming(service, buildEmitterConnection(), from)

      // Nothing is sent inside the plugin's call: the pacer sends the picture and the sound in its own turn.
      expect(streamOf(delegate).statistics().packets).toBe(0)

      await vi.advanceTimersByTimeAsync(0)
      await until(() => (from.received.video.length === 1) && (from.received.audio.length === 1))

      expect(unprotected(answer, from, 'video').map(packet => packet.subarray(12).length)).toEqual([
        setsAggregated(300),
      ])
      expect(unprotected(answer, from, 'audio').map(packet => packet.subarray(12))).toEqual([
        Buffer.alloc(60, 0x78),
      ])
    })

    it('answers Success at once for a demand whose start rejects or never settles, the refused stream ignoring every write with no end sent, and one cut '
      + 'at its bound withdrawn and ended once', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      })
      fakeTimeoutSignals()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { delegate, service } = harness()
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const refused = crypto.randomUUID()
      await prepare(service, connection, from, refused)
      delegate.tierDemandStarted.mockImplementation(async () => {
        throw new Error('The encoder is busy.')
      })

      expect(await start(service, connection, refused)).toBe(RTPStreamingStatus.SUCCESS)
      await settle()

      // A stream of one picture sample and one sound sample larger than a payload, which a live demand would send and count as dropped.
      const refusedStream = streamOf(delegate)
      refusedStream.write(tierStreamInitialization())
      refusedStream.write(tierStreamFragment({
        picture: [
          pictureSample(sliceFrame(300).data),
        ],
        sound: [
          soundSample(Buffer.alloc(CUT)),
        ],
      }))

      expect(endedCalls(delegate)).toBe(0)
      expect(refusedStream.statistics()).toEqual({
        packets: 0,
        bytes: 0,
        drops: 0,
        consumers: 0,
      })
      expect(await end(service, connection, refused)).toBe(RTPStreamingStatus.SUCCESS)

      // A second session's Start is answered at once while its tier's start pends, and the start's own bound withdraws that start.
      const waiting = crypto.randomUUID()
      const waitingAnswer = await prepare(service, connection, from, waiting) as Prepared
      delegate.tierDemandStarted.mockReset()
      const pending = pendingStart(delegate)

      expect(await start(service, connection, waiting)).toBe(RTPStreamingStatus.SUCCESS)

      // The session's controller reports inside its liveness window, as a controller does throughout a view.
      const cutStream = streamOf(delegate)
      await vi.advanceTimersByTimeAsync(20000)
      await reports(from, waitingAnswer)()
      await vi.advanceTimersByTimeAsync(9999)

      expect(warn).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1)
      await settle()
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0][0]).toContain('did not settle tierDemandStarted for the video tier 1')
      expect(endedCalls(delegate)).toBe(1)
      expect(signalOf(delegate, cutStream).aborted).toBe(true)

      // The withdrawal released what the start registered, and its later settling releases nothing more.
      pending.resolve()
      await settle()

      expect(disposedOf(delegate, cutStream)).toBe(1)
      expect(await end(service, connection, waiting)).toBe(RTPStreamingStatus.SUCCESS)
    })

    it('answers a Start at once whose tier\'s start never settles, the start\'s bound withdrawing it with one warning at 30 seconds and none before',
      async () => {
        vi.useFakeTimers({
          toFake: ['setTimeout', 'clearTimeout'],
        })
        fakeTimeoutSignals()
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
        vi.spyOn(console, 'error').mockImplementation(() => undefined)
        const { delegate, service } = harness()
        const from = await endpoint()
        const connection = buildEmitterConnection()
        const identifier = crypto.randomUUID()
        const answer = await prepare(service, connection, from, identifier) as Prepared
        delegate.tierDemandStarted.mockImplementation(async () => new Promise<void>(() => undefined))

        expect(await start(service, connection, identifier)).toBe(RTPStreamingStatus.SUCCESS)

        // The session's controller reports inside its liveness window, as a controller does throughout a view.
        await vi.advanceTimersByTimeAsync(20000)
        await reports(from, answer)()
        await vi.advanceTimersByTimeAsync(9999)

        expect(warn).not.toHaveBeenCalled()

        await vi.advanceTimersByTimeAsync(1)
        await settle()
        expect(warn).toHaveBeenCalledTimes(1)
        expect(warn.mock.calls[0][0]).toContain('did not settle tierDemandStarted for the video tier 1')
        expect(await end(service, connection, identifier)).toBe(RTPStreamingStatus.SUCCESS)
      })

    it('answers a Start at once whose tier\'s start never settles, the bound withdrawing the one demand it holds for both media with one warning and ending '
      + 'it once', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      })
      fakeTimeoutSignals()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { delegate, service } = harness()
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const identifier = crypto.randomUUID()
      const answer = await prepare(service, connection, from, identifier) as Prepared
      const pending = pendingStart(delegate)

      expect(await start(service, connection, identifier)).toBe(RTPStreamingStatus.SUCCESS)

      // The session's controller reports inside its liveness window, as a controller does throughout a view.
      await vi.advanceTimersByTimeAsync(20000)
      await reports(from, answer)()
      await vi.advanceTimersByTimeAsync(DELEGATE_CALL_TIMEOUT - 20000)
      await settle()
      expect(warn).toHaveBeenCalledTimes(1)
      expect(delegate.tierDemandStarted).toHaveBeenCalledOnce()
      expect(endedCalls(delegate)).toBe(1)
      expect(signalOf(delegate, streamOf(delegate)).aborted).toBe(true)

      // The withdrawal released what the start registered, and its later settling releases nothing more.
      pending.resolve()
      await settle()

      expect(disposedOf(delegate, streamOf(delegate))).toBe(1)
      expect(await end(service, connection, identifier)).toBe(RTPStreamingStatus.SUCCESS)
    })

    it('answers at once a Start that joins at 20 seconds a pending demand whose earlier Start\'s session closed at 10 seconds, the demand\'s bound '
      + 'withdrawing it at 30 seconds with its one warning and no other line, and the session asking for the tier again a second later', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      })
      fakeTimeoutSignals()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { delegate, service } = harness()
      const earlierEndpoint = await endpoint()
      const laterEndpoint = await endpoint()
      const earlier = buildEmitterConnection()
      const later = buildEmitterConnection()
      const earlierIdentifier = crypto.randomUUID()
      const laterIdentifier = crypto.randomUUID()
      await prepare(service, earlier, earlierEndpoint, earlierIdentifier)
      await prepare(service, later, laterEndpoint, laterIdentifier)
      pendingStart(delegate)

      // The earlier Start raises the demand and is answered at once, and its connection closes at 10 seconds, which leaves the demand ending.
      expect(await start(service, earlier, earlierIdentifier)).toBe(RTPStreamingStatus.SUCCESS)

      await vi.advanceTimersByTimeAsync(10000)
      earlier.emit('closed')
      await vi.advanceTimersByTimeAsync(10000)

      expect(await start(service, later, laterIdentifier)).toBe(RTPStreamingStatus.SUCCESS)

      await vi.advanceTimersByTimeAsync(9999)
      await settle()

      expect([warn.mock.calls.length, delegate.tierDemandStarted.mock.calls.length]).toEqual([0, 1])

      await vi.advanceTimersByTimeAsync(1)
      await settle()

      expect(warn.mock.calls).toEqual([
        [
          `MultiTierStreamingDelegate did not settle tierDemandStarted for the video tier 1 of the video sensor "${SENSOR_UUID.toLowerCase()}" within 30 `
          + 'seconds: the demand is withdrawn and every join waiting on it is refused.',
        ],
      ])

      // The session streams on, and its standing join raises a new demand a second after the cut, which starts.
      await vi.advanceTimersByTimeAsync(1000)
      await settle()

      expect([delegate.tierDemandStarted.mock.calls.length, error.mock.calls.length]).toEqual([2, 0])
      expect(await end(service, later, laterIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
    })

    it('ends a demand whose last session leaves while its start is pending '
      + 'once the start resolves or rejects, releasing what the start registered once', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { delegate, service } = harness()
      const from = await endpoint()

      for (const outcome of ['resolves', 'rejects'] as const) {
        const connection = buildEmitterConnection()
        const sessionIdentifier = crypto.randomUUID()
        await prepare(service, connection, from, sessionIdentifier)
        const pending = pendingStart(delegate)

        expect(await start(service, connection, sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
        await settle()
        connection.emit('closed')
        await settle()
        expect(disposedOf(delegate, streamOf(delegate))).toBe(0)
        expect(signalOf(delegate, streamOf(delegate)).aborted).toBe(false)

        if (outcome === 'resolves') {
          pending.resolve()
        } else {
          pending.reject(new Error('The video encoder failed to start.'))
        }
        await settle()

        // A start that resolves ends its demand, and one that rejects is refused, each releasing once what the start registered.
        expect({
          outcome,
          ended: disposedOf(delegate, streamOf(delegate)),
        }).toEqual({
          outcome,
          ended: 1,
        })
      }
    })

    it('withdraws a demand whose start never settles at a reset or a destroy with one debug event and no warning or problem, and ends it no more at a later '
      + 'reset or destroy', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      for (const ending of ['reset', 'destroy'] as const) {
        const { problems, reporter } = problemsOf()
        const { delegate, management, service } = harness({ reporter })
        const from = await endpoint()
        const connection = buildEmitterConnection()
        const sessionIdentifier = crypto.randomUUID()
        await prepare(service, connection, from, sessionIdentifier)
        const pending = pendingStart(delegate)
        const events = captureDebugEvents('HAP-NodeJS:Camera:Tier')
        warn.mockClear()

        // The Start is answered at once while its tier's start never settles, and the reset or the destroy ends its session.
        expect(await start(service, connection, sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
        await settle()

        if (ending === 'reset') {
          management.handleFactoryReset()
        } else {
          await management.destroy()
        }

        // The library withdraws the start for its own reasons, the plugin having done nothing wrong, which is why it writes a debug event and raises no problem.
        const withdrawn = (): CameraDebugEvent[] => events.filter(({ kind }) => kind === 'start-withdrawn')

        expect({
          ending,
          ended: endedCalls(delegate),
          problems: problems.length,
          warnings: warn.mock.calls.length,
          withdrawn: withdrawn().length,
        }).toEqual({
          ending,
          ended: 1,
          problems: 0,
          warnings: 0,
          withdrawn: 1,
        })
        expect(withdrawn().map(({ sensorUUID, sentence, tierId }) => ({
          sensorUUID,
          sentence,
          tierId,
        }))).toEqual([
          {
            sensorUUID: SENSOR_UUID.toLowerCase(),
            sentence: `HAP-NodeJS withdrew the pending start of the video tier 1 of the video sensor "${SENSOR_UUID.toLowerCase()}" when its service ended `
              + 'every session: the demand is withdrawn and every join waiting on it is refused.',
            tierId: 1,
          },
        ])

        management.handleFactoryReset()
        await management.destroy()
        await settle()

        expect({
          ending,
          ended: endedCalls(delegate),
          problems: problems.length,
          warnings: warn.mock.calls.length,
          withdrawn: withdrawn().length,
        }).toEqual({
          ending,
          ended: 1,
          problems: 0,
          warnings: 0,
          withdrawn: 1,
        })

        // The withdrawal released what the start registered, and its later settling releases nothing more.
        pending.resolve()
        await settle()

        expect(disposedOf(delegate, streamOf(delegate))).toBe(1)
      }
    })

    it('releases what a streaming session\'s tier registered once, in its demand\'s end, at a reset that ends the session', async () => {
      const { delegate, management, service, table } = harness()
      const from = await endpoint()
      const connection = buildEmitterConnection()

      await streaming(service, connection, from)

      const stream = streamOf(delegate)
      const tier = table.videoTiers.get(1)!
      const inside: unknown[] = []

      // A cleanup registered once the start settled, which reads where the release runs: the demand ended while its tier still holds it.
      stream.defer(() => {
        inside.push([(stream as TierDemand).state, tier.demand === stream])
      })
      management.handleFactoryReset()
      await settle()
      management.handleFactoryReset()
      await settle()

      expect([
        inside,
        disposedOf(delegate, stream),
        tier.demand,
      ]).toEqual([
        [
          [
            'ended',
            true,
          ],
        ],
        1,
        undefined,
      ])
    })

    it('hands each demand\'s end the stream its start received, at its last consumer\'s leave and at a withdrawal', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { delegate, management, service } = harness()
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const answer = await streaming(service, connection, from)

      expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
      expectEndsNameTheirStreams(delegate, 1)

      // A second Start is answered at once on video tier 2, whose start never settles until a reset withdraws that demand.
      const waiting = crypto.randomUUID()
      await prepare(service, connection, from, waiting)
      const pending = pendingStart(delegate)

      expect(await start(service, connection, waiting, 2)).toBe(RTPStreamingStatus.SUCCESS)
      await settle()
      management.handleFactoryReset()

      // The reset's withdrawal is the library's own, which is why it prints no warning.
      expect(warn).not.toHaveBeenCalled()
      expectEndsNameTheirStreams(delegate, 2)

      // The withdrawal released what the start registered, and its later settling releases nothing more.
      pending.resolve()
      await settle()

      expect(disposedOf(delegate, streamOf(delegate, 2))).toBe(1)
    })

    it('moves a Start\'s standing join onto its session at Success when its tier\'s start rejects, the session joining the tier again a second later and '
      + 'answering a second Start error, and ends the demand it holds once at its End', async () => {
      // The steady clock is faked beside the timers, which keeps the pacer on the clock the tier's stream keeps step with.
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { delegate, management, service } = harness()
      const from = await endpoint()
      const refused = buildEmitterConnection()
      const refusedIdentifier = crypto.randomUUID()
      await prepare(service, refused, from, refusedIdentifier)
      delegate.tierDemandStarted.mockImplementationOnce(async () => {
        throw new Error('The encoder is busy.')
      })

      expect(await start(service, refused, refusedIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
      await settle()

      // @ts-expect-error: private access
      const { state } = management.sessions.get(refusedIdentifier) as { state: string }
      const before = [state, streamsOf(delegate, 1).length]

      await vi.advanceTimersByTimeAsync(1000)
      await settle()

      // The tier's next stream hands over a keyframe, which the session is sent.
      writeTierFrame(streamOf(delegate), 'video', keyframeWithSets(sliceFrame(300)))
      await vi.advanceTimersByTimeAsync(0)
      await until(() => from.received.video.length === 1)

      expect([
        before,
        streamsOf(delegate, 1).length,
        streamOf(delegate).statistics().consumers,
        await start(service, refused, refusedIdentifier),
      ]).toEqual([
        ['streaming', 1],
        2,
        2,
        RTPStreamingStatus.ERROR,
      ])

      const endedBefore = endedCalls(delegate)

      expect(await end(service, refused, refusedIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
      await settle()

      expect(endedCalls(delegate) - endedBefore).toBe(1)
    })

    it('keeps a demand whose only session left while its start was pending for a session that joins it, which it starts and serves with no end sent', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const { delegate, service } = harness()
      const leavingEndpoint = await endpoint()
      const joiningEndpoint = await endpoint()
      const closing = buildEmitterConnection()
      const joining = buildEmitterConnection()
      const left = crypto.randomUUID()
      const joined = crypto.randomUUID()
      const pending = deferred()
      await prepare(service, closing, leavingEndpoint, left)
      const answer = await prepare(service, joining, joiningEndpoint, joined) as Prepared
      pendingStart(delegate, pending)

      // The first Start is answered at once and its connection closes, which leaves the demand with no session while its start is still pending.
      expect(await start(service, closing, left)).toBe(RTPStreamingStatus.SUCCESS)
      await settle()
      closing.emit('closed')
      await settle()

      expect(await start(service, joining, joined)).toBe(RTPStreamingStatus.SUCCESS)
      await settle()
      pending.resolve()
      await settle()

      const stream = streamOf(delegate)
      writeTierFrame(stream, 'video', keyframeWithSets(sliceFrame(300)))
      await vi.advanceTimersByTimeAsync(0)
      await until(() => joiningEndpoint.received.video.length === 1)

      expect(delegate.tierDemandStarted).toHaveBeenCalledOnce()
      expect(endedCalls(delegate)).toBe(0)
      expect(unprotected(answer, joiningEndpoint, 'video')).toHaveLength(1)
      expect(stream.statistics()).toMatchObject({ packets: 1, consumers: 2 })
    })

    it('keeps a session answered at once whose demand\'s stream fails after its start returned a pending promise, and ends the demand once its start '
      + 'settles', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      })
      fakeTimeoutSignals()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { delegate, service } = harness()
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const identifier = crypto.randomUUID()
      const pending = deferred()
      await prepare(service, connection, from, identifier)
      pendingStart(delegate, pending)

      expect(await start(service, connection, identifier)).toBe(RTPStreamingStatus.SUCCESS)
      await settle()
      streamOf(delegate).fail('The encoder crashed.')
      await settle()
      expect(endedCalls(delegate)).toBe(0)

      pending.resolve()
      await settle()

      expect(endedCalls(delegate)).toBe(1)
      expect(warn).toHaveBeenCalledOnce()
      expect(await end(service, connection, identifier)).toBe(RTPStreamingStatus.SUCCESS)
    })

    it('logs a rejected tierDemandStarted once under its sentence, before its tier is asked for again', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      })
      fakeTimeoutSignals()
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { delegate, service } = harness()
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const identifier = crypto.randomUUID()
      await prepare(service, connection, from, identifier)
      delegate.tierDemandStarted.mockImplementationOnce(async () => {
        throw new Error('The video encoder is busy.')
      })

      expect(await start(service, connection, identifier)).toBe(RTPStreamingStatus.SUCCESS)
      await settle()

      expect(error).toHaveBeenCalledOnce()
      expect(String(error.mock.calls[0][0])).toMatch(/^MultiTierStreamingDelegate failed to start a tier demand: /)
      expect(delegate.tierDemandStarted).toHaveBeenCalledOnce()
      expect(await end(service, connection, identifier)).toBe(RTPStreamingStatus.SUCCESS)
    })

    it('refuses a demand whose tierDemandStarted throws in the calling turn as a rejection refuses it, answering Success and logging the throw once', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { delegate, service } = harness()
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const identifier = crypto.randomUUID()
      await prepare(service, connection, from, identifier)
      delegate.tierDemandStarted.mockImplementationOnce(() => {
        throw new Error('The video encoder is busy.')
      })

      expect(await start(service, connection, identifier)).toBe(RTPStreamingStatus.SUCCESS)
      await settle()

      const stream = streamOf(delegate)
      writeTierFrame(stream, 'video', sliceFrame(300))
      await vi.advanceTimersByTimeAsync(0)

      expect(error).toHaveBeenCalledOnce()
      expect(String(error.mock.calls[0][0])).toMatch(/^MultiTierStreamingDelegate failed to start a tier demand: /)
      expect(stream.statistics()).toEqual({
        packets: 0,
        bytes: 0,
        drops: 0,
        consumers: 0,
      })
      expect(endedCalls(delegate)).toBe(0)
      expect(await end(service, connection, identifier)).toBe(RTPStreamingStatus.SUCCESS)
    })

    it('keeps the senders of a session whose tier\'s start is refused, the same senders carrying on at the tier\'s return, and the tier another session '
      + 'streams as it was', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      })
      fakeTimeoutSignals()
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { delegate, management, service } = harness()
      const streamingEndpoint = await endpoint()
      const refusedEndpoint = await endpoint()
      await streaming(service, buildEmitterConnection(), streamingEndpoint)
      const connection = buildEmitterConnection()
      const refused = crypto.randomUUID()
      await prepare(service, connection, refusedEndpoint, refused)

      // The Start raises video tier 2, whose start rejects, beside tier 1, which the first session streams.
      delegate.tierDemandStarted.mockImplementationOnce(async () => {
        throw new Error('The second encoder is busy.')
      })

      expect(await start(service, connection, refused, 2)).toBe(RTPStreamingStatus.SUCCESS)
      await settle()

      // @ts-expect-error: private access
      const { media } = management.sessions.get(refused)
      const senders = [media.video.sender, media.audio.sender]
      const refusedStream = streamOf(delegate, 2)

      await vi.advanceTimersByTimeAsync(1000)
      await settle()

      expect([
        streamOf(delegate, 1).statistics().consumers,
        refusedStream.statistics().consumers,
        streamsOf(delegate, 2).length,
        streamOf(delegate, 2).statistics().consumers,
        senders.every(sender => sender !== undefined),
        (media.video.sender === senders[0]) && (media.audio.sender === senders[1]),
      ]).toEqual([
        2,
        0,
        2,
        2,
        true,
        true,
      ])
    })

    it('sends a session answered at once each frame the plugin writes while its video demand\'s start pends, and streams it on once the demand starts',
      async () => {
        vi.useFakeTimers({
          toFake: ['setTimeout', 'clearTimeout', 'performance'],
        })
        fakeTimeoutSignals()
        const { delegate, service } = harness()
        const from = await endpoint()
        const connection = buildEmitterConnection()
        const identifier = crypto.randomUUID()
        const pending = deferred()
        const answer = await prepare(service, connection, from, identifier) as Prepared
        pendingStart(delegate, pending)

        expect(await start(service, connection, identifier)).toBe(RTPStreamingStatus.SUCCESS)

        const stream = streamOf(delegate)

        expect(stream.statistics().consumers).toBe(2)

        writeTierFrame(stream, 'video', keyframeWithSets(sliceFrame(300, 0)))
        await vi.advanceTimersByTimeAsync(0)
        await until(() => from.received.video.length === 1)
        pending.resolve()
        await settle()

        // Written at the first frame's moment, the frame a frame's length later is due that length after it.
        writeTierFrame(stream, 'video', sliceFrame(300, 33333))
        await vi.advanceTimersByTimeAsync(34)
        await until(() => from.received.video.length === 2)

        expect(unprotected(answer, from, 'video').map(packet => packet.subarray(12).length)).toEqual([
          setsAggregated(300),
          300,
        ])
        expect(stream.statistics()).toMatchObject({ packets: 2, consumers: 2 })
      })

    it('keeps the session whose Start raised a demand its plugin fails inside tierDemandStarted, answering the Start Success and asking for the tier again '
      + 'a second later', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      })
      fakeTimeoutSignals()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { delegate, service } = harness()
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const identifier = crypto.randomUUID()
      await prepare(service, connection, from, identifier)
      delegate.tierDemandStarted.mockImplementationOnce((stream) => {
        stream.use(disposableFor(delegate, stream))
        stream.fail('The encoder failed to open.')
      })

      expect(await start(service, connection, identifier)).toBe(RTPStreamingStatus.SUCCESS)
      await settle()

      const inStart = [
        delegate.tierDemandStarted.mock.calls.length,
        warn.mock.calls.length,
        endedCalls(delegate),
      ]

      await vi.advanceTimersByTimeAsync(999)
      await settle()

      const before = delegate.tierDemandStarted.mock.calls.length

      await vi.advanceTimersByTimeAsync(1)
      await settle()

      expect([
        inStart,
        before,
        delegate.tierDemandStarted.mock.calls.length,
        streamOf(delegate).statistics().consumers,
      ]).toEqual([
        [1, 1, 1],
        1,
        2,
        2,
      ])
      expect(await end(service, connection, identifier)).toBe(RTPStreamingStatus.SUCCESS)
    })

    it('tells of a view at once for a Start whose tier\'s start rejects and one whose plugin fails its stream inside the start, and of none for a Start '
      + 'answered error, each view ending once with its session', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      })
      fakeTimeoutSignals()
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const views: string[] = []
      const { delegate, service } = harness({
        onLiveViewEnded: () => views.push('ended'),
        onLiveViewStarted: () => views.push('started'),
      })
      const from = await endpoint()
      const base = udpSockets()
      // Each session prepared on a connection of its own, which holds one prepared session at a time.
      const sessions = Array.from({ length: 3 }, () => ({
        connection: buildEmitterConnection(),
        identifier: crypto.randomUUID(),
      }))
      const [rejected, failed, refused] = sessions

      for (const { connection, identifier } of sessions) {
        await prepare(service, connection, from, identifier)
      }

      // A demand whose start rejects and one whose plugin fails its stream inside its start each answer Success, and a Start naming a video tier the
      // sensor does not offer answers error.
      delegate.tierDemandStarted.mockImplementationOnce(async () => {
        throw new Error('The encoder is busy.')
      })

      expect(await start(service, rejected.connection, rejected.identifier)).toBe(RTPStreamingStatus.SUCCESS)
      expect(views).toEqual(['started'])

      await settle()
      delegate.tierDemandStarted.mockImplementationOnce((stream) => {
        stream.fail('The encoder failed to open.')
      })

      expect(await start(service, failed.connection, failed.identifier, 2)).toBe(RTPStreamingStatus.SUCCESS)
      expect(views).toEqual(['started', 'started'])
      expect(await start(service, refused.connection, refused.identifier, 9)).toBe(RTPStreamingStatus.ERROR)

      for (const { connection, identifier } of sessions) {
        await end(service, connection, identifier)
      }

      await settle()
      await until(() => udpSockets() === base)

      expect(views).toEqual(['started', 'started', 'ended', 'ended'])
    })
  })

  it('answers error to a Start naming a tier whose use is \'record\', raising no demand for it, as to one naming a tier the sensor does not offer, and '
    + 'streams a tier it offers', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { delegate, service } = harness({
      tiers: tierSetOf(RECORDED_ALONE_SENSOR),
    })
    const from = await endpoint()
    const base = udpSockets()
    const connection = buildEmitterConnection()
    const refused = crypto.randomUUID()

    await prepare(service, connection, from, refused)

    const answer = await start(service, connection, refused, 4)

    await end(service, connection, refused)

    const offered = await streaming(service, connection, from, 2)

    await end(service, connection, offered.sessionIdentifier)
    await settle()
    await until(() => udpSockets() === base)

    expect([
      answer,
      streamsOf(delegate, 4),
      streamsOf(delegate, 2).length,
    ]).toEqual([RTPStreamingStatus.ERROR, [], 1])
  })

  describe('the tier stream', () => {
    it('sends each of two sessions at home on two tiers the sound of its own tier\'s stream under the audio tier\'s payload type, and none of the other\'s',
      async () => {
        vi.useFakeTimers({
          toFake: ['setTimeout', 'clearTimeout', 'performance'],
        })
        fakeTimeoutSignals()
        const { delegate, service } = harness()
        const firstEndpoint = await endpoint()
        const secondEndpoint = await endpoint()
        const first = await streaming(service, buildEmitterConnection(), firstEndpoint, 1)
        const second = await streaming(service, buildEmitterConnection(), secondEndpoint, 2)

        writeTierFrame(streamOf(delegate, 1), 'audio', {
          data: Buffer.alloc(60, 1),
          time: 0,
        })
        writeTierFrame(streamOf(delegate, 2), 'audio', {
          data: Buffer.alloc(60, 2),
          time: 0,
        })
        await vi.advanceTimersByTimeAsync(0)
        await until(() => firstEndpoint.received.audio.length === 1 && secondEndpoint.received.audio.length === 1)
        await settle()

        for (const [answer, from, tag] of [
          [first, firstEndpoint, 1],
          [second, secondEndpoint, 2],
        ] as const) {
          const packets = unprotected(answer, from, 'audio')

          expect(packets.map(packet => packet.subarray(12).toString('hex'))).toEqual([
            Buffer.alloc(60, tag).toString('hex'),
          ])
          expect(packets.map(packet => packet[1] & 0x7F)).toEqual([110])
        }
      })

    it('sends a stream with no Opus track as a tier without sound, its picture sent and nothing failed or warned', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { delegate, service } = harness()
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const answer = await streaming(service, connection, from)
      const stream = streamOf(delegate)

      // A fragment carrying a run of a second track beside the picture, which a stream with no Opus track does not describe.
      stream.write(tierStreamInitialization({ sound: false }))
      stream.write(tierStreamFragment({
        picture: [
          keyframeSample(),
        ],
        sound: [
          soundSample(Buffer.alloc(60, 7)),
        ],
      }))
      await until(() => from.received.video.length === 1)
      await settle()

      expect(from.received.audio).toEqual([])
      expect(warn).not.toHaveBeenCalled()
      expect(stream.statistics()).toEqual({
        packets: 1,
        bytes: 12 + setsAggregated(300),
        drops: 0,
        consumers: 2,
      })
      expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
    })

    it('counts both media in the stream\'s statistics: each packet of picture and of sound sent, their bytes, and each sample of either dropped', async () => {
      const { delegate, service } = harness()
      const from = await endpoint()
      await streaming(service, buildEmitterConnection(), from)
      const stream = streamOf(delegate)

      stream.write(tierStreamInitialization())
      stream.write(tierStreamFragment({
        picture: [
          keyframeSample(),
          pictureSample(Buffer.from('0000000a0201', 'hex')),
        ],
        sound: [
          soundSample(Buffer.alloc(60, 7)),
          soundSample(Buffer.alloc(0)),
        ],
      }))
      await until(() => from.received.video.length === 1 && from.received.audio.length === 1)

      expect(stream.statistics()).toEqual({
        packets: 2,
        bytes: (12 + setsAggregated(300)) + (12 + 60),
        drops: 2,
        consumers: 2,
      })
    })

    it('fails the tier with one warning, each session on it staying open and asking for the tier again, for a stream the library refuses: one with no '
      + 'video track, one whose video track has a timescale of 0, and one holding a malformed box', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      })
      fakeTimeoutSignals()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const opus = {
        handler: 'soun',
        id: 2,
        sampleEntry: opusSampleEntry(),
        timescale: 48000,
      }
      const refusals: [Buffer[], string][] = [
        [
          [
            initializationSegment(opus),
          ],
          'The stream\'s initialization segment holds no video track.',
        ],
        [
          [
            initializationSegment({
              handler: 'vide',
              id: 1,
              sampleEntry: visualSampleEntry('hvc1', 64, 36, hvcC([])),
              timescale: 0,
            }, opus),
          ],
          'The stream\'s initialization segment holds no video track.',
        ],
        [
          [
            tierStreamInitialization(),
            Buffer.from('0000000466726565', 'hex'),
          ],
          'The stream holds a malformed box, whose size is under its header\'s.',
        ],
      ]

      for (const [chunks, reason] of refusals) {
        const { delegate, service } = harness()
        const from = await endpoint()
        const connection = buildEmitterConnection()
        const answer = await streaming(service, connection, from)

        warn.mockClear()

        for (const chunk of chunks) {
          streamOf(delegate).write(chunk)
        }

        await settle()

        expect(warn.mock.calls).toEqual([
          [`HAP-NodeJS refused the stream of the video tier 1 of the video sensor "${SENSOR_UUID.toLowerCase()}" (${reason}), and HAP-NodeJS asks for it `
            + 'again.'],
        ])
        expect(endedCalls(delegate)).toBe(1)

        await vi.advanceTimersByTimeAsync(1000)

        expect(streamsOf(delegate, 1)).toHaveLength(2)
        expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
      }
    })

    it('fails the tier with one warning carrying the reader\'s sentence, each session on it staying open, for a stream whose sound repeats a decode time',
      async () => {
        vi.useFakeTimers({
          toFake: ['setTimeout', 'clearTimeout'],
        })
        fakeTimeoutSignals()
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
        const { delegate, service } = harness()
        const from = await endpoint()
        const connection = buildEmitterConnection()
        const answer = await streaming(service, connection, from)
        const stream = streamOf(delegate)

        // A fragment and one a frame after it, whose sound stands at the decode time of the first one's.
        stream.write(tierStreamInitialization())

        for (const pictureTime of [0n, 3000n]) {
          stream.write(tierStreamFragment({
            picture: [
              pictureSample(sliceFrame(300).data),
            ],
            pictureTime,
            sound: [
              soundSample(Buffer.alloc(60, 7)),
            ],
          }))
        }

        await settle()

        expect(warn.mock.calls).toEqual([
          [`HAP-NodeJS refused the stream of the video tier 1 of the video sensor "${SENSOR_UUID.toLowerCase()}" (The stream's audio track's decode times `
            + 'do not rise: a sample is timed at or before the one before it.), and HAP-NodeJS asks for it again.'],
        ])
        expect(endedCalls(delegate)).toBe(1)
        expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
      })

    it('opens a new run of times for both media at the stream\'s discontinuity, each at its own rate', async () => {
      // The row reads the steady clock through its own spies: the mock clock runs the pacer's timer alone, each turn at the moment the spy holds. The
      // clock's origin is held at a whole millisecond as the table is made, and each moment the row compares stands whole milliseconds after it, which
      // puts no timestamp of the picture or the sound on a half tick, where the timestamps the row compares could round apart and miss their distance by one.
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      })
      fakeTimeoutSignals()
      const origin = Math.ceil(performance.now())
      const made = vi.spyOn(performance, 'now').mockReturnValue(origin)
      const { delegate, service } = harness()
      made.mockRestore()
      const from = await endpoint()
      const answer = await streaming(service, buildEmitterConnection(), from)
      const stream = streamOf(delegate)
      const moment = origin + 1000
      // A fragment of one picture sample and one sound sample at the decode times given, its picture a keyframe where it opens a run.
      const fragment = (pictureTime: bigint, soundTime: bigint, keyframe = false): Buffer => tierStreamFragment({
        picture: [
          keyframe
            ? keyframeSample()
            : pictureSample(sliceFrame(300).data),
        ],
        pictureTime,
        sound: [
          soundSample(Buffer.alloc(60, 7)),
        ],
        soundTime,
      })
      // Each medium's packets' timestamps, less its first.
      const steps = (medium: StreamTierMedium): number[] => {
        const timestamps = unprotected(answer, from, medium).map(packet => packet.readUInt32BE(4))

        return timestamps.slice(1).map(timestamp => (timestamp - timestamps[0]) >>> 0)
      }

      // Five seconds after the first samples, a sample of each medium one step on keeps its run, and after the discontinuity each medium's next sample
      // opens a run of its own at that moment's timestamp at its own rate.
      const now = vi.spyOn(performance, 'now').mockReturnValue(moment)
      stream.write(tierStreamInitialization())
      stream.write(fragment(0n, 0n, true))
      await vi.advanceTimersByTimeAsync(0)
      now.mockReturnValue(moment + 5000)
      stream.write(fragment(3000n, 960n))
      stream.discontinuity()
      stream.write(fragment(0n, 0n, true))
      await vi.advanceTimersByTimeAsync(0)
      now.mockRestore()
      await until(() => from.received.video.length === 3 && from.received.audio.length === 3)

      expect(steps('video')).toEqual([3000, 5000 * 90])
      expect(steps('audio')).toEqual([960, 5000 * 48])
    })

    it('places a picture and a sound written a fragment after it on one run, each at its presentation time\'s distance from the run\'s origin at its own '
      + 'rate, whatever its arrival', async () => {
      // The row reads the steady clock through its own spies: the mock clock runs the pacer's timer alone, each turn at the moment the spy holds.
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      })
      fakeTimeoutSignals()
      const origin = performance.now()
      const made = vi.spyOn(performance, 'now').mockReturnValue(origin)
      const { delegate, service } = harness()
      made.mockRestore()
      const from = await endpoint()
      const answer = await streaming(service, buildEmitterConnection(), from)
      const stream = streamOf(delegate)

      // A fragment of a keyframe alone decoded at 1 s arrives a second after the clock's making, and half a second later a fragment of the next picture and
      // a sound presented at 1.02 s.
      const now = vi.spyOn(performance, 'now').mockReturnValue(origin + 1000)
      stream.write(tierStreamInitialization())
      stream.write(tierStreamFragment({
        picture: [
          keyframeSample(),
        ],
        pictureTime: 90000n,
      }))
      await vi.advanceTimersByTimeAsync(0)
      now.mockReturnValue(origin + 1500)
      stream.write(tierStreamFragment({
        picture: [
          pictureSample(sliceFrame(300).data),
        ],
        pictureTime: 93000n,
        sound: [
          soundSample(Buffer.alloc(60, 7)),
        ],
        soundTime: 48960n,
      }))
      await vi.advanceTimersByTimeAsync(0)
      now.mockRestore()
      await until(() => from.received.video.length === 2 && from.received.audio.length === 1)

      const [picture, next] = unprotected(answer, from, 'video').map(packet => packet.readUInt32BE(4))
      const [sound] = unprotected(answer, from, 'audio').map(packet => packet.readUInt32BE(4))

      // The run opened at the first picture's arrival, a second into the clock: the clock's offset stands 90,000 ticks before that picture, and the
      // sound stands 20 ms of its own ticks after the second the run opened at, not at its own arrival half a second later.
      expect((next - picture) >>> 0).toBe(3000)
      expect((picture - 90000) >>> 0).toBe((sound - 48000 - 960) >>> 0)
    })

    it('sends a view at home no sound while the camera\'s Microphone is muted and its picture all the while, and unmuted the next sound at the timestamp the '
      + 'clock gives it, unmarked, as if none were withheld', async () => {
      // The row reads the steady clock through its own spies: the mock clock runs the pacer's timer alone, each turn at the moment the spy holds.
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      })
      fakeTimeoutSignals()
      const origin = performance.now()
      const made = vi.spyOn(performance, 'now').mockReturnValue(origin)
      const { delegate, service, table } = harness()
      made.mockRestore()
      const from = await endpoint()
      const answer = await streaming(service, buildEmitterConnection(), from)
      const stream = streamOf(delegate)

      table.muteMicrophone(true)

      // A second after the clock's making, a fragment of a keyframe decoded at 1 s with sounds presented with it and 20 ms after it opens the run, the run's
      // first sound among those the mute holds back, and once the mute is off a fragment of the next picture and a sound presented at 1.04 s.
      const now = vi.spyOn(performance, 'now').mockReturnValue(origin + 1000)
      stream.write(tierStreamInitialization())
      stream.write(tierStreamFragment({
        picture: [
          keyframeSample(),
        ],
        pictureTime: 90000n,
        sound: [
          soundSample(Buffer.alloc(60, 1)),
          soundSample(Buffer.alloc(60, 2)),
        ],
        soundTime: 48000n,
      }))
      await vi.advanceTimersByTimeAsync(0)
      now.mockReturnValue(origin + 1500)
      await vi.advanceTimersByTimeAsync(20)
      await until(() => from.received.video.length === 1)
      table.muteMicrophone(false)
      stream.write(tierStreamFragment({
        picture: [
          pictureSample(sliceFrame(300).data),
        ],
        pictureTime: 93000n,
        sound: [
          soundSample(Buffer.alloc(60, 3)),
        ],
        soundTime: 49920n,
      }))
      // The sound falls due by its own decode time, 7 ms after the fragment's picture.
      now.mockReturnValue(origin + 1510)
      await vi.advanceTimersByTimeAsync(10)
      now.mockRestore()
      await until(() => from.received.video.length === 2 && from.received.audio.length === 1)
      await settle()

      const [picture] = unprotected(answer, from, 'video').map(packet => packet.readUInt32BE(4))
      const sounds = unprotected(answer, from, 'audio')

      // The sound sent is the one written once the mute was off, 40 ms of its own ticks after the second the run opened at, and it carries no marker, since
      // the run's first sound was placed as the mute held it back.
      expect(sounds.map(packet => packet.subarray(12))).toEqual([
        Buffer.alloc(60, 3),
      ])
      expect((picture - 90000) >>> 0).toBe((sounds[0].readUInt32BE(4) - 48000 - 1920) >>> 0)
      expect(sounds[0][1] & 0x80).toBe(0)
    })

    it('opens each later run at a mark, an initialization segment and a forward jump past the highest timestamp placed for each medium, at one moment '
      + 'for picture and sound, and marks each run\'s first sound where a picture opened the run', async () => {
      // The row reads the steady clock through its own spies: the mock clock runs the pacer's timer alone, each turn at the moment the spy holds. Its
      // origin is a whole millisecond, which is why the last run's latest samples fall due exactly 60 ms after its first picture: on a fractional origin that sum can
      // round up, which arms the pacer's timer a millisecond past the row's 60 ms step and leaves them unsent.
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      })
      fakeTimeoutSignals()
      const origin = Math.ceil(performance.now())
      const made = vi.spyOn(performance, 'now').mockReturnValue(origin)
      const { delegate, service } = harness()
      made.mockRestore()
      const from = await endpoint()
      const answer = await streaming(service, buildEmitterConnection(), from)
      const stream = streamOf(delegate)
      // A run's fragment: pictures decoded a frame apart from the decode time given, the first a keyframe, each presented two frames after its decode time,
      // and sounds a packet apart from that decode time, each presented before the first picture.
      const run = (decodeTime: bigint): Buffer => tierStreamFragment({
        picture: [0, 1].map(index => ({
          ...(index === 0
            ? keyframeSample()
            : pictureSample(sliceFrame(300).data)),
          compositionOffset: 6000,
        })),
        pictureTime: decodeTime,
        sound: [0, 1, 2, 3].map(index => soundSample(Buffer.alloc(60, index + 1))),
        soundTime: decodeTime * 48000n / 90000n,
      })

      // Every run arrives in one moment, a second into the clock: the first, one after a mark, one after a new initialization segment, and one whose decode
      // times leap ten seconds ahead with no mark.
      const now = vi.spyOn(performance, 'now').mockReturnValue(origin + 1000)
      stream.write(tierStreamInitialization())
      stream.write(run(0n))
      stream.discontinuity()
      stream.write(run(0n))
      stream.write(tierStreamInitialization())
      stream.write(run(0n))
      stream.write(run(900000n))
      await vi.advanceTimersByTimeAsync(0)

      // The ended runs leave at once, and the last run's later samples at their decode times' distance from its first picture, the latest 60 ms on.
      now.mockReturnValue(origin + 1060)
      await vi.advanceTimersByTimeAsync(60)
      now.mockRestore()
      await until(() => from.received.video.length === 8 && from.received.audio.length === 16)

      const sounds = unprotected(answer, from, 'audio')
      // Each timestamp less the clock's offset, which the first run, opened a second into the clock, places its first picture two frames past.
      const offset = (unprotected(answer, from, 'video')[0].readUInt32BE(4) - 90000 - 6000) >>> 0
      const ticks = (packets: Buffer[]): number[] => packets.map(packet => (packet.readUInt32BE(4) - offset) >>> 0)
      const pictureRuns = [0, 2, 4, 6].map(first => ticks(unprotected(answer, from, 'video')).slice(first, first + 2))
      const soundRuns = [0, 4, 8, 12].map(first => ticks(sounds).slice(first, first + 4))

      // Each run's samples stand past every earlier one of their medium, and the moment each run opened at, read from its first picture less its two frames
      // and from its first sound, is one moment for picture and sound to within a tick.
      for (const runs of [pictureRuns, soundRuns]) {
        expect(runs.slice(1).every((samples, index) => Math.min(...samples) > Math.max(...runs.slice(0, index + 1).flat()))).toBe(true)
      }

      expect(pictureRuns.map(([first], index) => Math.abs((first - 6000) / 90 - soundRuns[index][0] / 48) < 1 / 48)).toEqual([true, true, true, true])
      expect(sounds.map(packet => (packet[1] & 0x80) !== 0)).toEqual([0, 1, 2, 3].flatMap(() => [true, false, false, false]))
    })

    it('lets a sound timed before its run\'s origin go and counts it, places a picture timed before the origin of a run a sound opened at that run\'s '
      + 'opening, and sends that run\'s sound with no picture written', async () => {
      // The row reads the steady clock through its own spies: the mock clock runs the pacer's timer alone, each turn at the moment the spy holds.
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      })
      fakeTimeoutSignals()
      const origin = performance.now()
      const made = vi.spyOn(performance, 'now').mockReturnValue(origin)
      const { delegate, service } = harness()
      made.mockRestore()
      const from = await endpoint()
      const answer = await streaming(service, buildEmitterConnection(), from)
      const stream = streamOf(delegate)

      // A second into the clock, a run a keyframe decoded at 1 s opens, whose fragment carries a sound timed 20 ms before that keyframe and one timed with
      // it.
      const now = vi.spyOn(performance, 'now').mockReturnValue(origin + 1000)
      stream.write(tierStreamInitialization())
      stream.write(tierStreamFragment({
        picture: [
          keyframeSample(),
        ],
        pictureTime: 90000n,
        sound: [
          soundSample(Buffer.alloc(60, 1)),
          soundSample(Buffer.alloc(60, 2)),
        ],
        soundTime: 47040n,
      }))
      await vi.advanceTimersByTimeAsync(0)

      // A second later, after a mark, sounds timed from 5 s open a run, and a keyframe decoded at 4.9 s follows them.
      now.mockReturnValue(origin + 2000)
      stream.discontinuity()
      stream.write(tierStreamFragment({
        sound: [
          soundSample(Buffer.alloc(60, 3)),
          soundSample(Buffer.alloc(60, 4)),
        ],
        soundTime: 240000n,
      }))
      await vi.advanceTimersByTimeAsync(0)
      await until(() => from.received.audio.length === 3)

      const sentAlone = from.received.video.length

      stream.write(tierStreamFragment({
        picture: [
          keyframeSample(),
        ],
        pictureTime: 441000n,
      }))
      await vi.advanceTimersByTimeAsync(0)
      now.mockRestore()
      await until(() => from.received.video.length === 2)

      const offset = (unprotected(answer, from, 'video')[0].readUInt32BE(4) - 90000) >>> 0
      const ticks = (medium: StreamTierMedium): number[] => unprotected(answer, from, medium).map(packet => (packet.readUInt32BE(4) - offset) >>> 0)

      expect([sentAlone, stream.statistics().drops]).toEqual([1, 1])
      expect([
        ticks('video'),
        ticks('audio'),
      ]).toEqual([
        [90000, 180000],
        [48000, 96000, 96960],
      ])
    })

    it('sends a picture sample with a composition offset, written through the TierStream, at its decode time plus that offset, read from its packets\' RTP '
      + 'timestamp beside samples with none', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const { delegate, service } = harness()
      const from = await endpoint()
      const answer = await streaming(service, buildEmitterConnection(), from)
      const stream = streamOf(delegate)

      // Pictures decoded 3000 ticks apart from zero from a keyframe, the second presented 6000 ticks after its decode time, each one packet.
      stream.write(tierStreamInitialization())
      stream.write(tierStreamFragment({
        picture: [
          keyframeSample(),
          {
            ...pictureSample(sliceFrame(300).data),
            compositionOffset: 6000,
          },
          pictureSample(sliceFrame(300).data),
        ],
      }))
      // The fragment's later pictures leave at their decode times' distance from its first, the last two frames on.
      await vi.advanceTimersByTimeAsync(67)
      await until(() => from.received.video.length === 3)

      const timestamps = unprotected(answer, from, 'video').map(packet => packet.readUInt32BE(4))

      expect(timestamps.slice(1).map(timestamp => (timestamp - timestamps[0]) >>> 0)).toEqual([9000, 6000])
    })

    it('makes no frame form for a half no consumer is joined to, a keyframe copied for none, and places its run all the same', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const { delegate, table } = harness()
      const tier = table.videoTiers.get(1)!
      const sound = scriptedFrameConsumer()
      const picture = scriptedFrameConsumer()

      expect(await table.joinFrames(tier, 'audio', scriptedHolder(), sound).answer()).toBe('started')

      const stream = streamOf(delegate)

      stream.write(tierStreamInitialization({
        parameterSets: [32, 33, 34].map(type => nalUnit(Buffer.from([type << 1, 0x01]), 12)),
      }))

      // A keyframe of the picture, which no consumer takes, beside a sound sample, which one does: the frame form of the keyframe is the one copy a whole
      // fragment's reading would make.
      const fragment = tierStreamFragment({
        picture: [
          pictureSample(sliceFrame(300).data, true),
        ],
        sound: [
          soundSample(Buffer.alloc(60, 7)),
        ],
      })
      const concat = vi.spyOn(Buffer, 'concat')
      stream.write(fragment)
      await vi.advanceTimersByTimeAsync(0)

      expect(concat).not.toHaveBeenCalled()
      expect(sound.taken).toHaveLength(1)

      concat.mockRestore()
      table.joinFrames(tier, 'video', scriptedHolder(), picture)
      stream.write(tierStreamFragment({
        picture: [
          pictureSample(sliceFrame(300).data),
        ],
        pictureTime: 3000n,
      }))
      await vi.advanceTimersByTimeAsync(34)

      // The picture's consumer joins behind the keyframe the pacer released to no one: its opening hands it that keyframe first, at the next picture's
      // release, with the run-opening flag unset, which a live release alone carries.
      expect(picture.taken.map(({ frame, opensRun }) => [frame.time, opensRun])).toEqual([
        [0, false],
        [33333, false],
      ])
    })

    it('writes the debug event of a withdrawn demand naming its video tier, and no warning', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { delegate, management, service } = harness()
      const from = await endpoint()
      const connection = buildEmitterConnection()
      await streaming(service, connection, from)

      // A second Start is answered at once on video tier 2, whose start never settles until a reset withdraws its demand.
      const waiting = crypto.randomUUID()
      await prepare(service, connection, from, waiting)
      delegate.tierDemandStarted.mockImplementationOnce(async () => new Promise<void>(() => undefined))
      const lines = captureDebug('HAP-NodeJS:Camera:Tier')

      expect(await start(service, connection, waiting, 2)).toBe(RTPStreamingStatus.SUCCESS)
      await settle()
      management.handleFactoryReset()

      expect(lines.filter(line => line.startsWith('HAP-NodeJS withdrew'))).toEqual([
        `HAP-NodeJS withdrew the pending start of the video tier 2 of the video sensor "${SENSOR_UUID.toLowerCase()}" when its service ended every `
        + 'session: the demand is withdrawn and every join waiting on it is refused.',
      ])
      expect(warn).not.toHaveBeenCalled()
    })
  })

  describe('a view at home that loses its tier', () => {
    it('resumes a stream failed mid-view a second later in the same session, on its SSRC with its sequence numbers unbroken, unprotected in one pass',
      async () => {
        vi.useFakeTimers({
          toFake: ['setTimeout', 'clearTimeout', 'performance'],
        })
        fakeTimeoutSignals()
        vi.spyOn(console, 'warn').mockImplementation(() => undefined)
        const { delegate, service } = harness()
        const from = await endpoint()
        const connection = buildEmitterConnection()
        const answer = await streaming(service, connection, from)

        writeTierFrame(streamOf(delegate), 'video', keyframeWithSets(sliceFrame(300)))
        await vi.advanceTimersByTimeAsync(0)
        await until(() => from.received.video.length === 1)
        streamOf(delegate).fail('The encoder crashed.')
        await vi.advanceTimersByTimeAsync(1000)
        writeTierFrame(streamOf(delegate), 'video', keyframeWithSets(sliceFrame(300)))
        await vi.advanceTimersByTimeAsync(0)
        await until(() => from.received.video.length === 2)

        const packets = unprotected(answer, from, 'video')

        expect([
          streamsOf(delegate, 1).length,
          packets.map(packet => [
            packet.readUInt32BE(8),
            packet.subarray(12).length,
          ]),
          unbroken(packets),
        ]).toEqual([
          2,
          [
            [
              answer.videoSSRC,
              setsAggregated(300),
            ],
            [
              answer.videoSSRC,
              setsAggregated(300),
            ],
          ],
          true,
        ])
        expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
      })

    it.each([
      {
        cause: 'a refused start',
        script: (delegate: ScriptedTierDelegate): void => {
          delegate.tierDemandStarted.mockImplementationOnce(async () => {
            throw new Error('The encoder is busy.')
          })
        },
      },
      {
        cause: 'a start its bound cuts',
        script: (delegate: ScriptedTierDelegate): void => {
          delegate.tierDemandStarted.mockImplementationOnce(async () => new Promise<void>(() => undefined))
        },
      },
      {
        cause: 'a stream failed inside its start',
        script: (delegate: ScriptedTierDelegate): void => {
          delegate.tierDemandStarted.mockImplementationOnce((stream) => {
            stream.fail('The encoder failed to open.')
          })
        },
      },
    ])('answers a Start Success at once for $cause, telling of the view in the turn of its answer, and keeps the view through the start\'s bound',
      async ({ script }) => {
        vi.useFakeTimers({
          toFake: ['setTimeout', 'clearTimeout'],
        })
        fakeTimeoutSignals()
        vi.spyOn(console, 'warn').mockImplementation(() => undefined)
        vi.spyOn(console, 'error').mockImplementation(() => undefined)
        const views: string[] = []
        const { delegate, service } = harness({
          onLiveViewEnded: () => views.push('ended'),
          onLiveViewStarted: () => views.push('started'),
        })
        const from = await endpoint()
        const connection = buildEmitterConnection()
        const identifier = crypto.randomUUID()
        const answer = await prepare(service, connection, from, identifier) as Prepared
        script(delegate)

        // The answer is read in the turn the control point's write settles, with no timer moved.
        let told: string[] = []
        const status = await control(service, connection, {
          sessionIdentifier: identifier,
          command: RTPStreamingCommand.START,
          videoTier: 1,
          videoSSRC: CONTROLLER_SSRCS.video,
          audioTier: 1,
          audioSSRC: CONTROLLER_SSRCS.audio,
        }).then((response) => {
          told = [...views]

          return response.status
        })

        // The view stands through the start's bound, its controller reporting inside its liveness window.
        await vi.advanceTimersByTimeAsync(20000)
        await reports(from, answer)()
        await vi.advanceTimersByTimeAsync(DELEGATE_CALL_TIMEOUT - 20000)

        expect([status, told, views]).toEqual([
          RTPStreamingStatus.SUCCESS,
          ['started'],
          ['started'],
        ])
        expect(await end(service, connection, identifier)).toBe(RTPStreamingStatus.SUCCESS)
        expect(views).toEqual(['started', 'ended'])
      })

    it('registers nothing more on its session\'s stack across a hundred losses and returns of its tier after the Start', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { delegate, management, service } = harness()
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const answer = await streaming(service, connection, from)
      // @ts-expect-error: private access
      const { stack } = management.sessions.get(answer.sessionIdentifier) as { stack: AsyncDisposableStack }
      const registrations = [
        vi.spyOn(stack, 'adopt'),
        vi.spyOn(stack, 'defer'),
        vi.spyOn(stack, 'use'),
      ]
      const report = reports(from, answer)

      // Each loss follows a keyframe the tier's stream hands over, which starts the tier's wait over: the tier is asked for a second after each loss, and
      // the controller reports inside each liveness window.
      for (let loss = 1; loss <= 100; loss++) {
        const stream = streamOf(delegate)

        writeTierFrame(stream, 'video', keyframeWithSets(sliceFrame(300, 0)))
        stream.fail('The encoder crashed.')
        await vi.advanceTimersByTimeAsync(1000)

        if (loss % 20 === 0) {
          await report()
        }
      }

      expect([
        streamsOf(delegate, 1).length,
        registrations.map(({ mock }) => mock.calls.length),
      ]).toEqual([
        101,
        [0, 0, 0],
      ])
      expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
    })

    it('reports once, as HAP-NodeJS\'s own failure on the session, a wait on its tier\'s pending start that throws, its sentence naming the wait, the tier '
      + 'and the session', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      vi.spyOn(TierHold.prototype, 'answer').mockImplementationOnce(() => {
        throw new Error('The answer cannot be read.')
      })
      const { problems, reporter } = problemsOf()
      const { delegate, service } = harness({ reporter })
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const identifier = crypto.randomUUID()
      await prepare(service, connection, from, identifier)
      const pending = pendingStart(delegate)

      expect(await start(service, connection, identifier)).toBe(RTPStreamingStatus.SUCCESS)
      await settle()

      // The sentence ends in the thrown value as rendered, its stack among it, which is why its opening alone is read.
      expect(problems.filter((problem): problem is Extract<CameraProblem, { kind: 'library-failure' }> => problem.kind === 'library-failure')
        .map(({ sensorUUID, sentence, sessionIdentifier }) => ({
          sensorUUID,
          sentence,
          sessionIdentifier,
        }))).toEqual([
        {
          sensorUUID: SENSOR_UUID.toLowerCase(),
          sentence: expect.stringMatching(new RegExp('^HAP-NodeJS failed to wait on the start of video tier 1 for the video and audio streams of multi-tier '
            + `session ${identifier}: Error: The answer cannot be read\\.`)),
          sessionIdentifier: identifier,
        },
      ])

      pending.resolve()

      expect(await end(service, connection, identifier)).toBe(RTPStreamingStatus.SUCCESS)
    })

    it('writes the debug events of a loss and a return of its picture and its sound on the view at home\'s debug name, each naming the session, its tier, '
      + 'its medium and the loss', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      })
      fakeTimeoutSignals()
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const events = captureDebugEvents('HAP-NodeJS:Camera:MultiTier')
      const { delegate, service } = harness()
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const { sessionIdentifier } = await streaming(service, connection, from)

      streamOf(delegate).fail('The encoder crashed.')
      await vi.advanceTimersByTimeAsync(1000)

      expect(events.filter(({ kind }) => ['stream-lost', 'stream-returned'].includes(kind)).map(event => ({
        kind: event.kind,
        loss: event.loss,
        medium: event.medium,
        sentence: event.sentence,
        sessionIdentifier: event.sessionIdentifier,
        tierId: event.tierId,
      }))).toEqual([
        ...['video', 'audio'].map(medium => ({
          kind: 'stream-lost',
          loss: 'failed',
          medium,
          sentence: `Multi-tier session ${sessionIdentifier} lost its ${medium} stream from video tier 1 (failed), and HAP-NodeJS asks for the tier again.`,
          sessionIdentifier,
          tierId: 1,
        })),
        ...['video', 'audio'].map(medium => ({
          kind: 'stream-returned',
          loss: undefined,
          medium,
          sentence: `Multi-tier session ${sessionIdentifier} takes its ${medium} stream from video tier 1 again.`,
          sessionIdentifier,
          tierId: 1,
        })),
      ])
      expect(await end(service, connection, sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
    })
  })

  describe('a view at home of a shared sensor', () => {
    // The fixture's sensor with its audio shared: its sound tier is the tier the camera records, its best, tier 1, and every other tier's Opus is ignored.
    const SHARED_TIERS = tierSetOf(videoSensor(SENSOR_UUID, {
      audio: {
        bitrate: 24,
        source: 'shared',
      },
    }))

    // Scripts the first start of the video tier given to wait on the deferred it answers, every other start starting at once as the scripted delegate's does.
    function pendingFirstStart(delegate: ScriptedTierDelegate, tierId: number, pending: Deferred = deferred()): Deferred {
      const started = delegate.tierDemandStarted.getMockImplementation()!
      let pended = false

      delegate.tierDemandStarted.mockImplementation(async (stream, signal) => {
        await started(stream, signal)

        if ((stream.tier.id === tierId) && !pended) {
          pended = true
          await pending.promise
        }
      })

      return pending
    }

    it('starts both tiers\' demands for a Start of a tier other than the sound tier, answers it once its own tier has started while the sound tier\'s '
      + 'start is pending, and sends its session the sound tier\'s sound and none of its own tier\'s', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const { delegate, service, table } = harness({ tiers: SHARED_TIERS })
      const pending = pendingFirstStart(delegate, 1)
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const sessionIdentifier = crypto.randomUUID()
      const answer = await prepare(service, connection, from, sessionIdentifier) as Prepared
      let status: RTPStreamingStatus | undefined

      void start(service, connection, sessionIdentifier, 2).then((answered) => {
        status = answered
      })
      await until(() => status !== undefined)

      expect(status).toBe(RTPStreamingStatus.SUCCESS)
      expect(streamsOf(delegate).map(stream => stream.tier.id)).toEqual([2, 1])
      expect(table.videoTiers.get(1)!.demand!.waiting).toBe(true)

      // Each tier's stream carries a sound of its own, which only the sound tier's reaches the session.
      for (const tierId of [1, 2]) {
        writeTierFrame(streamOf(delegate, tierId), 'audio', {
          data: Buffer.alloc(60, tierId),
          time: 0,
        })
      }

      await vi.advanceTimersByTimeAsync(0)
      await until(() => from.received.audio.length === 1)
      await settle()

      expect(unprotected(answer, from, 'audio').map(packet => packet.subarray(12))).toEqual([
        Buffer.alloc(60, 1),
      ])

      pending.resolve()

      expect(await end(service, connection, sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
    })

    it('takes a Start\'s sound from a tier no viewer is offered where it is the sound tier, raising that tier\'s demand for the view', async () => {
      const { delegate, service } = harness({
        tiers: tierSetOf({
          ...RECORDED_ALONE_SENSOR,
          audio: {
            bitrate: 24,
            source: 'shared',
          },
        }),
      })
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const answer = await streaming(service, connection, from, 2)

      for (const tierId of [2, 4]) {
        writeTierFrame(streamOf(delegate, tierId), 'audio', {
          data: Buffer.alloc(60, tierId),
          time: 0,
        })
      }

      await until(() => from.received.audio.length === 1)
      await settle()

      expect([
        streamsOf(delegate).map(({ reason, tier }) => [tier.id, reason]),
        unprotected(answer, from, 'audio').map(packet => packet.subarray(12)),
      ]).toEqual([
        [
          [2, 'view'],
          [4, 'view'],
        ],
        [
          Buffer.alloc(60, 4),
        ],
      ])
      expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
    })

    it('joins a Start of the sound tier once for both media, as a Start of a tier joins it on a sensor whose tiers each carry their own sound', async () => {
      const joins = vi.spyOn(TierTable.prototype, 'join')
      const { service } = harness({ tiers: SHARED_TIERS })
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const answer = await streaming(service, connection, from, 1)

      expect(joins.mock.calls.map(call => ({
        media: call[3],
        tierId: call[0].tierId,
      }))).toEqual([
        {
          media: ['video', 'audio'],
          tierId: 1,
        },
      ])
      expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
    })

    it.each([
      { cause: 'a refusal' },
      { cause: 'a cut at its bound' },
    ])('streams a view of another tier on with its own pictures and no sound after $cause of the sound tier\'s start, and takes its sound back once it '
      + 'asks for the sound tier again a second later', async ({ cause }) => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { delegate, service, table } = harness({ tiers: SHARED_TIERS })
      const pending = pendingFirstStart(delegate, 1)
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const answer = await streaming(service, connection, from, 2)
      const soundTier = table.videoTiers.get(1)!

      expect(streamsOf(delegate).map(stream => stream.tier.id)).toEqual([2, 1])

      // The view's own tier hands over pictures that are no keyframe through the sound tier's bound, which keeps its demand inside its silence bounds and
      // sends the view nothing before its keyframe below, and the view's controller reports inside its liveness window.
      if (cause === 'a refusal') {
        pending.reject(new Error('The sound encoder is busy.'))
        await settle()
      } else {
        await keepStreaming([
          streamOf(delegate, 2),
        ], 20000, { advance: advanceAsync })
        await reports(from, answer)()
        await keepStreaming([
          streamOf(delegate, 2),
        ], DELEGATE_CALL_TIMEOUT - 20000, { advance: advanceAsync, from: 20000000 })
      }

      // The sound tier's start is told of as that tier's own problem, a rejection's or the bound's, and its demand has ended.
      const reported = [
        ...error.mock.calls,
        ...warn.mock.calls,
      ].map(([line]) => String(line))

      expect(reported).toEqual([
        expect.stringMatching((cause === 'a refusal')
          ? /^MultiTierStreamingDelegate failed to start a tier demand: /
          : /did not settle tierDemandStarted for the video tier 1 /),
      ])
      expect(soundTier.demand).toBeUndefined()

      // The view's own tier writes a keyframe, timed past every picture it handed over through the bound, which the view is sent with no sound.
      writeTierFrame(streamOf(delegate, 2), 'video', keyframeWithSets(sliceFrame(300, DELEGATE_CALL_TIMEOUT * 1000)))
      await vi.advanceTimersByTimeAsync(0)
      await until(() => unprotected(answer, from, 'video').length === 1)
      await settle()

      expect(unprotected(answer, from, 'audio')).toEqual([])

      // A second after the loss the view's sound asks for the sound tier again, whose new stream writes a sound the view is sent.
      await vi.advanceTimersByTimeAsync(1000)
      writeTierFrame(streamOf(delegate, 1), 'audio', {
        data: Buffer.alloc(60, 1),
        time: 0,
      })
      await vi.advanceTimersByTimeAsync(0)
      await until(() => unprotected(answer, from, 'audio').length === 1)

      expect([
        streamsOf(delegate, 1).map(({ reason }) => reason),
        unprotected(answer, from, 'audio').map(packet => packet.subarray(12)),
        endsOf(delegate, 2),
      ]).toEqual([
        ['view', 'view'],
        [
          Buffer.alloc(60, 1),
        ],
        0,
      ])
      expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
    })

    it('streams a view of another tier on silent once the sound tier\'s stream fails mid-view, ends the sound tier\'s demand once, at the release its '
      + 'other holder makes, and takes the sound back a second after the failure', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { delegate, service, table } = harness({ tiers: SHARED_TIERS })
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const answer = await streaming(service, connection, from, 2)
      const other = table.hold(table.videoTiers.get(1)!, scriptedHolder(), 'recording')

      writeTierFrame(streamOf(delegate, 1), 'audio', {
        data: Buffer.alloc(60, 1),
        time: 0,
      })
      await vi.advanceTimersByTimeAsync(0)
      await until(() => from.received.audio.length === 1)

      streamOf(delegate, 1).fail('The sound encoder crashed.')
      await settle()

      expect(endsOf(delegate, 1)).toBe(0)

      // The view's own tier streams on, its keyframe sent.
      writeTierFrame(streamOf(delegate, 2), 'video', keyframeWithSets(sliceFrame(300)))
      await vi.advanceTimersByTimeAsync(0)
      await until(() => unprotected(answer, from, 'video').length === 1)

      other.release()
      await settle()

      expect(endsOf(delegate, 1)).toBe(1)
      expect(unprotected(answer, from, 'audio')).toHaveLength(1)
      expect(warn).toHaveBeenCalledOnce()

      // A second after the failure the view's sound asks for the sound tier again, whose new stream's sound the view is sent.
      await vi.advanceTimersByTimeAsync(1000)
      writeTierFrame(streamOf(delegate, 1), 'audio', {
        data: Buffer.alloc(60, 3),
        time: 0,
      })
      await vi.advanceTimersByTimeAsync(0)
      await until(() => from.received.audio.length === 2)

      expect([
        streamsOf(delegate, 1).length,
        unprotected(answer, from, 'audio').map(packet => packet.subarray(12)),
      ]).toEqual([
        2,
        [
          Buffer.alloc(60, 1),
          Buffer.alloc(60, 3),
        ],
      ])
      expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
      await settle()
      expect([1, 2].map(tierId => endsOf(delegate, tierId))).toEqual([2, 1])
    })

    it('waits out at a view\'s Start a demand of the sound\'s tier that failed already while another holder keeps it, the tier ending as that holder '
      + 'releases and the view\'s sound raising the tier\'s next demand at once', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { delegate, service, table } = harness({ tiers: SHARED_TIERS })
      const soundTier = table.videoTiers.get(1)!
      // Another holder keeps the sound's tier past its failure, and the failed demand stands until that holder releases.
      const other = table.hold(soundTier, scriptedHolder(), 'recording')

      await settle()
      streamOf(delegate, 1).fail('The sound encoder crashed.')
      await settle()

      const from = await endpoint()
      const connection = buildEmitterConnection()
      const answer = await streaming(service, connection, from, 2)

      const waited = [streamsOf(delegate, 1).length, soundTier.demand?.statistics().consumers]

      other.release()
      await settle()

      expect([
        waited,
        endsOf(delegate, 1),
        streamsOf(delegate, 1).map(({ reason }) => reason),
        soundTier.asks.armed,
      ]).toEqual([
        [1, 1],
        1,
        ['recording', 'view'],
        false,
      ])
      expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
    })

    it('releases both holds of a view of another tier at its End, each tier\'s demand ending once', async () => {
      const { delegate, service } = harness({ tiers: SHARED_TIERS })
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const answer = await streaming(service, connection, from, 2)

      expect([1, 2].map(tierId => endsOf(delegate, tierId))).toEqual([0, 0])
      expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
      await settle()

      expect([1, 2].map(tierId => endsOf(delegate, tierId))).toEqual([1, 1])
    })

    it('releases both standing joins of a session answered at once that ends while its own tier\'s start of another tier than the sound tier pends',
      async () => {
        const { delegate, service } = harness({ tiers: SHARED_TIERS })
        const pending = pendingFirstStart(delegate, 2)
        const from = await endpoint()
        const closing = buildEmitterConnection()
        const sessionIdentifier = crypto.randomUUID()
        await prepare(service, closing, from, sessionIdentifier)

        expect(await start(service, closing, sessionIdentifier, 2)).toBe(RTPStreamingStatus.SUCCESS)
        await settle()

        expect(streamsOf(delegate).map(stream => stream.tier.id)).toEqual([2, 1])

        closing.emit('closed')
        await settle()

        // The sound tier, started at once, ends with its one join released, and the view's own tier ends as its pending start settles.
        expect([1, 2].map(tierId => endsOf(delegate, tierId))).toEqual([1, 0])

        pending.resolve()
        await settle()

        expect([1, 2].map(tierId => endsOf(delegate, tierId))).toEqual([1, 1])
      })

    it('answers a keyframe request of a view of another tier from that tier\'s buffer, writing one keyframe-request debug event of outcome answered for '
      + 'that tier', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const unprotect = vi.spyOn(SRTPContext.prototype, 'unprotectRTCP')
      const { delegate, service } = harness({ tiers: SHARED_TIERS })
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const answer = await streaming(service, connection, from, 2)
      const events = captureDebugEvents('HAP-NodeJS:Camera:MultiTier')

      // The view holds its own tier for its picture and the sound tier for its sound.
      expect(streamsOf(delegate).map(stream => stream.tier.id)).toEqual([2, 1])

      writeTierFrame(streamOf(delegate, 2), 'video', keyframeWithSets(sliceFrame(300)))
      await vi.advanceTimersByTimeAsync(0)
      await until(() => unprotected(answer, from, 'video').length === 1)

      // The request opens the view again from the keyframe, which a live picture written after the turn a millisecond on hands it.
      sendDatagram(from, answer, 'video', new ReferenceSRTP(CONTROLLER_KEYS.video).protectRTCP(Buffer.from(PICTURE_LOSS, 'hex')))
      await until(() => unprotect.mock.calls.length === 1)
      await vi.advanceTimersByTimeAsync(1)
      writeTierFrame(streamOf(delegate, 2), 'video', sliceFrame(300, 33333))
      await vi.advanceTimersByTimeAsync(200)
      await until(() => unprotected(answer, from, 'video').length >= 2)

      const [live, opened] = unprotected(answer, from, 'video')

      expect(events.filter(({ kind }) => kind === 'keyframe-request').map(({ outcome, tierId }) => ({ outcome, tierId }))).toEqual([
        { outcome: 'answered', tierId: 2 },
      ])
      expect(opened.subarray(12)).toEqual(live.subarray(12))
      expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
    })

    it('tells of each receiver report that raises the video packets lost on the session\'s own SSRC, and ends the view with its statistics', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const unprotect = vi.spyOn(SRTPContext.prototype, 'unprotectRTCP')
      const losses = vi.fn<(loss: CameraLiveViewLoss) => void>()
      const ends = vi.fn<(view: CameraLiveViewEnd) => void>()
      const bitrates = vi.fn<(request: CameraLiveViewBitrateRequest) => void>()
      const { delegate, service } = harness({ onLiveViewBitrateRequest: bitrates, onLiveViewEnded: ends, onLiveViewLoss: losses })
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const answer = await streaming(service, connection, from)
      const reference = new ReferenceSRTP(CONTROLLER_KEYS.video)
      const view = {
        sensorUUID: SENSOR_UUID.toLowerCase(),
        sessionIdentifier: answer.sessionIdentifier,
        tierId: 1,
        where: 'home',
      }

      writeTierFrame(streamOf(delegate), 'video', keyframeWithSets(sliceFrame(300)))
      await vi.advanceTimersByTimeAsync(0)
      await until(() => unprotected(answer, from, 'video').length === 1)

      // A block before the first packet arrives reads no sequence and one names another SSRC: neither counts. A report that loses nothing more tells
      // of nothing. The last report echoes a sender report written 50 ms before it, held 20 ms by the viewer: a round trip of at least 30 ms.
      const now = Number((ntpTime(Date.now()) >> 16n) & 0xFFFFFFFFn)
      const reports = [
        receiverReport(answer.videoSSRC, 0, 1, 0, 0),
        receiverReport(0x11223344, 255, 50, 1000, 0),
        receiverReport(answer.videoSSRC, 64, 5, 1000, 900),
        receiverReport(answer.videoSSRC, 0, 5, 1100, 450),
        receiverReport(answer.videoSSRC, 32, 8, 1200, 1800, (now - 3277) >>> 0, 1311),
        Buffer.from(PICTURE_LOSS, 'hex'),
        bitrateRequest(answer.videoSSRC, 4, 75000),
      ]

      for (const [index, report] of reports.entries()) {
        sendDatagram(from, answer, 'video', reference.protectRTCP(report))
        await until(() => unprotect.mock.calls.length === index + 1)
      }

      // Half a second on, a request for the same bitrate tells of nothing, and one for less tells of the video sent since the last: none.
      await vi.advanceTimersByTimeAsync(500)

      for (const [index, request] of [
        bitrateRequest(answer.videoSSRC, 4, 75000),
        bitrateRequest(answer.videoSSRC, 3, 75000),
      ].entries()) {
        sendDatagram(from, answer, 'video', reference.protectRTCP(request))
        await until(() => unprotect.mock.calls.length === reports.length + index + 1)
      }

      // The sound's reports come on its own socket and are kept apart from the video's.
      sendDatagram(from, answer, 'audio', new ReferenceSRTP(CONTROLLER_KEYS.audio).protectRTCP(receiverReport(answer.audioSSRC, 0, 3, 500, 0)))
      await until(() => unprotect.mock.calls.length === reports.length + 3)

      expect(bitrates.mock.calls).toStrictEqual([
        [
          { ...view, bitrate: 1200 },
        ],
        [
          { ...view, bitrate: 600, sentBitrate: 0 },
        ],
      ])
      expect(losses.mock.calls).toStrictEqual([
        [
          {
            ...view,
            fractionLost: 0.25,
            jitter: 10,
            lost: 5,
            packetsLost: 5,
          },
        ],
        [
          {
            ...view,
            fractionLost: 0.125,
            jitter: 20,
            lost: 3,
            packetsLost: 8,
          },
        ],
      ])
      expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
      expect(ends.mock.calls).toStrictEqual([
        [
          {
            ...view,
            statistics: {
              seconds: expect.any(Number),
              firstPicture: expect.any(Number),
              packetsSent: expect.any(Number),
              octetsSent: expect.any(Number),
              framesSent: 1,
              keyframeRequests: 1,
              reception: {
                packetsLost: 8,
                reports: 3,
                jitter: 20,
                roundTrip: expect.any(Number),
                requestedBitrate: 1200,
                rtcp: { pli: 1, rr: 5, tmmbr: 3 },
                sound: {
                  packetsSent: expect.any(Number),
                  packetsLost: 3,
                  reports: 1,
                },
              },
            },
          },
        ],
      ])
      expect(ends.mock.calls[0][0].statistics?.reception?.roundTrip).toBeGreaterThanOrEqual(30)
      expect(ends.mock.calls[0][0].statistics?.reception?.roundTrip).toBeLessThan(1000)
      expect(ends.mock.calls[0][0].statistics?.packetsSent).toBeGreaterThanOrEqual(1)
    })

    it('sends a view of another tier no sound of the sound tier while the camera\'s Microphone is muted, no consumer taking that tier\'s picture, and its '
      + 'sound again once unmuted', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const { delegate, service, table } = harness({ tiers: SHARED_TIERS })
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const answer = await streaming(service, connection, from, 2)

      expect(table.videoTiers.get(1)!.demand!.halves.video.joined).toBe(0)

      table.muteMicrophone(true)
      writeTierFrame(streamOf(delegate, 1), 'audio', {
        data: Buffer.alloc(60, 1),
        time: 0,
      })
      await vi.advanceTimersByTimeAsync(500)
      await settle()

      expect(from.received.audio).toEqual([])

      table.muteMicrophone(false)
      writeTierFrame(streamOf(delegate, 1), 'audio', {
        data: Buffer.alloc(60, 2),
        time: 20000,
      })
      await vi.advanceTimersByTimeAsync(500)
      await until(() => from.received.audio.length === 1)

      expect(unprotected(answer, from, 'audio').map(packet => packet.subarray(12))).toEqual([
        Buffer.alloc(60, 2),
      ])
      expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
    })

    // Scripts every start of the sound tier to reject, each other start running as the scripted delegate's does.
    function refusingSound(delegate: ScriptedTierDelegate): void {
      const started = delegate.tierDemandStarted.getMockImplementation()!

      delegate.tierDemandStarted.mockImplementation(async (stream, signal) => {
        if (stream.tier.id === 1) {
          throw new Error('The sound encoder is busy.')
        }

        await started(stream, signal)
      })
    }

    it.each([
      {
        ending: async ({ answer, connection, service }: EndingView): Promise<void> => {
          await end(service, connection, answer.sessionIdentifier)
        },
        path: 'its End',
      },
      {
        ending: async ({ connection }: EndingView): Promise<void> => {
          connection.emit('closed')
        },
        path: 'its connection\'s close',
      },
      {
        ending: async ({ delegate }: EndingView): Promise<void> => {
          await keepStreaming([
            streamOf(delegate, 2),
          ], 25000, { advance: advanceAsync })
        },
        path: 'the liveness window',
      },
      {
        ending: async ({ management }: EndingView): Promise<void> => {
          management.handleFactoryReset()
        },
        path: 'a reset',
      },
      {
        ending: async ({ management }: EndingView): Promise<void> => {
          await management.destroy()
        },
        path: 'a destroy',
      },
      {
        ending: async ({ global }: EndingView): Promise<void> => {
          global.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)
        },
        path: 'the camera switched off',
      },
    ])('releases both standing joins of a view of another tier that ends at $path with its sound tier\'s ask armed, and asks for no tier in the minute '
      + 'after', async ({ ending }) => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const view = harness({ tiers: SHARED_TIERS })
      const { delegate, table } = view

      refusingSound(delegate)

      const from = await endpoint()
      const connection = buildEmitterConnection()
      const answer = await streaming(view.service, connection, from, 2)

      await settle()

      const armed = table.videoTiers.get(1)!.asks.armed

      await ending({ ...view, answer, connection })
      await settle()

      const starts = delegate.tierDemandStarted.mock.calls.length

      await vi.advanceTimersByTimeAsync(60000)

      expect([
        armed,
        delegate.tierDemandStarted.mock.calls.length - starts,
        endsOf(delegate, 2),
        [
          ...table.videoTiers.values(),
        ].map(({ asks, demand }) => [asks.armed, demand?.statistics().consumers ?? 0]),
      ]).toEqual([
        true,
        0,
        1,
        [
          [false, 0],
          [false, 0],
          [false, 0],
        ],
      ])
    })

    it('joins no sound tier, tells of no view and asks for nothing in the minute after, for a session plugin code ends inside the start of its picture\'s '
      + 'tier, its Start answered Unknown Session Identifier', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const onLiveViewStarted = vi.fn()
      const { delegate, global, service, table } = harness({ onLiveViewStarted, tiers: SHARED_TIERS })
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const sessionIdentifier = crypto.randomUUID()

      delegate.tierDemandStarted.mockImplementation(() => {
        global.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)
      })
      await prepare(service, connection, from, sessionIdentifier)

      const status = await start(service, connection, sessionIdentifier, 2)

      await vi.advanceTimersByTimeAsync(60000)

      expect([
        status,
        streamsOf(delegate).map(({ tier }) => tier.id),
        onLiveViewStarted.mock.calls.length,
        [
          ...table.videoTiers.values(),
        ].map(({ asks, demand }) => [asks.armed, demand?.statistics().consumers ?? 0]),
      ]).toEqual([
        RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER,
        [2],
        0,
        [
          [false, 0],
          [false, 0],
          [false, 0],
        ],
      ])
    })

    it('tells no loss and asks for no tier in the minute after a view of another tier ends as the camera goes out of service, both of its tiers\' starts '
      + 'pending and withdrawn in the turn its end begins', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const events = captureDebugEvents('HAP-NodeJS:Camera:MultiTier')
      const { delegate, global, service, table } = harness({ tiers: SHARED_TIERS })
      const from = await endpoint()
      const connection = buildEmitterConnection()

      delegate.tierDemandStarted.mockImplementation(async () => new Promise<void>(() => undefined))
      await streaming(service, connection, from, 2)
      await settle()

      // A camera going out of service ends each of its sessions through the policy and then withdraws every start still pending on its tables, all in
      // one turn.
      global.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)
      table.withdraw('as the camera went out of service: every join waiting on it is refused')
      await vi.advanceTimersByTimeAsync(60000)

      expect([
        events.filter(({ kind }) => kind === 'stream-lost'),
        streamsOf(delegate).map(({ tier }) => tier.id),
        [
          ...table.videoTiers.values(),
        ].map(({ asks, demand }) => [asks.armed, demand?.statistics().consumers ?? 0]),
      ]).toEqual([
        [],
        [2, 1],
        [
          [false, 0],
          [false, 0],
          [false, 0],
        ],
      ])
    })
  })

  describe('holds on the tier table', () => {
    it('answers cut to both holders waiting on one pending demand when its bound withdraws it, though the delegate\'s start resolves after', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      })
      fakeTimeoutSignals()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { delegate, table } = harness()
      const pending = deferred()
      pendingStart(delegate, pending)
      const tier = table.videoTiers.get(1)!
      const first = table.joinFrames(tier, 'video', scriptedHolder(), scriptedFrameConsumer())
      const second = table.joinFrames(tier, 'video', scriptedHolder(), scriptedFrameConsumer())
      const answers = Promise.all([
        first.answer(),
        second.answer(),
      ])

      expect([first.waiting, second.waiting]).toEqual([true, true])

      await vi.advanceTimersByTimeAsync(DELEGATE_CALL_TIMEOUT)
      pending.resolve()

      expect(await answers).toEqual(['cut', 'cut'])
      expect(warn).toHaveBeenCalledOnce()
      expect(signalOf(delegate, streamOf(delegate)).aborted).toBe(true)

      // The withdrawal released what the start registered, and its later settling releases nothing more.
      await settle()

      expect(disposedOf(delegate, streamOf(delegate))).toBe(1)

      first.release()
      second.release()
      await settle()

      expect(delegate.tierDemandStarted).toHaveBeenCalledOnce()
      expect(disposedOf(delegate, streamOf(delegate))).toBe(1)
    })

    it('answers refused to a join into a failed demand, and calls the route of a consumer waiting on the demand once when its stream fails', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { delegate, table } = harness()
      const pending = deferred()
      pendingStart(delegate, pending)
      const tier = table.videoTiers.get(1)!
      const waitingHolder = scriptedHolder()
      const waiting = table.joinFrames(tier, 'video', waitingHolder, scriptedFrameConsumer())
      const answer = waiting.answer()

      streamOf(delegate).fail('The encoder crashed.')
      streamOf(delegate).fail('The encoder crashed again.')

      expect(waitingHolder.tierFailed).toHaveBeenCalledOnce()
      expect(await answer).toBe('refused')

      // The failed demand stands until its last join releases, and a join into it in the meantime is answered as refused, even once its start resolves.
      const late = table.joinFrames(tier, 'video', scriptedHolder(), scriptedFrameConsumer())
      pending.resolve()

      expect(await late.answer()).toBe('refused')
      expect(late.started).toBe(false)
      expect(warn).toHaveBeenCalledOnce()

      waiting.release()
      late.release()
      await settle()

      expect(delegate.tierDemandStarted).toHaveBeenCalledOnce()
      expect(endedCalls(delegate)).toBe(1)
    })

    it('hands a frame consumer joining a tier whose start is pending every frame written during the wait, and answers it started once the start resolves',
      async () => {
        vi.useFakeTimers({
          toFake: ['setTimeout', 'clearTimeout', 'performance'],
        })
        fakeTimeoutSignals()
        const { delegate, table } = harness()
        const pending = deferred()
        pendingStart(delegate, pending)
        const consumer = scriptedFrameConsumer()
        const hold = table.joinFrames(table.videoTiers.get(1)!, 'video', scriptedHolder(), consumer)
        const answer = hold.answer()
        const stream = streamOf(delegate)

        writeTierFrame(stream, 'video', keyframeWithSets(sliceFrame(300, 0)))
        writeTierFrame(stream, 'video', sliceFrame(300, 33333))
        await vi.advanceTimersByTimeAsync(34)

        expect(hold.waiting).toBe(true)
        expect(consumer.taken.map(({ frame }) => frame.time)).toEqual([0, 33333])
        expect(stream.statistics().consumers).toBe(1)

        pending.resolve()

        expect(await answer).toBe('started')

        hold.release()
        await settle()
      })

    it('answers refused to a frame consumer joining a tier whose start rejects, sends no demand end and hands it no frame written after', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { delegate, table } = harness()
      delegate.tierDemandStarted.mockImplementationOnce(async () => {
        throw new Error('The video encoder is busy.')
      })
      const consumer = scriptedFrameConsumer()
      const hold = table.joinFrames(table.videoTiers.get(1)!, 'video', scriptedHolder(), consumer)

      expect(await hold.answer()).toBe('refused')

      writeTierFrame(streamOf(delegate), 'video', sliceFrame(300))
      await vi.advanceTimersByTimeAsync(0)
      hold.release()
      await settle()

      expect(consumer.taken).toEqual([])
      expect(endedCalls(delegate)).toBe(0)
    })

    it('answers refused to a frame consumer joining a demand whose stream has failed, and ends the demand once at its last release', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { delegate, table } = harness()
      const tier = table.videoTiers.get(1)!
      const first = table.joinFrames(tier, 'video', scriptedHolder(), scriptedFrameConsumer())

      expect(await first.answer()).toBe('started')

      streamOf(delegate).fail('The encoder crashed.')
      const late = table.joinFrames(tier, 'video', scriptedHolder(), scriptedFrameConsumer())

      expect(await late.answer()).toBe('refused')
      expect(late.started).toBe(false)

      first.release()
      await settle()

      expect(endedCalls(delegate)).toBe(0)

      late.release()
      await settle()

      expect(delegate.tierDemandStarted).toHaveBeenCalledOnce()
      expect(endedCalls(delegate)).toBe(1)
      expect(warn).toHaveBeenCalledOnce()
    })

    it('calls the route of each of two frame consumers joining one pending demand once when its stream fails, and answers each refused', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { delegate, table } = harness()
      const pending = deferred()
      pendingStart(delegate, pending)
      const tier = table.videoTiers.get(1)!
      const holders = [
        scriptedHolder(),
        scriptedHolder(),
      ]
      const holds = holders.map(holder => table.joinFrames(tier, 'video', holder, scriptedFrameConsumer()))
      const answers = Promise.all(holds.map(async hold => hold.answer()))

      streamOf(delegate).fail('The encoder crashed.')

      expect(holders.map(({ tierFailed }) => tierFailed.mock.calls.length)).toEqual([1, 1])
      expect(await answers).toEqual(['refused', 'refused'])

      pending.resolve()

      for (const hold of holds) {
        hold.release()
      }

      await settle()

      expect(endedCalls(delegate)).toBe(1)
    })

    it('answers cut to both of two frame consumers joining one pending demand when its bound withdraws it, though the start resolves after',
      async () => {
        vi.useFakeTimers({
          toFake: ['setTimeout', 'clearTimeout'],
        })
        fakeTimeoutSignals()
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
        const { delegate, table } = harness()
        const pending = deferred()
        pendingStart(delegate, pending)
        const tier = table.videoTiers.get(1)!
        const holds = [
          table.joinFrames(tier, 'video', scriptedHolder(), scriptedFrameConsumer()),
          table.joinFrames(tier, 'video', scriptedHolder(), scriptedFrameConsumer()),
        ]
        const answers = Promise.all(holds.map(async hold => hold.answer()))

        await vi.advanceTimersByTimeAsync(DELEGATE_CALL_TIMEOUT)
        pending.resolve()

        expect(await answers).toEqual(['cut', 'cut'])
        expect(warn).toHaveBeenCalledOnce()

        for (const hold of holds) {
          hold.release()
        }

        await settle()

        // The withdrawal aborted the start's signal once and released what the start registered, and its later settling released nothing more.
        expect(delegate.tierDemandStarted).toHaveBeenCalledOnce()
        expect(signalOf(delegate, streamOf(delegate)).aborted).toBe(true)
        expect(disposedOf(delegate, streamOf(delegate))).toBe(1)
      })
  })

  describe('fan-out', () => {
    it('sends each session the packets ffmpeg cuts written frames into as SRTP under its own key, SSRC and the tier\'s payload type, numbered on', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const { delegate, service } = harness()
      const firstEndpoint = await endpoint()
      const secondEndpoint = await endpoint()
      const first = await streaming(service, buildEmitterConnection(), firstEndpoint)
      const second = await streaming(service, buildEmitterConnection(), secondEndpoint)
      const stream = streamOf(delegate)
      const cuts = [
        ...HEVC.frames[0].cuts[CUT],
        ...HEVC.frames[1].cuts[CUT],
      ]

      writeTierFrame(stream, 'video', {
        ...vectorFrame(HEVC, 0, 0),
        keyframe: true,
      })
      writeTierFrame(stream, 'video', vectorFrame(HEVC, 1, 66667))
      await vi.advanceTimersByTimeAsync(67)
      await until(() => firstEndpoint.received.video.length === cuts.length && secondEndpoint.received.video.length === cuts.length)

      for (const [answer, from] of [
        [first, firstEndpoint],
        [second, secondEndpoint],
      ] as const) {
        const packets = unprotected(answer, from, 'video')

        expect(packets.map(packet => packet.subarray(12).toString('hex'))).toEqual(cuts)
        expect(packets.map(packet => packet[1])).toEqual(cuts.map(() => 0x80 | 99))
        expect(packets.map(packet => packet.readUInt32BE(8))).toEqual(cuts.map(() => answer.videoSSRC))
        expect(packets.map(packet => (packet.readUInt16BE(2) - packets[0].readUInt16BE(2)) & 0xFFFF)).toEqual(cuts.map((_cut, index) => index))
      }

      expect(stream.statistics()).toEqual({
        packets: 2 * cuts.length,
        bytes: 2 * cuts.reduce((total, cut) => total + 12 + cut.length / 2, 0),
        drops: 0,
        consumers: 4,
      })
      expect(firstEndpoint.received.audio).toEqual([])
    })

    it('drops and counts a malformed sample of the stream, a picture whose unit runs past its end and a sound of no octets, throwing nothing, and sends '
      + 'every session the next', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const { delegate, service } = harness()
      const firstEndpoint = await endpoint()
      const secondEndpoint = await endpoint()
      const base = udpSockets()
      const firstConnection = buildEmitterConnection()
      const secondConnection = buildEmitterConnection()
      const first = await streaming(service, firstConnection, firstEndpoint)
      const second = await streaming(service, secondConnection, secondEndpoint)
      const stream = streamOf(delegate)

      // A picture whose unit's length runs past its end and a sound of no octets, each in a fragment of its own.
      expect(() => {
        stream.write(tierStreamInitialization())
        stream.write(tierStreamFragment({
          picture: [
            pictureSample(Buffer.from('0000000a0201', 'hex')),
          ],
        }))
        stream.write(tierStreamFragment({
          sound: [
            soundSample(Buffer.alloc(0)),
          ],
        }))
      }).not.toThrow()

      expect(stream.statistics()).toEqual({
        packets: 0,
        bytes: 0,
        drops: 2,
        consumers: 4,
      })

      // The next picture is the stream's keyframe, which every session is sent first.
      stream.write(tierStreamFragment({
        picture: [
          pictureSample(vectorFrame(HEVC, 0).data, true),
        ],
        pictureTime: 3000n,
      }))
      await vi.advanceTimersByTimeAsync(0)
      await until(() => firstEndpoint.received.video.length === 1 && secondEndpoint.received.video.length === 1)

      for (const [answer, from] of [
        [first, firstEndpoint],
        [second, secondEndpoint],
      ] as const) {
        expect(unprotected(answer, from, 'video').map(packet => packet.subarray(12).toString('hex'))).toEqual(HEVC.frames[0].cuts[CUT])
      }

      expect(stream.statistics()).toEqual({
        packets: 2,
        bytes: 2 * (12 + HEVC.frames[0].cuts[CUT][0].length / 2),
        drops: 2,
        consumers: 4,
      })
      expect(await end(service, firstConnection, first.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
      expect(await end(service, secondConnection, second.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
      await until(() => udpSockets() === base)
    })

    it('grows a sender\'s pool for a frame of 300 packets and three of 700 written in one turn, which leave in three, sending each whole with every datagram '
      + 'intact at its completion', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const createSocket = vi.spyOn(dgram, 'createSocket')
      const { delegate, service } = harness()
      const from = await endpoint()
      const answer = await streaming(service, buildEmitterConnection(), from)
      const held = holdSends(accessorySockets(createSocket).video)
      const stream = streamOf(delegate)
      const frames = [300, 400, 200, 100]
      const sent: Buffer[] = []

      writeTierFrame(stream, 'video', burstKeyframe(frames[0], 0))
      await vi.advanceTimersByTimeAsync(0)
      sent.push(...held.map(send => send.sent))

      expect(complete(held)).toBe(frames[0])

      for (const [index, packets] of frames.slice(1).entries()) {
        writeTierFrame(stream, 'video', burstFrame(packets, (index + 1) * 66667))
      }

      // Written in one turn, each frame leaves at its time's distance from the first, with no send completing between them, the last 200.001 ms after it
      // and so at the pacer's turn of the next whole millisecond.
      await vi.advanceTimersByTimeAsync(201)
      sent.push(...held.map(send => send.sent))

      expect(complete(held)).toBe(1000 - frames[0])

      // Every packet goes out under the session's key and the tier's payload type, numbered on, the marker on each frame's last packet, and each frame's
      // fragments carry its slice, the keyframe's after the aggregation packet of its parameter sets.
      const reference = new ReferenceSRTP(answer.videoSRTPParameters)
      const packets = sent.map(datagram => reference.unprotect(datagram)!)
      const ends = frames.map((_count, index) => frames.slice(0, index + 1).reduce((total, count) => total + count, 0) - 1)
      const fragments = frames.map((count, index) => (index === 0)
        ? count - 1
        : count)

      expect(packets.map(packet => packet[1] & 0x7F)).toEqual(packets.map(() => TIERS.videoStreamTiers.payloadType))
      expect(packets.every((packet, index) => ((packet.readUInt16BE(2) - packets[0].readUInt16BE(2)) & 0xFFFF) === index)).toBe(true)
      expect(packets.flatMap((packet, index) => (packet[1] & 0x80) === 0
        ? []
        : [index])).toEqual(ends)
      expect((packets[0][12] >> 1) & 0x3F).toBe(48)
      expect(fragments.map((count, index) => Buffer.concat(packets.slice(ends[index] + 1 - count, ends[index] + 1).map(packet => packet.subarray(15)))
        .equals(burstFrame(count).data.subarray(4 + SLICE.length)))).toEqual(frames.map(() => true))
      expect(stream.statistics()).toMatchObject({ packets: 1000, drops: 0 })
    })

    it('keeps every datagram in flight intact and completing in order when its pool grows with its ring\'s oldest buffer the hundred-and-first', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const createSocket = vi.spyOn(dgram, 'createSocket')
      const { delegate, service } = harness()
      const from = await endpoint()
      await streaming(service, buildEmitterConnection(), from)
      const held = holdSends(accessorySockets(createSocket).video)
      const stream = streamOf(delegate)

      writeTierFrame(stream, 'video', burstKeyframe(100, 0))
      await vi.advanceTimersByTimeAsync(0)

      expect(complete(held)).toBe(100)

      // The burst grows the pool past the ring's end, and the frame after part of it completes takes the buffers those completions free.
      writeTierFrame(stream, 'video', burstFrame(450, 66667))
      await vi.advanceTimersByTimeAsync(67)

      expect(held).toHaveLength(450)
      expect(complete(held, 200)).toBe(200)

      writeTierFrame(stream, 'video', burstFrame(100, 133333))
      await vi.advanceTimersByTimeAsync(67)

      expect(held).toHaveLength(350)
      expect(complete(held)).toBe(350)
      expect(stream.statistics()).toMatchObject({ packets: 650, drops: 0 })
    })

    it('grows a video sender\'s pool for a burst of 300 packets in one allocation of as many buffers again as it holds, 256 buffers\' octets', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const createSocket = vi.spyOn(dgram, 'createSocket')
      const { delegate, service } = harness()
      const from = await endpoint()
      await streaming(service, buildEmitterConnection(), from)
      const held = holdSends(accessorySockets(createSocket).video)
      const stream = streamOf(delegate)
      // The stream's initialization segment and the burst's fragment are built before the spy, which reads the release's allocations alone.
      const burst = tierStreamFragment({
        picture: [
          pictureSample(burstKeyframe(300).data, true),
        ],
      })

      stream.write(tierStreamInitialization())

      const alloc = vi.spyOn(Buffer, 'alloc')

      stream.write(burst)
      await vi.advanceTimersByTimeAsync(0)

      // Each pooled buffer holds the largest packet the demand cuts and its SRTP tag.
      expect(alloc.mock.calls).toEqual([
        [256 * (CUT + 10)],
      ])
      expect(complete(held)).toBe(300)
    })

    it('counts each send whose completion reports an error, logging the first at debug and the rest as a count at the end, and streams on', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const createSocket = vi.spyOn(dgram, 'createSocket')
      const { delegate, service } = harness()
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const answer = await streaming(service, connection, from)
      const held = holdSends(accessorySockets(createSocket).video)
      const stream = streamOf(delegate)
      const lines = captureDebug('HAP-NodeJS:Camera:MultiTier')

      writeTierFrame(stream, 'video', burstKeyframe(3))
      await vi.advanceTimersByTimeAsync(0)

      for (const send of held.splice(0)) {
        send.fail(Object.assign(new Error('send EHOSTUNREACH 127.0.0.1'), { code: 'EHOSTUNREACH' }))
      }

      writeTierFrame(stream, 'video', sliceFrame(300, 33333))
      await vi.advanceTimersByTimeAsync(34)

      expect(held).toHaveLength(1)
      expect(complete(held)).toBe(1)
      expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
      expect(lines.filter(line => line.includes('failed to send a packet: send EHOSTUNREACH'))).toHaveLength(1)
      expect(lines.filter(line => line.includes('failed to send 2 more packets.'))).toHaveLength(1)
      expect(stream.statistics()).toMatchObject({ packets: 4, drops: 0 })
    })

    it('refuses and counts each packet a burst sends past its pool\'s ceiling, and sends a later frame whole', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const createSocket = vi.spyOn(dgram, 'createSocket')
      const { delegate, service } = harness()
      const from = await endpoint()
      await streaming(service, buildEmitterConnection(), from)
      const held = holdSends(accessorySockets(createSocket).video)
      const stream = streamOf(delegate)

      writeTierFrame(stream, 'video', burstKeyframe(2100, 0))
      await vi.advanceTimersByTimeAsync(0)

      expect(held).toHaveLength(2048)
      expect(stream.statistics()).toMatchObject({ packets: 2048, drops: 2100 - 2048 })
      expect(complete(held)).toBe(2048)

      writeTierFrame(stream, 'video', burstFrame(10, 66667))
      await vi.advanceTimersByTimeAsync(67)

      expect(held).toHaveLength(10)
      expect(complete(held)).toBe(10)
      expect(stream.statistics()).toMatchObject({ packets: 2058, drops: 2100 - 2048 })
    })

    it('numbers each packet a session\'s sender refuses at its pool\'s ceiling, and that session reads a gap of exactly the refused packets, while a session '
      + 'beside it with room reads its numbering unbroken', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const createSocket = vi.spyOn(dgram, 'createSocket')
      const { delegate, service } = harness()
      const first = await endpoint()
      const second = await endpoint()
      const firstAnswer = await streaming(service, buildEmitterConnection(), first)
      const firstHeld = holdSends(accessorySockets(createSocket).video)
      const secondAnswer = await streaming(service, buildEmitterConnection(), second)
      const secondHeld = holdSends(accessorySockets(createSocket).video)
      const stream = streamOf(delegate)
      const firstSent: Buffer[] = []
      const secondSent: Buffer[] = []

      // A keyframe of 2000 packets fills most of each session's pool, and the second session's sends complete while the first session's stay in flight.
      writeTierFrame(stream, 'video', burstKeyframe(2000, 0))
      await vi.advanceTimersByTimeAsync(0)
      secondSent.push(...flush(secondHeld))

      // A burst of 100 meets the first session's pool at its ceiling after 48 packets, which means its sender refuses the 52 after them, while the second session
      // has room for all of them. A burst of 3 once every send has completed reaches each session whole.
      writeTierFrame(stream, 'video', burstFrame(100, 66667))
      await vi.advanceTimersByTimeAsync(67)
      firstSent.push(...flush(firstHeld))
      secondSent.push(...flush(secondHeld))
      writeTierFrame(stream, 'video', burstFrame(3, 133333))
      await vi.advanceTimersByTimeAsync(67)
      firstSent.push(...flush(firstHeld))
      secondSent.push(...flush(secondHeld))

      // Each packet a session sent, in order, unprotected under its keys.
      const read = (answer: Prepared, sent: Buffer[]): Buffer[] => {
        const reference = new ReferenceSRTP(answer.videoSRTPParameters)

        return sent.map(datagram => reference.unprotect(datagram)!)
      }
      const firstPackets = read(firstAnswer, firstSent)
      const secondPackets = read(secondAnswer, secondSent)

      expect(stream.statistics()).toMatchObject({ drops: 52 })
      expect(firstPackets.map(packet => (packet.readUInt16BE(2) - firstPackets[0].readUInt16BE(2)) & 0xFFFF)).toEqual([
        ...Array.from({ length: 2048 }, (_packet, index) => index),
        2100,
        2101,
        2102,
      ])
      expect([
        secondPackets.length,
        unbroken(secondPackets),
      ]).toEqual([2103, true])
    })
  })

  describe('a view opening from the buffer', () => {
    const MEDIA: readonly StreamTierMedium[] = ['video', 'audio']

    it('hands a session joining a running tier its opening across turns, more packets than its video pool\'s ceiling with none refused, its sound joining '
      + 'the live releases, while the session streaming beside it reads its numbering unbroken', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const createSocket = vi.spyOn(dgram, 'createSocket')
      const { delegate, service } = harness()
      const first = await endpoint()
      const second = await endpoint()
      const firstAnswer = await streaming(service, buildEmitterConnection(), first)
      const firstHeld = heldSockets(accessorySockets(createSocket))
      const firstSent: Record<StreamTierMedium, Buffer[]> = { video: [], audio: [] }
      const stream = streamOf(delegate)

      // A keyframe of 1300 packets and pictures of 500 behind it, past the 2048 a video pool holds, and 140 sounds of 20 ms, past the 128 a sound pool
      // holds, each released to the first session, whose sends complete as each step ends.
      writeTierFrame(stream, 'video', {
        ...burstFrame(1300, 0),
        keyframe: true,
      })
      writeTierFrame(stream, 'video', burstFrame(500, 66667))
      writeTierFrame(stream, 'video', burstFrame(500, 133333))

      for (let index = 0; index < 140; index++) {
        writeTierFrame(stream, 'audio', {
          data: Buffer.alloc(60, 0x78),
          time: index * 20000,
        })
      }

      for (let step = 0; step < 60; step++) {
        await vi.advanceTimersByTimeAsync(50)

        for (const medium of MEDIA) {
          firstSent[medium].push(...flush(firstHeld[medium]))
        }
      }

      expect([firstSent.video.length, firstSent.audio.length]).toEqual([2300, 140])

      const secondAnswer = await streaming(service, buildEmitterConnection(), second)
      const secondHeld = heldSockets(accessorySockets(createSocket))
      const secondSent: Record<StreamTierMedium, Buffer[]> = { video: [], audio: [] }

      // The opening takes its start in its first turn, a millisecond after the join, past every picture placed, which means it hands nothing before a live picture
      // moves the edge. The sound joins the live releases, sent none of the sound the buffer kept.
      await vi.advanceTimersByTimeAsync(1)

      expect([secondHeld.video.length, secondHeld.audio.length]).toEqual([0, 0])

      // A live picture moves the edge past the whole stretch, and its release reaches each session: the opening's turn hands the keyframe and the next
      // picture, and the turns after it hand nothing while no send completes.
      writeTierFrame(stream, 'video', sliceFrame(300, 3000000))
      await vi.advanceTimersByTimeAsync(1)

      expect([secondHeld.video.length, secondHeld.audio.length]).toEqual([1800, 0])

      await vi.advanceTimersByTimeAsync(5)

      expect(secondHeld.video).toHaveLength(1800)

      for (const medium of MEDIA) {
        secondSent[medium].push(...flush(secondHeld[medium]))
      }

      await vi.advanceTimersByTimeAsync(20)

      for (const medium of MEDIA) {
        firstSent[medium].push(...flush(firstHeld[medium]))
        secondSent[medium].push(...flush(secondHeld[medium]))
      }

      const read = (answer: Prepared, medium: StreamTierMedium, sent: Buffer[]): Buffer[] => {
        const reference = new ReferenceSRTP(medium === 'video'
          ? answer.videoSRTPParameters
          : answer.audioSRTPParameters)

        return sent.map(datagram => reference.unprotect(datagram)!)
      }

      expect(stream.statistics()).toMatchObject({ drops: 0 })

      for (const [answer, sent, sounds] of [
        [firstAnswer, firstSent, 140],
        [secondAnswer, secondSent, 0],
      ] as const) {
        const video = read(answer, 'video', sent.video)
        const audio = read(answer, 'audio', sent.audio)

        expect([video.length, audio.length]).toEqual([2301, sounds])
        expect([
          unbroken(video),
          unbroken(audio),
        ]).toEqual([true, true])
      }
    })

    it('numbers each session\'s packets from a start of its own, and a session streaming beside one that opens reads its numbering unbroken', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const { delegate, service } = harness()
      const first = await endpoint()
      const second = await endpoint()
      const firstAnswer = await streaming(service, buildEmitterConnection(), first)
      const stream = streamOf(delegate)

      writeTierFrame(stream, 'video', {
        ...burstFrame(3, 0),
        keyframe: true,
      })
      writeTierFrame(stream, 'video', burstFrame(2, 33333))
      await vi.advanceTimersByTimeAsync(50)

      // The second session opens on the keyframe and the picture after it while a live picture reaches each session.
      const secondAnswer = await streaming(service, buildEmitterConnection(), second)

      writeTierFrame(stream, 'video', burstFrame(2, 66667))
      await vi.advanceTimersByTimeAsync(50)
      writeTierFrame(stream, 'video', burstFrame(2, 100000))
      await vi.advanceTimersByTimeAsync(50)
      await until(() => (first.received.video.length === 9) && (second.received.video.length === 9))

      for (const [answer, from] of [
        [firstAnswer, first],
        [secondAnswer, second],
      ] as const) {
        expect(unbroken(unprotected(answer, from, 'video'))).toBe(true)
      }
    })

    it('numbers a session\'s packets on across frames from the start its sender holds, wrapping from 65535 to 0', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const { delegate, management, service } = harness()
      const from = await endpoint()
      const answer = await streaming(service, buildEmitterConnection(), from)
      const stream = streamOf(delegate)
      // @ts-expect-error: private access
      const { media } = management.sessions.get(answer.sessionIdentifier)

      // The sender's start stands three short of the range's end, and its fourth packet wraps.
      media.video.sender.sequence = SEQUENCE_RANGE - 3

      writeTierFrame(stream, 'video', burstKeyframe(4, 0))
      writeTierFrame(stream, 'video', burstFrame(1, 33333))
      await vi.advanceTimersByTimeAsync(50)
      await until(() => from.received.video.length === 5)

      expect(unprotected(answer, from, 'video').map(packet => packet.readUInt16BE(2))).toEqual([
        SEQUENCE_RANGE - 3,
        SEQUENCE_RANGE - 2,
        SEQUENCE_RANGE - 1,
        0,
        1,
      ])
    })

    it('sends a session behind the live releases its first sender report at its first report moment after its first packet, its opening still behind',
      async () => {
        vi.useFakeTimers({
          toFake: ['setTimeout', 'clearTimeout', 'performance'],
        })
        fakeTimeoutSignals()
        const createSocket = vi.spyOn(dgram, 'createSocket')
        const { delegate, service } = harness()
        const first = await endpoint()
        const second = await endpoint()

        await streaming(service, buildEmitterConnection(), first)

        const firstHeld = heldSockets(accessorySockets(createSocket))
        const stream = streamOf(delegate)

        writeTierFrame(stream, 'video', {
          ...burstFrame(1300, 0),
          keyframe: true,
        })
        writeTierFrame(stream, 'video', burstFrame(1000, 66667))
        await vi.advanceTimersByTimeAsync(50)
        flush(firstHeld.video)
        await vi.advanceTimersByTimeAsync(50)
        flush(firstHeld.video)

        // The second session's room takes the keyframe and not the picture after it: it stays behind past its first report's moment, 2.5 seconds after
        // its Start, and a live picture written after its join moves the edge, whose release hands it the keyframe, its first packets.
        await streaming(service, buildEmitterConnection(), second)

        const secondSockets = accessorySockets(createSocket)
        const secondHeld = heldSockets(secondSockets)
        const reports = (): number => vi.mocked(secondSockets.video.send).mock.calls.filter(([, completion]) => typeof completion !== 'function').length

        writeTierFrame(stream, 'video', sliceFrame(300, 200000))
        await vi.advanceTimersByTimeAsync(2499)

        expect(secondHeld.video).toHaveLength(1300)
        expect(reports()).toBe(0)

        await vi.advanceTimersByTimeAsync(1)

        expect(secondHeld.video).toHaveLength(1300)
        expect(reports()).toBe(1)
      })

    it('sends a session behind the live releases a frame of its opening larger than its sender\'s pool at once, the packets past the pool\'s ceiling '
      + 'counted as drops, then the frame after it, with no turn left to run', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const createSocket = vi.spyOn(dgram, 'createSocket')
      const { delegate, management, service, table } = harness()
      const from = await endpoint()

      // The library alone holds the tier while a keyframe of 2100 packets, past the 2048 a video pool holds, and a picture of 10 behind it fall due, which is why
      // nothing is sent before the session joins.
      table.hold(table.videoTiers.get(1)!, scriptedHolder(), 'recording')
      await settle()

      const stream = streamOf(delegate)

      writeTierFrame(stream, 'video', {
        ...burstFrame(2100, 0),
        keyframe: true,
      })
      writeTierFrame(stream, 'video', burstFrame(10, 33333))
      await vi.advanceTimersByTimeAsync(50)

      const answer = await streaming(service, buildEmitterConnection(), from)
      const held = heldSockets(accessorySockets(createSocket))
      // @ts-expect-error: private access
      const { media } = management.sessions.get(answer.sessionIdentifier)
      const released = vi.spyOn(TierPacer.prototype, 'release')

      expect([media.video.sender.capacity, media.audio.sender.capacity]).toEqual([2048, 128])

      // A live picture written after the join moves the edge past the stretch at 67 ms, and that turn sends the keyframe's packets to the pool's ceiling
      // and counts the rest as drops, and the picture behind it waits for room, which the turn after the sends complete hands it with the live picture.
      writeTierFrame(stream, 'video', sliceFrame(300, 66667))
      await vi.advanceTimersByTimeAsync(17)

      expect(held.video).toHaveLength(2048)
      expect(stream.statistics().drops).toBe(52)

      flush(held.video)
      await vi.advanceTimersByTimeAsync(1)

      expect(held.video).toHaveLength(11)

      flush(held.video)
      released.mockClear()
      await vi.advanceTimersByTimeAsync(1000)

      expect(released).not.toHaveBeenCalled()
    })

    it.each([
      { ending: 'reset' },
      { ending: 'destroy' },
    ])('ends a session\'s opening at a $ending, sending it nothing after and throwing nothing from a turn', async ({ ending }) => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const createSocket = vi.spyOn(dgram, 'createSocket')
      const { delegate, management, service } = harness()
      const first = await endpoint()
      const second = await endpoint()

      await streaming(service, buildEmitterConnection(), first)

      const firstHeld = heldSockets(accessorySockets(createSocket))
      const stream = streamOf(delegate)

      writeTierFrame(stream, 'video', {
        ...burstFrame(1300, 0),
        keyframe: true,
      })
      writeTierFrame(stream, 'video', burstFrame(1000, 66667))
      await vi.advanceTimersByTimeAsync(50)
      flush(firstHeld.video)
      await vi.advanceTimersByTimeAsync(50)
      flush(firstHeld.video)
      await streaming(service, buildEmitterConnection(), second)

      const secondHeld = heldSockets(accessorySockets(createSocket))

      // A live picture written after the join moves the edge at 200 ms, which starts the opening before the ending, its room taking the keyframe alone.
      writeTierFrame(stream, 'video', sliceFrame(300, 200000))
      await vi.advanceTimersByTimeAsync(105)

      expect(secondHeld.video).toHaveLength(1300)

      if (ending === 'reset') {
        management.handleFactoryReset()
      } else {
        await management.destroy()
      }

      await until(() => endedCalls(delegate) === 1)
      flush(secondHeld.video)
      await vi.advanceTimersByTimeAsync(1000)
      await settle()

      expect(secondHeld.video).toHaveLength(0)
    })

    it('opens the picture of the one session whose controller reports a lost picture again from the latest keyframe released, past every timestamp its tier '
      + 'has placed, while its sound and a session beside it take the live releases alone', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const createSocket = vi.spyOn(dgram, 'createSocket')
      const unprotect = vi.spyOn(SRTPContext.prototype, 'unprotectRTCP')
      const { delegate, service } = harness()
      const first = await endpoint()
      const second = await endpoint()
      const firstAnswer = await streaming(service, buildEmitterConnection(), first)
      const firstHeld = heldSockets(accessorySockets(createSocket))
      const secondAnswer = await streaming(service, buildEmitterConnection(), second)
      const secondHeld = heldSockets(accessorySockets(createSocket))
      const stream = streamOf(delegate)
      const sent: Record<'first' | 'second', Record<StreamTierMedium, Buffer[]>> = {
        first: { video: [], audio: [] },
        second: { video: [], audio: [] },
      }
      // Completes every send each session's sockets hold, keeping the datagrams sent.
      const collect = (): void => {
        for (const medium of MEDIA) {
          sent.first[medium].push(...flush(firstHeld[medium]))
          sent.second[medium].push(...flush(secondHeld[medium]))
        }
      }
      // A medium's packets a session was sent, unprotected under its keys, each read by its timestamp or its length.
      const read = (answer: Prepared, medium: StreamTierMedium, datagrams: Buffer[]): Buffer[] => {
        const reference = new ReferenceSRTP(medium === 'video'
          ? answer.videoSRTPParameters
          : answer.audioSRTPParameters)

        return datagrams.map(datagram => reference.unprotect(datagram)!)
      }
      // A sound of 20 ms, which each session takes live.
      const sound = (time: number): void => writeTierFrame(stream, 'audio', {
        data: Buffer.alloc(60, 0x78),
        time,
      })

      // A keyframe and a picture after it, each one packet of a length of its own, and a sound beside each, which each session takes live.
      writeTierFrame(stream, 'video', {
        ...sliceFrame(300, 0),
        keyframe: true,
      })
      sound(0)
      writeTierFrame(stream, 'video', sliceFrame(301, 33333))
      sound(20000)
      await vi.advanceTimersByTimeAsync(50)
      collect()

      // The first session's controller reports a lost picture, and a picture written after the turn a millisecond on moves the live edge past the stretch.
      sendDatagram(first, firstAnswer, 'video', new ReferenceSRTP(CONTROLLER_KEYS.video).protectRTCP(Buffer.from(PICTURE_LOSS, 'hex')))
      await until(() => unprotect.mock.calls.length === 1)
      writeTierFrame(stream, 'video', sliceFrame(302, 66667))
      sound(40000)
      await vi.advanceTimersByTimeAsync(50)
      collect()

      const stamp = (packet: Buffer): number => packet.readUInt32BE(4)
      const firstVideo = read(firstAnswer, 'video', sent.first.video)
      const secondVideo = read(secondAnswer, 'video', sent.second.video)
      const highest = stamp(secondVideo[1])

      // The first session is sent the keyframe and the picture after it live, and then the stretch again from that keyframe with the picture written after
      // the request, each one millisecond past the highest picture placed before the request's turn plus its distance from the keyframe over fifty, at 90 kHz.
      expect(firstVideo.map(packet => packet.length)).toEqual([
        ...secondVideo.slice(0, 2),
        ...secondVideo,
      ].map(packet => packet.length))
      expect(firstVideo.slice(2).map(stamp)).toEqual([0, 100 / 3, 200 / 3].map(distance => openingStamp(highest, distance) % 0x100000000))
      expect(read(firstAnswer, 'audio', sent.first.audio).map(stamp)).toEqual(read(secondAnswer, 'audio', sent.second.audio).map(stamp))
      expect(sent.first.audio).toHaveLength(3)
    })

    it('stamps the answer to a lost picture at home over a stretch past the heaviest maximum at the speed that holds its burst to fifty times it', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const createSocket = vi.spyOn(dgram, 'createSocket')
      const unprotect = vi.spyOn(SRTPContext.prototype, 'unprotectRTCP')
      const { delegate, service } = harness()
      const from = await endpoint()
      const answer = await streaming(service, buildEmitterConnection(), from)
      const held = heldSockets(accessorySockets(createSocket))
      const stream = streamOf(delegate)
      const sent: Buffer[] = []
      // Completes every send the session's sockets hold, keeping the picture's datagrams.
      const collect = (): void => {
        sent.push(...flush(held.video))
        flush(held.audio)
      }
      // A heavy keyframe and a light picture after it, whose octets, read as a second, run past the heaviest maximum.
      const keyframe = {
        ...sliceFrame(780946, 0),
        keyframe: true,
      }
      const picture = sliceFrame(296, 33333)
      const rate = (keyframe.data.length + picture.data.length) * 8 / 1000

      writeTierFrame(stream, 'video', keyframe)
      writeTierFrame(stream, 'video', picture)
      await vi.advanceTimersByTimeAsync(50)
      collect()

      // The controller reports a lost picture, and a picture written after the turn a millisecond on moves the live edge past the stretch.
      sendDatagram(from, answer, 'video', new ReferenceSRTP(CONTROLLER_KEYS.video).protectRTCP(Buffer.from(PICTURE_LOSS, 'hex')))
      await until(() => unprotect.mock.calls.length === 1)
      writeTierFrame(stream, 'video', sliceFrame(302, 66667))
      await vi.advanceTimersByTimeAsync(50)
      collect()

      // Each frame's timestamp once, in the order its packets were sent: the keyframe and the picture live, and then the answer's stretch.
      const reference = new ReferenceSRTP(answer.videoSRTPParameters)
      const stamps = sent.map(datagram => reference.unprotect(datagram)!.readUInt32BE(4)).filter((stamp, index, all) => stamp !== all[index - 1])

      expect(rate).toBe(6250)
      expect(stamps.slice(2)).toEqual([0, 100 / 3, 200 / 3].map(distance => openingStamp(stamps[1], distance, 50 * 5000 / rate) % 0x100000000))
    })

    it('passes by a request while a session\'s own opening waits on its room, the opening running on unrestarted, and answers one once the session is level',
      async () => {
        vi.useFakeTimers({
          toFake: ['setTimeout', 'clearTimeout', 'performance'],
        })
        fakeTimeoutSignals()
        vi.spyOn(console, 'warn').mockImplementation(() => undefined)
        const createSocket = vi.spyOn(dgram, 'createSocket')
        const unprotect = vi.spyOn(SRTPContext.prototype, 'unprotectRTCP')
        const { delegate, service } = harness()
        const first = await endpoint()
        const second = await endpoint()
        const reference = new ReferenceSRTP(CONTROLLER_KEYS.video)

        await streaming(service, buildEmitterConnection(), first)

        const firstHeld = heldSockets(accessorySockets(createSocket))
        const stream = streamOf(delegate)

        writeTierFrame(stream, 'video', {
          ...burstFrame(1300, 0),
          keyframe: true,
        })
        writeTierFrame(stream, 'video', burstFrame(1000, 66667))
        await vi.advanceTimersByTimeAsync(50)
        flush(firstHeld.video)
        await vi.advanceTimersByTimeAsync(50)
        flush(firstHeld.video)

        // The second session's room takes the keyframe and not the picture after it, which a live picture written after its join moves the edge to.
        const secondAnswer = await streaming(service, buildEmitterConnection(), second)
        const secondHeld = heldSockets(accessorySockets(createSocket))

        writeTierFrame(stream, 'video', sliceFrame(300, 200000))
        await vi.advanceTimersByTimeAsync(105)

        expect(secondHeld.video).toHaveLength(1300)

        // A request while the opening waits on its room is passed by: the turn after the sends complete hands the opening on with the picture after the
        // keyframe and the live picture, and no keyframe again.
        sendDatagram(second, secondAnswer, 'video', reference.protectRTCP(Buffer.from(PICTURE_LOSS, 'hex')))
        await until(() => unprotect.mock.calls.length === 1)
        flush(secondHeld.video)
        await vi.advanceTimersByTimeAsync(1)

        expect(secondHeld.video).toHaveLength(1001)

        // A request once the session is level is answered: a live picture written after the turn a millisecond on moves the edge, and the session is sent the
        // keyframe again.
        flush(secondHeld.video)
        sendDatagram(second, secondAnswer, 'video', reference.protectRTCP(Buffer.from(PICTURE_LOSS, 'hex')))
        await until(() => unprotect.mock.calls.length === 2)
        await vi.advanceTimersByTimeAsync(1)
        writeTierFrame(stream, 'video', sliceFrame(301, 400000))
        await vi.advanceTimersByTimeAsync(200)

        expect(secondHeld.video).toHaveLength(1300)
      })

    it('writes one debug line for each authenticated picture loss indication, naming the session, its video tier and what the request came to', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const unprotect = vi.spyOn(SRTPContext.prototype, 'unprotectRTCP')
      const { delegate, service } = harness()
      const first = await endpoint()
      const second = await endpoint()
      const reference = new ReferenceSRTP(CONTROLLER_KEYS.video)
      // A controller's picture loss indication on a session's video socket, waited on until the session has read it.
      const request = async (from: Endpoint, answer: Prepared): Promise<void> => {
        const read = unprotect.mock.calls.length

        sendDatagram(from, answer, 'video', reference.protectRTCP(Buffer.from(PICTURE_LOSS, 'hex')))
        await until(() => unprotect.mock.calls.length > read)
      }
      // Each session streams video tier 3, an identifier no sensor's audio tier carries. The tier a line names is told apart from the audio tier's.
      const firstAnswer = await streaming(service, buildEmitterConnection(), first, 3)
      const lines = captureDebug('HAP-NodeJS:Camera:MultiTier')

      // The first session asks before the stream writes a keyframe. The second, started once the keyframe is released, asks while its opening waits on a
      // live picture nobody writes. The first then asks twice.
      await request(first, firstAnswer)
      writeTierFrame(streamOf(delegate, 3), 'video', {
        ...sliceFrame(300, 0),
        keyframe: true,
      })
      await vi.advanceTimersByTimeAsync(50)
      const secondAnswer = await streaming(service, buildEmitterConnection(), second, 3)
      await vi.advanceTimersByTimeAsync(1)
      await request(second, secondAnswer)
      await request(first, firstAnswer)
      await request(first, firstAnswer)

      // Each request's session and what it came to, in the order they were made.
      const asked: [Prepared, string][] = [
        [firstAnswer, 'no keyframe kept'],
        [secondAnswer, 'in an opening'],
        [firstAnswer, 'answered'],
        [firstAnswer, 'answered from this keyframe already'],
      ]

      expect(lines.filter(line => line.includes('takes a keyframe request')).map(line => line.slice(line.indexOf('Multi-tier session')))).toEqual(
        asked.map(([answer, outcome]) => `Multi-tier session ${answer.sessionIdentifier} takes a keyframe request on video tier 3: ${outcome}.`),
      )
    })
  })

  describe('session ends', () => {
    it('ends a session and its tier\'s demand, ignores a stale stream, logs a throwing demand end, and answers no such stream and unknown', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { delegate, service } = harness()
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const base = udpSockets()
      const answer = await streaming(service, connection, from)
      const firstStream = streamOf(delegate)
      delegate.disposals.get(firstStream)!.mockImplementationOnce(() => {
        throw new Error('The encoder would not stop.')
      })

      expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
      await settle()
      await until(() => udpSockets() === base)

      await expect(readSetupEndpoints(service, connection)).resolves.toBe('AgEC')
      expect(endedCalls(delegate)).toBe(1)
      expect(error.mock.calls.filter(([line]) => String(line).startsWith('MultiTierStreamingDelegate failed to end a tier demand: '))).toHaveLength(1)

      const next = await endpoint()
      const later = await streaming(service, buildEmitterConnection(), next)
      const secondStream = streamOf(delegate)
      firstStream.write(tierStreamInitialization())
      firstStream.write(tierStreamFragment({
        picture: [
          pictureSample(vectorFrame(HEVC, 1).data),
        ],
      }))
      writeTierFrame(secondStream, 'video', {
        ...vectorFrame(HEVC, 0),
        keyframe: true,
      })
      await vi.advanceTimersByTimeAsync(0)
      await until(() => next.received.video.length === 1)
      await settle()

      expect(secondStream).not.toBe(firstStream)
      expect(next.received.video).toHaveLength(1)
      expect(unprotected(later, next, 'video').map(packet => packet.subarray(12).toString('hex'))).toEqual(HEVC.frames[0].cuts[CUT])
      expect(firstStream.statistics()).toEqual({
        packets: 0,
        bytes: 0,
        drops: 0,
        consumers: 0,
      })
      expect(secondStream.statistics().packets).toBe(1)

      const prepared = crypto.randomUUID()
      await prepare(service, connection, from, prepared)

      expect(await end(service, connection, prepared)).toBe(RTPStreamingStatus.NO_SUCH_STREAM)
      expect(await start(service, connection, prepared)).toBe(RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER)
      expect(await end(service, connection, UNKNOWN_SESSION)).toBe(RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER)
    })

    it('ends every session of a closing connection, closing its sockets, ending its demands, releasing its answers and removing its listeners', async () => {
      const { delegate, service } = harness()
      const from = await endpoint()
      const closing = buildEmitterConnection()
      const listeners = closing.listenerCount('closed')
      const base = udpSockets()
      await streaming(service, closing, from)
      await prepare(service, closing, from, crypto.randomUUID())

      closing.emit('closed')
      await settle()
      await until(() => udpSockets() === base)

      expect(endedCalls(delegate)).toBe(1)
      expect(closing.listenerCount('closed')).toBe(listeners)
    })

    it('ends every session and releases every answer, a sessionless busy among them, when the camera or the service\'s streaming enabled turns off', async () => {
      for (const turnOff of [
        (h: Harness): void => {
          h.global.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)
        },
        (h: Harness): void => {
          h.service.updateCharacteristic(Characteristic.StreamingEnabled, false)
        },
      ]) {
        const h = harness({ maxSessions: 1 })
        const from = await endpoint()
        const base = udpSockets()
        const owner = buildEmitterConnection()
        const refused = buildEmitterConnection()
        const answer = await streaming(h.service, owner, from)
        const busy = crypto.randomUUID()
        expect(await prepare(h.service, refused, from, busy)).toEqual({ status: SetupEndpointsStatus.BUSY, sessionIdentifier: busy })

        turnOff(h)
        await settle()
        await until(() => udpSockets() === base)

        expect(h.service.getCharacteristic(Characteristic.StatusActive).value).toBe(false)
        await expect(readSetupEndpoints(h.service, refused)).resolves.toBe('AgEC')
        await expect(readSetupEndpoints(h.service, owner)).resolves.toBe('AgEC')
        expect(await start(h.service, owner, answer.sessionIdentifier)).toBe(RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER)
        expect(await prepare(h.service, owner, from, busy)).toEqual({ status: SetupEndpointsStatus.ERROR, sessionIdentifier: busy })
      }
    })

    it('ends every session and releases every answer before a state-change delegate that throws at streaming enabled off', async () => {
      const { management, service } = harness()
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const base = udpSockets()
      const answer = await streaming(service, connection, from)
      management.setupStateChangeDelegate(() => {
        throw new Error('The state could not be saved.')
      })

      await expect(service.getCharacteristic(Characteristic.StreamingEnabled).handleSetRequest(false, buildEmitterConnection())).rejects.toBeDefined()
      await settle()
      await until(() => udpSockets() === base)

      await expect(readSetupEndpoints(service, connection)).resolves.toBe('AgEC')
      expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER)
    })

    it('keeps every session on a tier its stream fails, with one warning, and asks the plugin for the tier once a second later for both', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      })
      fakeTimeoutSignals()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { delegate, service } = harness()
      const from = await endpoint()
      const first = buildEmitterConnection()
      const second = buildEmitterConnection()
      const firstAnswer = await streaming(service, first, from)
      const secondAnswer = await streaming(service, second, from)
      const stream = streamOf(delegate)

      stream.fail('The encoder crashed.')
      stream.fail('The encoder crashed again.')
      await settle()

      const failed = [
        warn.mock.calls.length,
        endedCalls(delegate),
      ]

      await vi.advanceTimersByTimeAsync(1000)

      expect([
        failed,
        streamsOf(delegate, 1).length,
        streamOf(delegate).statistics().consumers,
      ]).toEqual([
        [1, 1],
        2,
        4,
      ])
      expect(warn.mock.calls[0][0]).toBe(`The plugin failed the stream of the video tier 1 of the video sensor "${SENSOR_UUID.toLowerCase()}" (The encoder `
        + 'crashed.), and HAP-NodeJS asks for it again.')
      expect(await end(service, first, firstAnswer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
      expect(await end(service, second, secondAnswer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
    })

    it('clears each medium\'s sender as a streaming session ends', async () => {
      const { management, service } = harness()
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const answer = await streaming(service, connection, from)
      // @ts-expect-error: private access
      const { media } = management.sessions.get(answer.sessionIdentifier)

      expect([media.video.sender, media.audio.sender].every(sender => sender !== undefined)).toBe(true)
      expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
      expect([media.video.sender, media.audio.sender]).toEqual([undefined, undefined])
    })

    it('warns nothing and ends no session for a stale stream\'s fail after its demand ended, a later session on the tier streaming on', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { delegate, service } = harness()
      const from = await endpoint()
      const next = await endpoint()
      const ending = buildEmitterConnection()
      const later = buildEmitterConnection()
      const ended = await streaming(service, ending, from)
      const stale = streamOf(delegate)

      expect(await end(service, ending, ended.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)

      const answer = await streaming(service, later, next)
      stale.fail('The stopped encoder crashed.')
      await settle()
      writeTierFrame(streamOf(delegate), 'video', keyframeWithSets(sliceFrame(300)))
      await vi.advanceTimersByTimeAsync(0)
      await until(() => next.received.video.length === 1)

      expect(warn).not.toHaveBeenCalled()
      expect(unprotected(answer, next, 'video')).toHaveLength(1)
      expect(await end(service, later, answer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
    })

    it('throws nothing from a frame written at every turn while a streaming session\'s exit runs', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { delegate, management, service } = harness()
      const from = await endpoint()
      const answer = await streaming(service, buildEmitterConnection(), from)
      const stream = streamOf(delegate)
      const thrown: unknown[] = []
      let exited = false
      // Each frame a frame's length after the one before it: the stream's decode times rise.
      let time = 0
      const write = (): void => {
        try {
          writeTierFrame(stream, 'video', sliceFrame(300, time))
          time += 33333
        } catch (error) {
          thrown.push(error)
        }
      }

      /* A frame goes in at each of the exit's microtask turns, and at each turn of the event loop between them, and the mock clock moves on a frame's
       * length at each: a frame falls due in a turn of the pacer's, until the whole exit has resolved. The exit's steps after its first run within one
       * drain of the microtask and tick queues, a socket's close completing on a tick, which means a pacer's turn falls between them only where the clock moves at a
       * microtask turn.
       */
      const exiting = management.endSession(answer.sessionIdentifier).then(() => {
        exited = true
      })
      const running = (): boolean => !exited

      while (running()) {
        for (let step = 0; step < 50 && running(); step++) {
          write()
          vi.advanceTimersByTime(33.333)
          await Promise.resolve()
        }

        write()
        await vi.advanceTimersByTimeAsync(33.333)
        await settle()
      }

      await exiting

      expect(thrown).toEqual([])
      expect(logged.mock.calls.filter(([line]) => String(line).includes('consumer of the'))).toEqual([])
      expect(stream.statistics().consumers).toBe(0)
    })

    it('throws nothing from a frame written at every turn while a session answered at once exits as its demand\'s start pends', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { delegate, management, service } = harness()
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const identifier = crypto.randomUUID()
      const pending = deferred()
      await prepare(service, connection, from, identifier)
      pendingStart(delegate, pending)

      expect(await start(service, connection, identifier)).toBe(RTPStreamingStatus.SUCCESS)
      await settle()
      const stream = streamOf(delegate)
      const thrown: unknown[] = []
      let exited = false
      // Each frame a frame's length after the one before it: the stream's decode times rise.
      let time = 0
      const write = (): void => {
        try {
          writeTierFrame(stream, 'video', sliceFrame(300, time))
          time += 33333
        } catch (error) {
          thrown.push(error)
        }
      }

      expect(stream.statistics().consumers).toBe(2)

      // A frame goes in at each of the exit's microtask turns, and at each turn of the event loop between them, and the mock clock moves on a frame's
      // length at each: a frame falls due in a turn of the pacer's, until the exit has resolved, as the streaming exit's row reads.
      const exiting = management.endSession(identifier).then(() => {
        exited = true
      })
      const running = (): boolean => !exited

      while (running()) {
        for (let step = 0; step < 50 && running(); step++) {
          write()
          vi.advanceTimersByTime(33.333)
          await Promise.resolve()
        }

        write()
        await vi.advanceTimersByTimeAsync(33.333)
        await settle()
      }

      await exiting
      pending.resolve()

      expect(thrown).toEqual([])
      expect(logged.mock.calls.filter(([line]) => String(line).includes('consumer of the'))).toEqual([])
      expect(stream.statistics().consumers).toBe(0)
    })

    it('ends a session whose socket reports an error, with one debug line, the emit throwing nothing', async () => {
      const createSocket = vi.spyOn(dgram, 'createSocket')
      const { service } = harness()
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const base = udpSockets()
      const answer = await streaming(service, connection, from)
      const { video } = accessorySockets(createSocket)
      const lines = captureDebug('HAP-NodeJS:Camera:MultiTier')

      expect(() => video.emit('error', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))).not.toThrow()

      // The lines the emit wrote, read apart from those the session's end writes as the row waits on it.
      const emitted = lines.length

      await settle()
      await until(() => udpSockets() === base)

      expect(lines.slice(0, emitted).filter(line => line.includes('reports an error'))).toHaveLength(1)
      expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER)
    })

    it.each([
      { ending: 'reset' },
      { ending: 'destroy' },
    ])('sends nothing a tier\'s pacer still holds after a $ending, and leaves it no timer to run', async ({ ending }) => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const { delegate, management, service } = harness()
      const from = await endpoint()

      await streaming(service, buildEmitterConnection(), from)

      const stream = streamOf(delegate)
      const released = vi.spyOn(TierPacer.prototype, 'release')

      // A keyframe sent at once and the next picture, written in the same moment, held a frame's length behind it when the session ends.
      writeTierFrame(stream, 'video', keyframeWithSets(sliceFrame(300, 0)))
      writeTierFrame(stream, 'video', sliceFrame(300, 33333))
      await vi.advanceTimersByTimeAsync(0)
      await until(() => from.received.video.length === 1)

      if (ending === 'reset') {
        management.handleFactoryReset()
      } else {
        await management.destroy()
      }

      await until(() => endedCalls(delegate) === 1)
      released.mockClear()
      await vi.advanceTimersByTimeAsync(1000)
      await settle()

      expect(released).not.toHaveBeenCalled()
      expect(stream.statistics().packets).toBe(1)
      expect(from.received.video).toHaveLength(1)
    })
  })

  describe('rtcp', () => {
    it('reads authenticated reports for liveness and keyframe requests, and drops a tampered and a replayed one', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const unprotect = vi.spyOn(SRTPContext.prototype, 'unprotectRTCP')
      const timeout = vi.spyOn(globalThis, 'setTimeout')
      // The hold's entry each keyframe request the session reads goes to.
      const requests = vi.spyOn(TierHold.prototype, 'answerKeyframeRequest')
      const { service } = harness()
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const answer = await streaming(service, connection, from)
      const reference = new ReferenceSRTP(CONTROLLER_KEYS.video)
      const arrived = async (count: number): Promise<void> => until(() => unprotect.mock.calls.length === count)
      const livenessWindows = (): number => timeout.mock.calls.filter(([, delay]) => delay === 25000).length

      sendDatagram(from, answer, 'video', reference.protectRTCP(Buffer.from(RECEIVER_REPORT, 'hex')))
      await arrived(1)

      expect(livenessWindows()).toBe(1)
      expect(requests).not.toHaveBeenCalled()

      const pictureLoss = reference.protectRTCP(Buffer.from(PICTURE_LOSS, 'hex'))
      sendDatagram(from, answer, 'video', pictureLoss)
      await arrived(2)
      sendDatagram(from, answer, 'video', reference.protectRTCP(Buffer.from(FULL_INTRA_REQUEST, 'hex')))
      await arrived(3)

      expect(requests).toHaveBeenCalledTimes(2)

      const tampered = reference.protectRTCP(Buffer.from(PICTURE_LOSS, 'hex'))
      tampered[10] ^= 0x01
      sendDatagram(from, answer, 'video', tampered)
      sendDatagram(from, answer, 'video', pictureLoss)
      await arrived(5)

      expect(requests).toHaveBeenCalledTimes(2)
      expect(livenessWindows()).toBe(1)

      // A picture loss indication that authenticates on the audio socket asks for nothing.
      sendDatagram(from, answer, 'audio', new ReferenceSRTP(CONTROLLER_KEYS.audio).protectRTCP(Buffer.from(PICTURE_LOSS, 'hex')))
      await arrived(6)

      expect(requests).toHaveBeenCalledTimes(2)
      expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
    })

    it('ends a session that never reports at the liveness window from its Start and not before, and one silent for the window after a report at the '
      + 'window from that report', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      })
      fakeTimeoutSignals()
      const { delegate, service } = harness()
      const from = await endpoint()
      const base = udpSockets()
      const reporting = buildEmitterConnection()
      const silent = buildEmitterConnection()
      const reported = await streaming(service, reporting, from)
      const quiet = await streaming(service, silent, from)
      const open: number[] = []
      // The sessions' one tier hands over pictures through each wait, which keeps its demand inside its silence bounds and leaves the liveness window
      // alone to end a session. Each span's end reads how many sessions hold their sockets, once those of a session ending at that moment have closed.
      const span = async (time: number, elapsed: number, remaining?: number): Promise<void> => {
        await keepStreaming([
          streamOf(delegate),
        ], time, { advance: advanceAsync, from: elapsed * 1000 })
        await released()

        if (remaining !== undefined) {
          await until(() => udpSockets() === base + 2 * remaining)
        }

        open.push((udpSockets() - base) / 2)
      }

      await span(10000, 0)
      await reports(from, reported)()
      await span(14999, 10000)
      await span(1, 24999, 1)
      await span(9999, 25000)
      await span(1, 34999, 0)

      expect(open).toEqual([2, 2, 1, 1, 0])
      expect(await end(service, silent, quiet.sessionIdentifier)).toBe(RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER)
      expect(await end(service, reporting, reported.sessionIdentifier)).toBe(RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER)
    })

    it('sends a video sender report at 2.5 seconds with its SSRC and counts, none for silent audio, and wraps the NTP seconds in 2036', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      })
      fakeTimeoutSignals()
      const { delegate, service } = harness()
      const from = await endpoint()
      const answer = await streaming(service, buildEmitterConnection(), from)
      const reports = (): Buffer[] => from.received.video.filter(datagram => datagram[1] === 200)

      // One keyframe of a 300-octet slice and its parameter sets, which goes as one aggregation packet.
      writeTierFrame(streamOf(delegate), 'video', keyframeWithSets(sliceFrame(300)))
      await vi.advanceTimersByTimeAsync(0)
      await until(() => from.received.video.length === 1)
      await vi.advanceTimersByTimeAsync(2499)
      await settle()

      expect(reports()).toEqual([])

      await vi.advanceTimersByTimeAsync(1)
      await until(() => reports().length === 1)

      const reference = new ReferenceSRTP(answer.videoSRTPParameters)
      const report = reference.unprotectRTCP(reports()[0])!

      expect(report).toHaveLength(28)
      expect(report.subarray(0, 4).toString('hex')).toBe('80c80006')
      expect(report.readUInt32BE(4)).toBe(answer.videoSSRC)
      expect(report.readUInt32BE(20)).toBe(1)
      expect(report.readUInt32BE(24)).toBe(setsAggregated(300))
      expect(from.received.audio).toEqual([])

      // The clock answers 2036 only while the next report's timer fires, because the test runner reads Date.now too.
      const in2036 = Date.UTC(2036, 1, 8)
      const now = vi.spyOn(Date, 'now').mockReturnValue(in2036)
      await vi.advanceTimersByTimeAsync(7000)
      now.mockRestore()
      await until(() => reports().length >= 2)

      expect(reference.unprotectRTCP(reports()[1])!.readUInt32BE(8)).toBe((Math.floor(in2036 / 1000) + 2208988800) % 0x100000000)
      expect(from.received.audio).toEqual([])
    })

    it('writes the video sender report\'s NTP fraction from the milliseconds past the clock\'s second', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      })
      fakeTimeoutSignals()
      const { delegate, service } = harness()
      const from = await endpoint()
      const answer = await streaming(service, buildEmitterConnection(), from)
      const reports = (): Buffer[] => from.received.video.filter(datagram => datagram[1] === 200)

      writeTierFrame(streamOf(delegate), 'video', keyframeWithSets(sliceFrame(300)))
      await vi.advanceTimersByTimeAsync(0)
      await until(() => from.received.video.length === 1)

      // The clock answers three milliseconds past a second only while the report's timer fires, because the test runner reads Date.now too.
      const now = vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2036, 1, 8) + 3)
      await vi.advanceTimersByTimeAsync(2500)
      now.mockRestore()
      await until(() => reports().length === 1)

      // Three milliseconds are three thousandths of the fraction word's 2^32, floored.
      expect(new ReferenceSRTP(answer.videoSRTPParameters).unprotectRTCP(reports()[0])!.readUInt32BE(12)).toBe(0x00C49BA5)
    })

    it('writes the video sender report\'s RTP timestamp as the last frame\'s, advanced by the time since its write at the clock\'s rate', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const { delegate, service } = harness()
      const from = await endpoint()
      const answer = await streaming(service, buildEmitterConnection(), from)
      const stream = streamOf(delegate)
      const reports = (): Buffer[] => from.received.video.filter(datagram => datagram[1] === 200)

      // The steady clock moves only as the row advances it: the frames are written 1460 and 1500 milliseconds into the session, a second before its first
      // report at 2.5 seconds.
      await vi.advanceTimersByTimeAsync(1460)
      writeTierFrame(stream, 'video', keyframeWithSets(sliceFrame(300, 0)))
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(40)
      writeTierFrame(stream, 'video', sliceFrame(300, 33333))
      await vi.advanceTimersByTimeAsync(0)
      await until(() => from.received.video.length === 2)
      await vi.advanceTimersByTimeAsync(1000)
      await until(() => reports().length === 1)

      const reference = new ReferenceSRTP(answer.videoSRTPParameters)
      const [first, last] = from.received.video.filter(datagram => datagram[1] !== 200).map(datagram => reference.unprotect(datagram)!.readUInt32BE(4))

      expect((last - first) >>> 0).toBe(3000)
      expect(reference.unprotectRTCP(reports()[0])!.readUInt32BE(16)).toBe((last + 1000 * 90) >>> 0)
    })

    it('advances a report\'s RTP timestamp by the steady time since the write when the time of day steps back an hour, stating that time\'s NTP time', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const { delegate, service } = harness()
      const from = await endpoint()
      const answer = await streaming(service, buildEmitterConnection(), from)
      const reports = (): Buffer[] => from.received.video.filter(datagram => datagram[1] === 200)

      await vi.advanceTimersByTimeAsync(1500)
      writeTierFrame(streamOf(delegate), 'video', keyframeWithSets(sliceFrame(300)))
      await vi.advanceTimersByTimeAsync(0)
      await until(() => from.received.video.length === 1)

      // The time of day stands an hour behind only while the report's timer fires, a second of the steady clock after the write, because the test runner
      // reads Date.now too.
      const stepped = Date.now() - 3600 * 1000
      const now = vi.spyOn(Date, 'now').mockReturnValue(stepped)
      await vi.advanceTimersByTimeAsync(1000)
      now.mockRestore()
      await until(() => reports().length === 1)

      const reference = new ReferenceSRTP(answer.videoSRTPParameters)
      const [placed] = unprotected(answer, from, 'video').map(packet => packet.readUInt32BE(4))
      const report = reference.unprotectRTCP(reports()[0])!

      expect(report.readUInt32BE(16)).toBe((placed + 1000 * 90) >>> 0)
      expect(report.readUInt32BE(8)).toBe((Math.floor(stepped / 1000) + 2208988800) % 0x100000000)
    })
  })

  describe('frame consumers', () => {
    it('hands a frame consumer beside a session every frame the session is sent, whole with its flags, timestamp and run, and no malformed one', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const { delegate, service, table } = harness()
      const from = await endpoint()
      const answer = await streaming(service, buildEmitterConnection(), from)
      const consumer = scriptedFrameConsumer()
      table.joinFrames(table.videoTiers.get(1)!, 'video', scriptedHolder(), consumer)
      const stream = streamOf(delegate)
      const keyframe: TierFrame = {
        ...sliceFrame(300, 0),
        keyframe: true,
      }
      // The run the discontinuity opens starts on a keyframe as the first run does.
      const frames = [
        keyframe,
        sliceFrame(300, 33333),
        {
          data: Buffer.from('0000000a0201', 'hex'),
          time: 66667,
        },
        {
          ...sliceFrame(300, 0, true),
          keyframe: true,
        },
      ]

      for (const frame of frames) {
        writeTierFrame(stream, 'video', frame)
      }

      // The discontinuity ends the run before the turn, which is why its frames leave at once with the run opened after it.
      await vi.advanceTimersByTimeAsync(0)
      await until(() => from.received.video.length === 3)

      const timestamps = unprotected(answer, from, 'video').map(packet => packet.readUInt32BE(4))

      expect(consumer.taken.map(({ frame }) => [frame.time, frame.keyframe === true])).toEqual([frames[0], frames[1], frames[3]].map(({ keyframe, time }) => [
        time,
        keyframe === true,
      ]))
      expect(consumer.taken.map(({ data }) => data.equals(sliceFrame(300).data))).toEqual([true, true, true])
      expect(consumer.taken.map(({ timestamp }) => timestamp >>> 0)).toEqual(timestamps)
      expect(consumer.taken.map(({ opensRun }) => opensRun)).toEqual([true, false, true])
      expect(stream.statistics()).toMatchObject({ packets: 3, drops: 1 })
    })

    it('raises a demand for a frame consumer alone, hands it frames and cuts none, and ends the demand once at its release', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const cut = vi.spyOn(FrameCutter.prototype, 'cut')
      const { delegate, table } = harness()
      const consumer = scriptedFrameConsumer()
      const hold = table.joinFrames(table.videoTiers.get(1)!, 'video', scriptedHolder(), consumer)

      expect(await hold.answer()).toBe('started')

      const stream = streamOf(delegate)
      writeTierFrame(stream, 'video', keyframeWithSets(sliceFrame(300, 0)))
      writeTierFrame(stream, 'video', sliceFrame(300, 33333))
      await vi.advanceTimersByTimeAsync(34)

      expect(consumer.taken).toHaveLength(2)
      expect(cut).not.toHaveBeenCalled()
      expect(stream.statistics()).toEqual({
        packets: 0,
        bytes: 0,
        drops: 0,
        consumers: 1,
      })

      hold.release()
      hold.release()
      await settle()

      expect(delegate.tierDemandStarted).toHaveBeenCalledOnce()
      expect(endedCalls(delegate)).toBe(1)
    })

    it('counts a session once for each medium it takes and a frame consumer once on one demand, three consumers', async () => {
      const { delegate, service, table } = harness()
      await streaming(service, buildEmitterConnection(), await endpoint())
      table.joinFrames(table.videoTiers.get(1)!, 'video', scriptedHolder(), scriptedFrameConsumer())

      expect(streamOf(delegate).statistics().consumers).toBe(3)
    })

    it('calls a frame consumer\'s route once and keeps the session beside it when the tier\'s stream fails', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      })
      fakeTimeoutSignals()
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { delegate, service, table } = harness()
      const connection = buildEmitterConnection()
      const answer = await streaming(service, connection, await endpoint())
      const holder = scriptedHolder()
      const hold = table.joinFrames(table.videoTiers.get(1)!, 'video', holder, scriptedFrameConsumer())

      streamOf(delegate).fail('The encoder crashed.')
      streamOf(delegate).fail('The encoder crashed again.')
      await settle()
      hold.release()

      expect(holder.tierFailed).toHaveBeenCalledOnce()
      expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
    })

    it('logs a frame consumer\'s throwing hand-over once and ends it through its route, the write throwing nothing and the next consumer taking the frame', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { delegate, table } = harness()
      const tier = table.videoTiers.get(1)!
      const throwingHolder = scriptedHolder()
      const throwing = table.joinFrames(tier, 'video', throwingHolder, {
        take: () => {
          throw new Error('The sealer failed.')
        },
      })
      const next = scriptedFrameConsumer()
      table.joinFrames(tier, 'video', scriptedHolder(), next)

      expect(await throwing.answer()).toBe('started')

      const stream = streamOf(delegate)

      expect(() => writeTierFrame(stream, 'video', keyframeWithSets(sliceFrame(300, 0)))).not.toThrow()
      expect(() => writeTierFrame(stream, 'video', sliceFrame(300, 33333))).not.toThrow()
      await vi.advanceTimersByTimeAsync(34)
      expect(error).toHaveBeenCalledOnce()
      expect(String(error.mock.calls[0][0])).toMatch(/^A frame consumer of the picture of the video tier 1 of the video sensor ".+" failed to take a frame, and it /)
      expect(throwingHolder.tierFailed).toHaveBeenCalledOnce()
      expect(next.taken).toHaveLength(2)
    })

    it('completes the walk past a frame consumer whose hand-over ends its own holder, and passes it over once its release has run', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const { delegate, table } = harness()
      const tier = table.videoTiers.get(1)!
      const after = [
        scriptedFrameConsumer(),
        scriptedFrameConsumer(),
      ]
      const ended = scriptedFrameConsumer()

      // The consumer's way out of its own hand-over is its holder's end, which releases its hold in a later turn.
      const ending: TierHold = table.joinFrames(tier, 'video', scriptedHolder(), {
        take: (frame, timestamp, opensRun) => {
          ended.take(frame, timestamp, opensRun)
          void Promise.resolve().then(() => ending.release())
        },
      })

      for (const consumer of after) {
        table.joinFrames(tier, 'video', scriptedHolder(), consumer)
      }

      expect(await ending.answer()).toBe('started')

      const stream = streamOf(delegate)
      writeTierFrame(stream, 'video', keyframeWithSets(sliceFrame(300, 0)))
      await vi.advanceTimersByTimeAsync(0)

      expect([
        ended.taken.length,
        ...after.map(({ taken }) => taken.length),
      ]).toEqual([1, 1, 1])

      await settle()
      writeTierFrame(stream, 'video', sliceFrame(300, 33333))
      await vi.advanceTimersByTimeAsync(34)

      expect([
        ended.taken.length,
        ...after.map(({ taken }) => taken.length),
      ]).toEqual([1, 2, 2])
    })

    it('hands a frame consumer joining a video tier another consumer streams none of the frames released before its join, counting in consumers from '
      + 'it', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const { delegate, table } = harness()
      const tier = table.videoTiers.get(1)!
      const streamer = scriptedFrameConsumer()
      const consumer = scriptedFrameConsumer()
      // A sound of the tier's stream at a time in microseconds.
      const sound = (time: number): WrittenFrame => ({
        data: Buffer.alloc(60, 0x78),
        time,
      })

      // Each consumer takes the tier's sound, which joins the live releases at once: its join alone decides what it is handed, where a consumer of the
      // picture opens from the keyframe the buffer keeps.
      expect(await table.joinFrames(tier, 'audio', scriptedHolder(), streamer).answer()).toBe('started')

      const stream = streamOf(delegate)
      writeTierFrame(stream, 'audio', sound(0))
      writeTierFrame(stream, 'audio', sound(33333))
      await vi.advanceTimersByTimeAsync(34)

      expect(stream.statistics().consumers).toBe(1)

      table.joinFrames(tier, 'audio', scriptedHolder(), consumer)

      expect(consumer.taken).toEqual([])
      expect(stream.statistics().consumers).toBe(2)

      writeTierFrame(stream, 'audio', sound(66667))
      await vi.advanceTimersByTimeAsync(34)

      expect(consumer.taken.map(({ frame }) => frame.time)).toEqual([66667])
      expect(streamer.taken.map(({ frame }) => frame.time)).toEqual([0, 33333, 66667])
    })

    it('hands a frame consumer carrying a member named send every frame through its join, and sends it no packet', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const { delegate, table } = harness()
      const send = vi.fn<(packet: Buffer, octets: number, now: number) => boolean>(() => true)
      const consumer = {
        ...scriptedFrameConsumer(),
        send,
      }

      expect(await table.joinFrames(table.videoTiers.get(1)!, 'video', scriptedHolder(), consumer).answer()).toBe('started')

      const stream = streamOf(delegate)
      writeTierFrame(stream, 'video', keyframeWithSets(sliceFrame(300, 0)))
      writeTierFrame(stream, 'video', sliceFrame(300, 33333))
      await vi.advanceTimersByTimeAsync(34)

      expect(consumer.taken.map(({ frame }) => frame.time)).toEqual([0, 33333])
      expect(send).not.toHaveBeenCalled()
      expect(stream.statistics()).toMatchObject({ packets: 0, consumers: 1 })
    })

    it('hands a frame consumer raising a demand the stream written inside its tierDemandStarted', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const { delegate, table } = harness()
      const tier = table.videoTiers.get(1)!
      const raiser = scriptedFrameConsumer()

      delegate.tierDemandStarted.mockImplementationOnce(async (stream) => {
        stream.write(tierStreamInitialization())
        stream.write(tierStreamFragment({
          picture: [
            keyframeSample(),
          ],
        }))
      })

      expect(await table.joinFrames(tier, 'video', scriptedHolder(), raiser).answer()).toBe('started')
      await vi.advanceTimersByTimeAsync(0)
      expect(raiser.taken.map(({ frame }) => frame.time)).toEqual([0])
    })
  })

  describe('frame timing', () => {
    it('times a first frame at one moment alike on two video tiers, each at its rate on the sensor\'s one clock, and a tier\'s sound two seconds after its '
      + 'picture two seconds of the sound\'s ticks later on the picture\'s run', async () => {
      // The row reads the steady clock through its own spies: the mock clock runs the pacer's timer alone, each turn at the moment the spy holds. Its
      // origin is a whole millisecond, which is why the sound's due moment stands exactly two seconds after its picture's: on a fractional origin that sum can round
      // up, which arms the pacer's timer a millisecond past the row's two-second step and leaves the sound unsent.
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      })
      fakeTimeoutSignals()
      const origin = Math.ceil(performance.now())
      const made = vi.spyOn(performance, 'now').mockReturnValue(origin)
      const { delegate, service } = harness()
      made.mockRestore()
      const firstEndpoint = await endpoint()
      const secondEndpoint = await endpoint()
      const first = await streaming(service, buildEmitterConnection(), firstEndpoint, 1)
      const second = await streaming(service, buildEmitterConnection(), secondEndpoint, 2)

      // Each tier's first frame, its keyframe, arrives a second after the management was made.
      const now = vi.spyOn(performance, 'now').mockReturnValue(origin + 1000)
      writeTierFrame(streamOf(delegate, 1), 'video', keyframeWithSets(sliceFrame(300, 5000000)))
      writeTierFrame(streamOf(delegate, 2), 'video', keyframeWithSets(sliceFrame(200, 9000000)))
      writeTierFrame(streamOf(delegate), 'audio', {
        data: Buffer.alloc(80, 0x78),
        time: 7000000,
      })
      await vi.advanceTimersByTimeAsync(0)

      // The sound, in a fragment of its own, falls due on its picture's schedule two seconds after that picture, and the steady clock stands half a second
      // past that as the pacer releases it: its release stands apart from its presentation's distance and only one run places it two seconds on.
      now.mockReturnValue(origin + 3500)
      await vi.advanceTimersByTimeAsync(2000)
      now.mockRestore()
      await until(() => firstEndpoint.received.video.length === 1 && secondEndpoint.received.video.length === 1 && firstEndpoint.received.audio.length === 1)

      const [videoOne] = unprotected(first, firstEndpoint, 'video').map(packet => packet.readUInt32BE(4))
      const [videoTwo] = unprotected(second, secondEndpoint, 'video').map(packet => packet.readUInt32BE(4))
      const [audio] = unprotected(first, firstEndpoint, 'audio').map(packet => packet.readUInt32BE(4))

      // Tier 1's picture opens its demand's one run, and the sound written in the same moment and timed two seconds after it stands two seconds of its
      // ticks after that moment.
      expect(videoTwo).toBe(videoOne)
      expect((videoOne - 90000) >>> 0).toBe((audio - 48000 - 2 * 48000) >>> 0)
    })

    it('places a frame written after a malformed one at its own moment, which the malformed frame never moved', async () => {
      // The row reads the steady clock through its own spies: the mock clock runs the pacer's timer alone, each turn at the moment the spy holds. The
      // clock's origin is held at a whole millisecond as the table is made, and each moment the row compares stands whole milliseconds after it, which
      // puts no timestamp on a half tick, where the timestamps the row compares could round apart and miss their distance by one.
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      })
      fakeTimeoutSignals()
      const origin = Math.ceil(performance.now())
      const made = vi.spyOn(performance, 'now').mockReturnValue(origin)
      const { delegate, service } = harness()
      made.mockRestore()
      const from = await endpoint()
      const answer = await streaming(service, buildEmitterConnection(), from)
      const stream = streamOf(delegate)
      const moment = origin + 1000

      // A frame placed at its own moment, three seconds in, stands seventeen seconds of ticks before a discontinuity placed at twenty seconds in. Had the
      // malformed frame at time zero opened the run, the frame timed ten seconds would stand ten seconds in, and the two only ten seconds of ticks apart.
      const now = vi.spyOn(performance, 'now').mockReturnValue(moment)
      writeTierFrame(stream, 'video', {
        data: Buffer.from('0000000a0201', 'hex'),
        time: 0,
      })
      now.mockReturnValue(moment + 3000)
      writeTierFrame(stream, 'video', keyframeWithSets(sliceFrame(300, 10000000)))
      await vi.advanceTimersByTimeAsync(0)
      now.mockReturnValue(moment + 20000)
      writeTierFrame(stream, 'video', keyframeWithSets(sliceFrame(300, 10000000, true)))
      await vi.advanceTimersByTimeAsync(0)
      now.mockRestore()
      await until(() => from.received.video.length === 2)

      const [placed, reopened] = unprotected(answer, from, 'video').map(packet => packet.readUInt32BE(4))

      expect((reopened - placed) >>> 0).toBe(17000 * 90)
      expect(stream.statistics().drops).toBe(1)
    })

    it('keeps a frame in its run when the time of day steps back an hour before it, and opens a later discontinuity at its steady moment\'s timestamp', async () => {
      // The row reads the steady clock through its own spies: the mock clock runs the pacer's timer alone, each turn at the moment the spy holds. The
      // clock's origin is held at a whole millisecond as the table is made, and each moment the row compares stands whole milliseconds after it, which
      // puts no timestamp on a half tick, where the timestamps the row compares could round apart and miss their distance by one.
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      })
      fakeTimeoutSignals()
      const origin = Math.ceil(performance.now())
      const made = vi.spyOn(performance, 'now').mockReturnValue(origin)
      const { delegate, service } = harness()
      made.mockRestore()
      const from = await endpoint()
      const answer = await streaming(service, buildEmitterConnection(), from)
      const stream = streamOf(delegate)
      const steady = origin + 1000
      const day = Date.now()

      // The clocks answer each write's moments only while it runs, because the test runner reads each clock: the time of day steps back an hour between the first
      // two writes, while the steady clock moves forty milliseconds, and the discontinuity comes five seconds of the steady clock after that.
      const now = vi.spyOn(performance, 'now').mockReturnValue(steady)
      const time = vi.spyOn(Date, 'now').mockReturnValue(day)
      writeTierFrame(stream, 'video', keyframeWithSets(sliceFrame(300, 0)))
      await vi.advanceTimersByTimeAsync(0)
      now.mockReturnValue(steady + 40)
      time.mockReturnValue(day - 3600 * 1000)
      writeTierFrame(stream, 'video', sliceFrame(300, 33333))
      await vi.advanceTimersByTimeAsync(0)
      now.mockReturnValue(steady + 5040)
      writeTierFrame(stream, 'video', keyframeWithSets(sliceFrame(300, 0, true)))
      await vi.advanceTimersByTimeAsync(0)
      now.mockRestore()
      time.mockRestore()
      await until(() => from.received.video.length === 3)

      const [first, second, reopened] = unprotected(answer, from, 'video').map(packet => packet.readUInt32BE(4))

      expect((second - first) >>> 0).toBe(3000)
      expect((reopened - first) >>> 0).toBe(5040 * 90)
    })

    it('keeps one run for sixty frames of a 30 fps source written in one turn, each frame\'s packet 3000 ticks after the one before, warning nothing', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const createSocket = vi.spyOn(dgram, 'createSocket')
      const { delegate, service } = harness()
      const from = await endpoint()
      const answer = await streaming(service, buildEmitterConnection(), from)
      const held = holdSends(accessorySockets(createSocket).video)
      const stream = streamOf(delegate)

      // Each frame stands 33,333 or 33,334 microseconds after the one before, as a source's clock rounds a thirtieth of a second, and the last nearly two
      // seconds after the first, a keyframe.
      for (let frame = 0; frame < 60; frame++) {
        const picture = sliceFrame(300, Math.round(frame * 1000000 / 30))

        writeTierFrame(stream, 'video', (frame === 0)
          ? keyframeWithSets(picture)
          : picture)
      }

      await vi.advanceTimersByTimeAsync(1967)

      const reference = new ReferenceSRTP(answer.videoSRTPParameters)
      const timestamps = held.map(send => reference.unprotect(send.sent)!.readUInt32BE(4))

      expect(complete(held)).toBe(60)
      expect(timestamps.slice(1).map((timestamp, index) => (timestamp - timestamps[index]) >>> 0)).toEqual(timestamps.slice(1).map(() => 3000))
      expect(warn).not.toHaveBeenCalled()
    })
  })

  describe('keyframe parameter sets', () => {
    // A keyframe of the parameter sets whose types it is given, each a synthetic unit opening with its type's NAL unit header, and an IDR picture slice.
    function keyframeOf(types: readonly number[], time = 0): TierFrame {
      return {
        data: tierFrameData([
          ...types.map(type => nalUnit(Buffer.from([type << 1, 0x01]), 12)),
          nalUnit(Buffer.from([0x26, 0x01]), 300),
        ]),
        keyframe: true,
        time,
      }
    }

    // The RTP payloads a cutter at the default packet size makes of a frame, as hex.
    function payloadsOf(frame: TierFrame): string[] {
      const cutter = new FrameCutter('video', Buffer.alloc(CUT))
      const payloads: string[] = []

      cutter.cut(frame.data, 0, true)

      for (let packet = cutter.next(); packet !== undefined; packet = cutter.next()) {
        payloads.push(packet.subarray(12).toString('hex'))
      }

      return payloads
    }

    const sentence = `The stream of the video tier 1 of the video sensor "${SENSOR_UUID.toLowerCase()}" carries a keyframe without its video, sequence and `
      + 'picture parameter sets, in its sample or its initialization segment, which a viewer needs to decode it, and the keyframe is sent as it stands.'

    it('sends a session and hands a frame consumer a keyframe without its sequence parameter set as written, warning once for the demand', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { delegate, service, table } = harness()
      const from = await endpoint()
      const answer = await streaming(service, buildEmitterConnection(), from)
      const consumer = scriptedFrameConsumer()
      table.joinFrames(table.videoTiers.get(1)!, 'video', scriptedHolder(), consumer)
      const stream = streamOf(delegate)
      const lacking = keyframeOf([32, 34])

      writeTierFrame(stream, 'video', lacking)
      await vi.advanceTimersByTimeAsync(0)

      expect(warn.mock.calls).toEqual([
        [sentence],
      ])

      writeTierFrame(stream, 'video', keyframeOf([32, 34], 33333))
      await vi.advanceTimersByTimeAsync(34)
      await until(() => from.received.video.length === 2 * payloadsOf(lacking).length)

      expect(unprotected(answer, from, 'video').map(packet => packet.subarray(12).toString('hex'))).toEqual([
        ...payloadsOf(lacking),
        ...payloadsOf(lacking),
      ])
      expect(consumer.taken.map(({ data }) => data.equals(lacking.data))).toEqual([true, true])
      expect(warn).toHaveBeenCalledOnce()
    })

    it('warns nothing for a keyframe carrying all three sets, a frame not marked a keyframe or an audio frame', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { delegate, table } = harness()

      expect(await table.joinFrames(table.videoTiers.get(1)!, 'video', scriptedHolder(), scriptedFrameConsumer()).answer()).toBe('started')
      expect(await table.joinFrames(table.videoTiers.get(1)!, 'audio', scriptedHolder(), scriptedFrameConsumer()).answer()).toBe('started')

      writeTierFrame(streamOf(delegate), 'video', keyframeOf([32, 33, 34]))
      writeTierFrame(streamOf(delegate), 'video', {
        ...keyframeOf([], 33333),
        keyframe: false,
      })
      writeTierFrame(streamOf(delegate), 'audio', {
        data: Buffer.from([0xFC, 0x01]),
        keyframe: true,
        time: 0,
      })
      await vi.advanceTimersByTimeAsync(34)

      expect(warn).not.toHaveBeenCalled()
    })

    it('reads a stream\'s keyframe with the parameter sets its initialization segment carries, sending them in it and warning nothing, and warns once for '
      + 'a keyframe whose segment and sample hold none', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { delegate, table } = harness()
      const sets = [32, 33, 34].map(type => nalUnit(Buffer.from([type << 1, 0x01]), 12))
      const slice = nalUnit(Buffer.from([0x26, 0x01]), 300)
      const consumers = [1, 2].map(() => scriptedFrameConsumer())

      for (const [index, consumer] of consumers.entries()) {
        expect(await table.joinFrames(table.videoTiers.get(index + 1)!, 'video', scriptedHolder(), consumer).answer()).toBe('started')
      }

      for (const [tierId, parameterSets] of [
        [1, sets],
        [2, []],
      ] as const) {
        streamOf(delegate, tierId).write(tierStreamInitialization({ parameterSets }))
        streamOf(delegate, tierId).write(tierStreamFragment({
          picture: [
            pictureSample(tierFrameData([slice]), true),
          ],
        }))
      }

      await vi.advanceTimersByTimeAsync(0)

      expect(consumers.map(({ taken }) => taken.map(({ data }) => data.toString('hex')))).toEqual([
        [
          tierFrameData([...sets, slice]).toString('hex'),
        ],
        [
          tierFrameData([slice]).toString('hex'),
        ],
      ])
      expect(warn.mock.calls).toEqual([
        [
          sentence.replace('video tier 1', 'video tier 2'),
        ],
      ])
    })

    it('sends a session each parameter set once in the packets of a keyframe that holds them over a stream whose initialization segment carries them too, '
      + 'and hands a frame consumer the keyframe as its sample holds it', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { delegate, service, table } = harness()
      const from = await endpoint()
      const answer = await streaming(service, buildEmitterConnection(), from)
      const consumer = scriptedFrameConsumer()
      table.joinFrames(table.videoTiers.get(1)!, 'video', scriptedHolder(), consumer)
      const stream = streamOf(delegate)
      const holding = keyframeOf([32, 33, 34])

      stream.write(tierStreamInitialization({
        parameterSets: [32, 33, 34].map(type => nalUnit(Buffer.from([type << 1, 0x01]), 12)),
      }))
      stream.write(tierStreamFragment({
        picture: [
          pictureSample(holding.data, true),
        ],
      }))
      await vi.advanceTimersByTimeAsync(0)
      await until(() => from.received.video.length === payloadsOf(holding).length)

      expect(unprotected(answer, from, 'video').map(packet => packet.subarray(12).toString('hex'))).toEqual(payloadsOf(holding))
      expect(consumer.taken.map(({ data }) => data.toString('hex'))).toEqual([
        holding.data.toString('hex'),
      ])
      expect(warn).not.toHaveBeenCalled()
    })

    it('warns again for the first such keyframe of a new demand of the tier', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { delegate, table } = harness()
      const tier = table.videoTiers.get(1)!
      const first = table.joinFrames(tier, 'video', scriptedHolder(), scriptedFrameConsumer())

      expect(await first.answer()).toBe('started')

      writeTierFrame(streamOf(delegate), 'video', keyframeOf([33, 34]))
      writeTierFrame(streamOf(delegate), 'video', keyframeOf([33, 34], 33333))
      await vi.advanceTimersByTimeAsync(34)
      first.release()
      await settle()

      expect(await table.joinFrames(tier, 'video', scriptedHolder(), scriptedFrameConsumer()).answer()).toBe('started')

      writeTierFrame(streamOf(delegate), 'video', keyframeOf([33, 34]))
      await vi.advanceTimersByTimeAsync(0)

      expect(delegate.tierDemandStarted).toHaveBeenCalledTimes(2)
      expect(warn.mock.calls).toEqual([
        [sentence],
        [sentence],
      ])
    })
  })

  describe('talkback', () => {
    it('writes each authenticated talkback packet whole to one sink, each in its own datagram\'s buffer with the tag behind it, and ends the sink at End', async () => {
      const { delegate, service } = harness()
      const { packets, release, start: startSink } = keepingSink()
      delegate.talkbackStarted.mockImplementation(startSink)
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const answer = await streaming(service, connection, from)
      const reference = new ReferenceSRTP(CONTROLLER_KEYS.audio)
      // The first packet carries the marker bit above its payload type, as a talkspurt's first packet does.
      const plain = [
        talkbackPacket(1, { payloadType: 0x80 | 110 }),
        talkbackPacket(2),
        talkbackPacket(3),
      ]
      const sent = plain.map(packet => reference.protect(packet))

      // Each packet goes through the controller's socket, and each kept buffer is the one Node handed the session for its datagram.
      for (const [index, datagram] of sent.entries()) {
        sendDatagram(from, answer, 'audio', datagram)
        await until(() => packets.length === index + 1)
      }

      expect(delegate.talkbackStarted.mock.calls.map(([talker]) => talker.sensorUUID)).toEqual([
        SENSOR_UUID.toLowerCase(),
      ])
      expect(packets).toEqual(plain)
      expect(new Set(packets.map(packet => packet.buffer)).size).toBe(packets.length)

      for (const [index, packet] of packets.entries()) {
        expect(packet.byteOffset).toBe(0)
        expect(Buffer.from(packet.buffer, packet.length)).toEqual(sent[index].subarray(packet.length))
      }

      expect(release).not.toHaveBeenCalled()
      expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
      expect(release).toHaveBeenCalledOnce()
    })

    it('drops talkback before Start, tampered, of another SSRC or payload type, too short, on the video socket or replayed, logging a refusal once', async () => {
      const createSocket = vi.spyOn(dgram, 'createSocket')
      const { delegate, service } = harness()
      const { sink, packets } = keepingSink()
      delegate.talkbackStarted.mockReturnValue(sink)
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const identifier = crypto.randomUUID()
      await prepare(service, connection, from, identifier)
      const { video, audio } = accessorySockets(createSocket)
      const reference = new ReferenceSRTP(CONTROLLER_KEYS.audio)
      const videoReference = new ReferenceSRTP(CONTROLLER_KEYS.video)

      audio.emit('message', reference.protect(talkbackPacket(1)))

      expect(await start(service, connection, identifier)).toBe(RTPStreamingStatus.SUCCESS)

      const tampered = reference.protect(talkbackPacket(2))
      tampered[20] ^= 0x01
      const otherSSRC = reference.protect(talkbackPacket(3, { ssrc: 0x55667788 }))
      const otherPayloadType = reference.protect(talkbackPacket(4, { payloadType: 111 }))
      const short = Buffer.from([0x80, 110, 0, 5])
      const videoUnderVideoKey = videoReference.protect(talkbackPacket(6))
      const videoUnderAudioKey = reference.protect(talkbackPacket(7))
      const accepted = reference.protect(talkbackPacket(8))
      // The replay is taken before the accepted packet is handed over, because the session unprotects that packet in its own buffer.
      const replay = Buffer.from(accepted)
      const lines = captureDebug('HAP-NodeJS:Camera:MultiTier')

      audio.emit('message', tampered)
      audio.emit('message', otherSSRC)
      audio.emit('message', otherPayloadType)
      audio.emit('message', short)
      video.emit('message', videoUnderVideoKey)
      video.emit('message', videoUnderAudioKey)
      audio.emit('message', accepted)
      audio.emit('message', replay)

      expect(await end(service, connection, identifier)).toBe(RTPStreamingStatus.SUCCESS)
      expect(packets).toEqual([
        talkbackPacket(8),
      ])
      expect(delegate.talkbackStarted).toHaveBeenCalledOnce()
      expect(lines.filter(line => line.includes('drops a talkback datagram'))).toHaveLength(1)
      expect(lines.filter(line => line.includes('dropped 1 more talkback datagram'))).toHaveLength(1)
    })

    it('unprotects and drops talkback while the camera\'s Speaker is muted, starting no sink and keeping a started one, writes a packet first seen '
      + 'unmuted, and refuses one that arrived muted and arrives again as a replay', async () => {
      let muted = true
      const unprotect = vi.spyOn(SRTPContext.prototype, 'unprotect')
      const createSocket = vi.spyOn(dgram, 'createSocket')
      const { delegate, service } = harness({
        speakerMuted: () => muted,
      })
      const { packets, release, start: startSink } = keepingSink()
      delegate.talkbackStarted.mockImplementation(startSink)
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const answer = await streaming(service, connection, from)
      const { audio } = accessorySockets(createSocket)
      const reference = new ReferenceSRTP(CONTROLLER_KEYS.audio)
      const sent = [1, 2, 3].map(sequence => reference.protect(talkbackPacket(sequence)))
      const tampered = reference.protect(talkbackPacket(4))
      const lines = captureDebug('HAP-NodeJS:Camera:MultiTier')

      tampered[20] ^= 0x01
      unprotect.mockClear()

      // Each datagram is handed over as a copy, since the session unprotects one it reads in its own buffer. A packet that arrived muted can arrive again.
      audio.emit('message', Buffer.from(sent[0]))

      expect([delegate.talkbackStarted.mock.calls.length, unprotect.mock.calls.length]).toEqual([0, 1])

      audio.emit('message', tampered)

      expect(lines.filter(line => line.includes('drops a talkback datagram'))).toHaveLength(1)

      muted = false
      audio.emit('message', Buffer.from(sent[0]))
      audio.emit('message', Buffer.from(sent[1]))
      muted = true
      audio.emit('message', Buffer.from(sent[2]))

      expect(packets).toEqual([
        talkbackPacket(2),
      ])
      expect(release).not.toHaveBeenCalled()
      expect(delegate.talkbackStarted).toHaveBeenCalledOnce()
      expect(unprotect).toHaveBeenCalledTimes(5)
      expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
      expect(release).toHaveBeenCalledOnce()
      expect(lines.filter(line => line.includes('drops a talkback datagram'))).toHaveLength(1)
      expect(lines.filter(line => line.includes('dropped 1 more talkback datagram'))).toHaveLength(1)
    })

    it('follows the controller\'s SRTP index through a mute of more than half the sequence range, writing each packet after it in order to the sink the '
      + 'first packet started', async () => {
      let muted = false
      const createSocket = vi.spyOn(dgram, 'createSocket')
      const { delegate, service } = harness({
        speakerMuted: () => muted,
      })
      const { packets, start: startSink } = keepingSink()
      delegate.talkbackStarted.mockImplementation(startSink)
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const answer = await streaming(service, connection, from)
      const { audio } = accessorySockets(createSocket)
      const reference = new ReferenceSRTP(CONTROLLER_KEYS.audio)
      // One packet past half the sequence range, which an index estimate from the first packet cannot bridge. A session that read none of the muted
      // packets would read the next one under the wrong rollover counter.
      const mutedPackets = 0x8000 + 1
      const unmuted = [2, 3, 4].map(offset => mutedPackets + offset)

      audio.emit('message', reference.protect(talkbackPacket(1)))
      muted = true

      for (let sequence = 2; sequence < 2 + mutedPackets; sequence++) {
        audio.emit('message', reference.protect(talkbackPacket(sequence)))
      }

      muted = false

      for (const sequence of unmuted) {
        audio.emit('message', reference.protect(talkbackPacket(sequence)))
      }

      expect(packets).toEqual([1, ...unmuted].map(sequence => talkbackPacket(sequence)))
      expect(delegate.talkbackStarted).toHaveBeenCalledOnce()
      expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
    })

    it('declines talkback for a delegate without talkbackStarted, one that answers undefined and one that throws, unprotecting and asking once', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const unprotect = vi.spyOn(SRTPContext.prototype, 'unprotect')
      const createSocket = vi.spyOn(dgram, 'createSocket')
      const { tierDemandStarted } = scriptedTierDelegate()
      const answering = scriptedTierDelegate()
      const throwing = scriptedTierDelegate()
      throwing.talkbackStarted.mockImplementation(() => {
        throw new Error('The decoder would not start.')
      })

      const delegates: MultiTierStreamingDelegate[] = [
        { tierDemandStarted },
        answering,
        throwing,
      ]

      for (const delegate of delegates) {
        const { service } = harness({ delegate })
        const from = await endpoint()
        const connection = buildEmitterConnection()
        const answer = await streaming(service, connection, from)
        const { audio } = accessorySockets(createSocket)
        const reference = new ReferenceSRTP(CONTROLLER_KEYS.audio)
        unprotect.mockClear()

        audio.emit('message', reference.protect(talkbackPacket(1)))
        audio.emit('message', reference.protect(talkbackPacket(2)))

        expect(unprotect).toHaveBeenCalledOnce()
        expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
      }

      expect([answering.talkbackStarted.mock.calls.length, throwing.talkbackStarted.mock.calls.length]).toEqual([1, 1])
      expect(error.mock.calls.filter(([line]) => String(line).startsWith('MultiTierStreamingDelegate failed to start talkback: '))).toHaveLength(1)
    })

    it('writes synchronously to a sink whose write and whose talker\'s cleanup throw, logging the first failed write, the disposal and a count of the rest, '
      + 'and answers End', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const createSocket = vi.spyOn(dgram, 'createSocket')
      const { delegate, service } = harness()
      // The sink is a decoder class's instance, registered on its talker as it is answered, and its throwing disposal is the talker's cleanup.
      const sink = {
        [Symbol.dispose]: vi.fn<() => void>(() => {
          throw new Error('The decoder would not close.')
        }),
        write: vi.fn<TalkbackSink['write']>(() => {
          throw new Error('The decoder is full.')
        }),
      }
      delegate.talkbackStarted.mockImplementation(talker => talker.use(sink))
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const answer = await streaming(service, connection, from)
      const { audio } = accessorySockets(createSocket)
      const reference = new ReferenceSRTP(CONTROLLER_KEYS.audio)

      for (const sequence of [1, 2, 3]) {
        expect(() => audio.emit('message', reference.protect(talkbackPacket(sequence)))).not.toThrow()
        expect(sink.write).toHaveBeenCalledTimes(sequence)
      }

      expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
      expect(sink[Symbol.dispose]).toHaveBeenCalledOnce()
      expect(error.mock.calls.map(([line]) => String(line).split(':')[0])).toEqual([
        'TalkbackSink failed to write a packet',
        `MultiTierStreamingDelegate failed to end the talkback of multi-tier session ${answer.sessionIdentifier}`,
        `TalkbackSink failed 2 more writes before multi-tier session ${answer.sessionIdentifier} ended.`,
      ])
    })

    it('ends a sink once, after its last write, at End, at its connection\'s close and at destroy, and writes it nothing after', async () => {
      const createSocket = vi.spyOn(dgram, 'createSocket')
      const { delegate, management, service } = harness()
      const sinks: KeepingSink[] = []
      delegate.talkbackStarted.mockImplementation((talker) => {
        const kept = keepingSink()
        sinks.push(kept)

        return kept.start(talker)
      })
      const from = await endpoint()
      const ending = buildEmitterConnection()
      const closing = buildEmitterConnection()
      const destroyed = buildEmitterConnection()
      const sessions: { answer: Prepared, talk: (sequence: number) => boolean }[] = []

      for (const connection of [ending, closing, destroyed]) {
        const answer = await streaming(service, connection, from)
        const { audio } = accessorySockets(createSocket)
        const reference = new ReferenceSRTP(CONTROLLER_KEYS.audio)
        const talk = (sequence: number): boolean => audio.emit('message', reference.protect(talkbackPacket(sequence)))

        talk(1)
        talk(2)
        sessions.push({ answer, talk })
      }

      expect(await end(service, ending, sessions[0].answer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
      closing.emit('closed')
      await settle()
      await management.destroy()

      for (const [index, { release, sink }] of sinks.entries()) {
        sessions[index].talk(3)

        expect(sink.write).toHaveBeenCalledTimes(2)
        expect(release).toHaveBeenCalledOnce()
        expect(release.mock.invocationCallOrder[0]).toBeGreaterThan(Math.max(...sink.write.mock.invocationCallOrder))
      }

      expect(sinks).toHaveLength(sessions.length)
    })

    it('gives each streaming session a sink of its own, written only its own controller\'s talkback', async () => {
      const createSocket = vi.spyOn(dgram, 'createSocket')
      const { delegate, service } = harness()
      const sinks: KeepingSink[] = []
      delegate.talkbackStarted.mockImplementation(() => {
        const kept = keepingSink()
        sinks.push(kept)

        return kept.sink
      })
      const from = await endpoint()
      const first = await streaming(service, buildEmitterConnection(), from)
      const firstSockets = accessorySockets(createSocket)
      const second = await streaming(service, buildEmitterConnection(), from)
      const secondSockets = accessorySockets(createSocket)
      const firstReference = new ReferenceSRTP(CONTROLLER_KEYS.audio)
      const secondReference = new ReferenceSRTP(CONTROLLER_KEYS.audio)

      firstSockets.audio.emit('message', firstReference.protect(talkbackPacket(1)))
      secondSockets.audio.emit('message', secondReference.protect(talkbackPacket(10)))
      firstSockets.audio.emit('message', firstReference.protect(talkbackPacket(2)))

      expect(first.sessionIdentifier).not.toBe(second.sessionIdentifier)
      expect(delegate.talkbackStarted).toHaveBeenCalledTimes(2)
      expect(sinks.map(({ packets }) => packets)).toEqual([
        [
          talkbackPacket(1),
          talkbackPacket(2),
        ],
        [
          talkbackPacket(10),
        ],
      ])
    })

    it('restarts no liveness window with talkback: a session silent in RTCP after one report ends at the window from that report and one that only talks '
      + 'at the window from its Start', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      })
      fakeTimeoutSignals()
      const createSocket = vi.spyOn(dgram, 'createSocket')
      const { delegate, service } = harness()
      const sinks: KeepingSink[] = []
      delegate.talkbackStarted.mockImplementation((talker) => {
        const kept = keepingSink()
        sinks.push(kept)

        return kept.start(talker)
      })
      const from = await endpoint()
      const reporting = buildEmitterConnection()
      const talking = buildEmitterConnection()
      const reported = await streaming(service, reporting, from)
      const reportedSockets = accessorySockets(createSocket)
      const talked = await streaming(service, talking, from)
      const talkedSockets = accessorySockets(createSocket)
      const reportedReference = new ReferenceSRTP(CONTROLLER_KEYS.audio)
      const talkedReference = new ReferenceSRTP(CONTROLLER_KEYS.audio)

      // The sessions' one tier hands over pictures through each wait, which keeps its demand inside its silence bounds and leaves the liveness window
      // alone to end a session. One session reports at 10 seconds, and each talks at 20.
      await keepStreaming([
        streamOf(delegate),
      ], 10000, { advance: advanceAsync })
      reportedSockets.audio.emit('message', reportedReference.protectRTCP(Buffer.from(RECEIVER_REPORT, 'hex')))
      await keepStreaming([
        streamOf(delegate),
      ], 10000, { advance: advanceAsync, from: 10000000 })
      reportedSockets.audio.emit('message', reportedReference.protect(talkbackPacket(1)))
      talkedSockets.audio.emit('message', talkedReference.protect(talkbackPacket(1)))
      await keepStreaming([
        streamOf(delegate),
      ], 5000, { advance: advanceAsync, from: 20000000 })

      expect(await end(service, talking, talked.sessionIdentifier)).toBe(RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER)

      await keepStreaming([
        streamOf(delegate),
      ], 10000, { advance: advanceAsync, from: 25000000 })

      expect(await end(service, reporting, reported.sessionIdentifier)).toBe(RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER)
      expect(sinks).toHaveLength(2)
      expect(sinks.map(({ release }) => release.mock.calls.length)).toEqual([1, 1])
    })

    it('starts no talkback in an exit, ends at once a sink whose delegate ended the session, and keeps the session and its sink through a write that '
      + 'fails its stream', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      })
      fakeTimeoutSignals()
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const unprotect = vi.spyOn(SRTPContext.prototype, 'unprotect')
      const createSocket = vi.spyOn(dgram, 'createSocket')
      const { delegate, management, service } = harness()
      const from = await endpoint()

      // A datagram emitted in the turn the session's exit begins, while its listeners still stand.
      const exiting = await streaming(service, buildEmitterConnection(), from)
      const exitingSockets = accessorySockets(createSocket)
      const exited = management.endSession(exiting.sessionIdentifier)
      exitingSockets.audio.emit('message', new ReferenceSRTP(CONTROLLER_KEYS.audio).protect(talkbackPacket(1)))
      await exited

      expect(unprotect).not.toHaveBeenCalled()
      expect(delegate.talkbackStarted).not.toHaveBeenCalled()

      // A delegate whose call ends the session before it answers a sink.
      const ended = await streaming(service, buildEmitterConnection(), from)
      const endedSockets = accessorySockets(createSocket)
      const endedSink = keepingSink()
      delegate.talkbackStarted.mockImplementationOnce((talker) => {
        void management.endSession(ended.sessionIdentifier)

        return endedSink.start(talker)
      })

      expect(() => endedSockets.audio.emit('message', new ReferenceSRTP(CONTROLLER_KEYS.audio).protect(talkbackPacket(1)))).not.toThrow()
      expect(endedSink.release).toHaveBeenCalledOnce()
      expect(endedSink.sink.write).not.toHaveBeenCalled()

      // A sink whose write fails its tier's stream, which loses the tier and ends no session: nothing is released inside that write.
      const failingConnection = buildEmitterConnection()
      const failing = await streaming(service, failingConnection, from)
      const failingSockets = accessorySockets(createSocket)
      const reference = new ReferenceSRTP(CONTROLLER_KEYS.audio)
      const calls: string[] = []
      const failingSink = {
        write: vi.fn<TalkbackSink['write']>(() => {
          calls.push('write')
          streamOf(delegate).fail('The decoder failed.')
          calls.push('write returns')
        }),
      }
      delegate.talkbackStarted.mockImplementationOnce((talker) => {
        talker.defer(() => calls.push('release'))

        return failingSink
      })

      failingSockets.audio.emit('message', reference.protect(talkbackPacket(1)))
      failingSockets.audio.emit('message', reference.protect(talkbackPacket(2)))
      await settle()

      const written = [...calls]

      expect(await end(service, failingConnection, failing.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
      expect([
        written,
        calls.slice(written.length),
      ]).toEqual([
        [
          'write',
          'write returns',
          'write',
          'write returns',
        ],
        ['release'],
      ])
    })

    it('counts each rejection of an async write as a failed write, logging the first and a count of the rest, and answers End with none left unhandled', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const createSocket = vi.spyOn(dgram, 'createSocket')
      const { delegate, service } = harness()
      let writes = 0
      // A plain async write rather than a mock, because a mock's own tracking of the promise it returns would handle the rejection the session must handle.
      const sink: TalkbackSink = {
        write: async () => {
          writes++
          throw new Error('The decoder is full.')
        },
      }
      delegate.talkbackStarted.mockReturnValue(sink)
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const answer = await streaming(service, connection, from)
      const { audio } = accessorySockets(createSocket)
      const reference = new ReferenceSRTP(CONTROLLER_KEYS.audio)
      // The listener collects each rejection no handler takes during the row, any of which would end a Homebridge process.
      const unhandled: unknown[] = []
      const collect = (reason: unknown): void => {
        unhandled.push(reason)
      }

      process.on('unhandledRejection', collect)

      try {
        audio.emit('message', reference.protect(talkbackPacket(1)))
        audio.emit('message', reference.protect(talkbackPacket(2)))
        await settle()

        expect(writes).toBe(2)
        expect(error.mock.calls.map(([line]) => String(line).split(':')[0])).toEqual(['TalkbackSink failed to write a packet'])
        expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
        await settle()
      } finally {
        process.off('unhandledRejection', collect)
      }

      expect(error.mock.calls.map(([line]) => String(line).split(':')[0])).toEqual([
        'TalkbackSink failed to write a packet',
        `TalkbackSink failed 1 more write before multi-tier session ${answer.sessionIdentifier} ended.`,
      ])
      expect(unhandled).toEqual([])
    })

    it('declines an answer whose then cannot be read, throwing nothing from the socket, logging one line and neither asking again nor writing it', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const createSocket = vi.spyOn(dgram, 'createSocket')
      const { sink, packets } = keepingSink()
      const { delegate, service } = harness()
      const dispose = vi.fn<() => void>()
      // A sink whose then getter throws, which means the read that asks whether the answer is a promise is the read that throws.
      const unreadable = {
        [Symbol.dispose]: dispose,
        write: sink.write,
        get then(): never {
          throw new Error('The answer cannot be read.')
        },
      }
      delegate.talkbackStarted.mockReturnValue(unreadable as unknown as TalkbackSink)
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const answer = await streaming(service, connection, from)
      const { audio } = accessorySockets(createSocket)
      const reference = new ReferenceSRTP(CONTROLLER_KEYS.audio)

      expect(() => audio.emit('message', reference.protect(talkbackPacket(1)))).not.toThrow()
      expect(() => audio.emit('message', reference.protect(talkbackPacket(2)))).not.toThrow()
      expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)

      expect(delegate.talkbackStarted).toHaveBeenCalledOnce()
      expect(packets).toEqual([])
      expect(sink.write).not.toHaveBeenCalled()
      expect(dispose).not.toHaveBeenCalled()
      expect(error.mock.calls.map(([line]) => String(line).split(':')[0])).toEqual(['MultiTierStreamingDelegate failed to start talkback'])
    })

    it('counts the rejection of a thenable a write returns that is no promise as a failed write, logging the first and a count of the rest', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const createSocket = vi.spyOn(dgram, 'createSocket')
      const { delegate, service } = harness()
      // Every write answers a thenable that rejects as its then is called and is no Promise, which means only a read of then reaches its rejection.
      const rejecting = {
        then: (_resolved: unknown, rejected: (reason: unknown) => void) => rejected(new Error('The decoder is full.')),
      }
      const sink: TalkbackSink = {
        write: (() => rejecting) as unknown as TalkbackSink['write'],
      }
      delegate.talkbackStarted.mockReturnValue(sink)
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const answer = await streaming(service, connection, from)
      const { audio } = accessorySockets(createSocket)
      const reference = new ReferenceSRTP(CONTROLLER_KEYS.audio)

      audio.emit('message', reference.protect(talkbackPacket(1)))
      audio.emit('message', reference.protect(talkbackPacket(2)))

      expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
      expect(error.mock.calls.map(([line]) => String(line).split(':')[0])).toEqual([
        'TalkbackSink failed to write a packet',
        `TalkbackSink failed 1 more write before multi-tier session ${answer.sessionIdentifier} ended.`,
      ])
    })
  })

  describe('owner surface', () => {
    it('serializes, restores and resets streaming enabled, ends every session at a reset or destroy run twice, and ignores an unknown session', async () => {
      const { management, service } = harness()
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const base = udpSockets()

      expect(management.serialize()).toEqual({ streamingEnabled: true })

      management.deserialize({ streamingEnabled: false })

      expect(management.serialize()).toEqual({ streamingEnabled: false })

      management.deserialize({ streamingEnabled: 'on' } as unknown as { streamingEnabled: boolean })

      expect(management.serialize()).toEqual({ streamingEnabled: false })

      management.handleFactoryReset()
      const answer = await streaming(service, connection, from)
      management.handleFactoryReset()
      management.handleFactoryReset()
      await settle()
      await until(() => udpSockets() === base)

      expect(management.serialize()).toEqual({ streamingEnabled: true })
      expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER)
      await expect(management.endSession(UNKNOWN_SESSION)).resolves.toBeUndefined()

      await streaming(service, connection, from)
      await Promise.all([
        management.destroy(),
        management.destroy(),
      ])
      await until(() => udpSockets() === base)

      const sessionIdentifier = crypto.randomUUID()
      expect(await prepare(service, connection, from, sessionIdentifier)).toEqual({ status: SetupEndpointsStatus.ERROR, sessionIdentifier })
    })

    it('reports each change of streaming enabled with the sensor, views at home, the value and the reason', async () => {
      const { changes, management, service } = harness()
      const streamingEnabled = service.getCharacteristic(Characteristic.StreamingEnabled)

      await streamingEnabled.handleSetRequest(false, buildEmitterConnection())
      streamingEnabled.updateValue(true)
      management.deserialize({ streamingEnabled: false })
      management.handleFactoryReset()

      expect(changes).toEqual([
        {
          reason: 'write',
          sensorUUID: SENSOR_UUID.toLowerCase(),
          value: false,
          where: 'home',
        },
        {
          reason: 'update',
          sensorUUID: SENSOR_UUID.toLowerCase(),
          value: true,
          where: 'home',
        },
        {
          reason: 'restore',
          sensorUUID: SENSOR_UUID.toLowerCase(),
          value: false,
          where: 'home',
        },
        {
          reason: 'reset',
          sensorUUID: SENSOR_UUID.toLowerCase(),
          value: true,
          where: 'home',
        },
      ])
    })

    it('reports a write after a restore under the write\'s reason, and a write that leaves the value as it stands reaches no hook or delegate', async () => {
      const { changes, management, service } = harness()
      const streamingEnabled = service.getCharacteristic(Characteristic.StreamingEnabled)
      const saves = vi.fn()

      management.setupStateChangeDelegate(saves)
      management.deserialize({ streamingEnabled: false })
      await streamingEnabled.handleSetRequest(true, buildEmitterConnection())

      expect(changes.map(({ reason, value }) => [reason, value])).toEqual([
        ['restore', false],
        ['write', true],
      ])

      saves.mockClear()
      await streamingEnabled.handleSetRequest(true, buildEmitterConnection())

      expect(changes).toHaveLength(2)
      expect(saves).not.toHaveBeenCalled()
    })
  })

  describe('over paired connections', () => {
    const serverUsername = 'CA:FE:00:00:00:03'
    const clientUsername = 'CA:FE:00:00:00:04'

    let accessory: Accessory
    let accessoryInfo: AccessoryInfo
    let clients: HAPHTTPClient[]
    let clientInfo: { username: string, privateKey: Buffer, publicKey: Buffer }

    beforeEach(() => {
      accessoryInfo = AccessoryInfo.create(serverUsername)
      // @ts-expect-error: private access
      accessoryInfo.setupID = Accessory._generateSetupID()
      accessoryInfo.displayName = 'Camera'
      accessoryInfo.category = Categories.IP_CAMERA
      accessoryInfo.pincode = '031-45-154'
      accessoryInfo.save = vi.fn()

      const clientKeyPair = tweetnacl.sign.keyPair()
      clientInfo = {
        username: clientUsername,
        privateKey: Buffer.from(clientKeyPair.secretKey),
        publicKey: Buffer.from(clientKeyPair.publicKey),
      }
      accessoryInfo.addPairedClient(clientUsername, clientInfo.publicKey, PermissionTypes.ADMIN)

      // The published accessory loads the paired record above in place of a stored one, as the legacy stream's paired rows do.
      vi.spyOn(AccessoryInfo, 'load').mockReturnValue(accessoryInfo)
      accessory = new Accessory('Camera', uuid.generate('multi-tier stream management over paired connections'))
      clients = []
    })

    afterEach(async () => {
      for (const client of clients) {
        client.destroy()
      }
      await accessory.destroy()
    })

    it('prepares, starts, streams to and ends a session for a paired controller, its answer read on its connection and its start in the write response', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      })
      fakeTimeoutSignals()
      const { delegate, service } = harness()
      accessory.addService(service)
      const listening: Promise<[port: number, hostname: string]> = awaitEventOnce(accessory, AccessoryEventTypes.LISTENING)
      await accessory.publish({
        username: serverUsername,
        pincode: accessoryInfo.pincode,
        category: Categories.IP_CAMERA,
        advertiser: MDNSAdvertiser.BONJOUR,
        port: 0,
      })
      const [port] = await listening

      const client = new HAPHTTPClient('127.0.0.1', port)
      await client.connect()
      clients.push(client)
      client.enableEncryption(await new PairVerifyClient(client).sendPairVerify({
        username: serverUsername,
        publicKey: Buffer.from(accessoryInfo.signPk),
      }, clientInfo))

      const from = await endpoint()
      const sessionIdentifier = crypto.randomUUID()
      const setupEndpoints = { aid: accessory.aid!, iid: service.getCharacteristic(Characteristic.SetupEndpoints).iid! }
      const streamingControl = { aid: accessory.aid!, iid: service.getCharacteristic(Characteristic.RTPStreamingControl).iid! }
      const command = async (request: RTPStreamingControlRequest): Promise<RTPStreamingControlResponse> => {
        const response = await client.sendCharacteristicWrite({
          characteristics: [
            {
              ...streamingControl,
              value: encodeRTPStreamingControlRequest(request),
              r: true,
            },
          ],
        })

        return decodeRTPStreamingControlResponse((response.body!.characteristics[0] as { value: string }).value)
      }

      await client.sendCharacteristicWrite({
        characteristics: [
          {
            ...setupEndpoints,
            value: setupRequest(from, sessionIdentifier),
          },
        ],
      })
      const [read] = (await client.sendCharacteristicRead([setupEndpoints])).body.characteristics
      const answer = decodeSetupEndpointsResponse((read as { value: string }).value) as Prepared

      expect(answer.status).toBe(SetupEndpointsStatus.SUCCESS)
      expect(await command({
        sessionIdentifier,
        command: RTPStreamingCommand.START,
        videoTier: 2,
        videoSSRC: CONTROLLER_SSRCS.video,
        audioTier: 1,
        audioSSRC: CONTROLLER_SSRCS.audio,
      })).toEqual({ sessionIdentifier, status: RTPStreamingStatus.SUCCESS })

      // One keyframe of a slice of 1000 octets and its parameter sets, which goes as one aggregation packet at either family's size, the slice its last unit.
      const unit = nalUnit(SLICE, 1000)
      writeTierFrame(streamOf(delegate, 2), 'video', keyframeWithSets({
        data: tierFrameData([unit]),
        time: 0,
      }))
      await vi.advanceTimersByTimeAsync(0)
      await until(() => from.received.video.length === 1)

      const plain = new ReferenceSRTP(answer.videoSRTPParameters).unprotect(from.received.video[0])!

      expect(plain.readUInt32BE(8)).toBe(answer.videoSSRC)
      expect(plain.subarray(12)).toHaveLength(setsAggregated(1000))
      expect(plain.subarray(plain.length - unit.length).equals(unit)).toBe(true)
      expect(await command({ sessionIdentifier, command: RTPStreamingCommand.END })).toEqual({ sessionIdentifier, status: RTPStreamingStatus.SUCCESS })
    })

    /* A controller in insecure mode writes on a plain connection with the pincode in its Authorization header, as the insecure rows of the HAP server's
     * suite send it: the server lets the write through, and the connection is alive and never authenticated. A successful write answers No Content, every
     * status 0, and a successful read answers OK with no status, which is 0.
     */
    it('serves a Setup Endpoints write and its read back on a plain connection to an accessory published in insecure mode, the pincode in its '
      + 'Authorization header', async () => {
      const { service } = harness()
      accessory.addService(service)
      const listening: Promise<[port: number, hostname: string]> = awaitEventOnce(accessory, AccessoryEventTypes.LISTENING)
      await accessory.publish({
        username: serverUsername,
        pincode: accessoryInfo.pincode,
        category: Categories.IP_CAMERA,
        advertiser: MDNSAdvertiser.BONJOUR,
        port: 0,
      }, true)
      const [port] = await listening

      const client = new HAPHTTPClient('127.0.0.1', port)
      await client.connect()
      clients.push(client)

      const from = await endpoint()
      const sessionIdentifier = crypto.randomUUID()
      const aid = accessory.aid!
      const iid = service.getCharacteristic(Characteristic.SetupEndpoints).iid!
      const authorized = {
        headers: {
          authorization: accessoryInfo.pincode,
        },
      }
      const request = Buffer.from(JSON.stringify({
        characteristics: [
          {
            aid,
            iid,
            value: setupRequest(from, sessionIdentifier),
          },
        ],
      }))
      const written = await client.writeHTTPRequest('PUT', '/characteristics', request, authorized)
      const read = await client.writeHTTPRequest('GET', `/characteristics?id=${aid}.${iid}`, undefined, authorized)
      const { characteristics } = JSON.parse(read.body.toString()) as { characteristics: { status?: HAPStatus, value: string }[] }

      expect([
        written.statusCode,
        read.statusCode,
        characteristics.map(({ status = HAPStatus.SUCCESS }) => status),
        decodeSetupEndpointsResponse(characteristics[0].value),
      ]).toMatchObject([
        HAPHTTPCode.NO_CONTENT,
        HAPHTTPCode.OK,
        [HAPStatus.SUCCESS],
        {
          status: SetupEndpointsStatus.SUCCESS,
          sessionIdentifier,
        },
      ])
    })
  })

  describe('camera controller wiring', () => {
    const GLOBAL_KEY = 'cameraCapabilities:globalOperatingMode'
    const CAPABILITIES_KEY = 'cameraCapabilities:cameraCapabilities'
    // The HKSV3 recording management's keys, the last of the block's.
    const RECORDING_KEYS = [
      'cameraCapabilities:cameraBufferManagement',
      'cameraCapabilities:cameraKeyManagement',
      'cameraCapabilities:cameraClientCertificateManagement',
    ]
    const SECOND_SENSOR = videoSensor('B0000002-0000-4000-8000-000000000002', { intent: CameraSensorIntent.PACKAGE })
    const SECOND_KEY = 'cameraCapabilities:multiTierStream:b0000002-0000-4000-8000-000000000002'
    const REMOVED_SENSOR = {
      ...SECOND_SENSOR,
      uuid: 'C0000003-0000-4000-8000-000000000003',
    }
    const REMOVED_KEY = 'cameraCapabilities:multiTierStream:c0000003-0000-4000-8000-000000000003'
    // Each sensor's WebRTC stream service key, which every camera with the block holds after the multi-tier keys.
    const WEBRTC_KEY = 'cameraCapabilities:webRTCStream:a1b2c3d4-0000-4000-8000-000000000001'
    const SECOND_WEBRTC_KEY = 'cameraCapabilities:webRTCStream:b0000002-0000-4000-8000-000000000002'

    // The cameras a row builds, removed after it. The global hook's wait for the sockets covers their sessions too.
    const cameras: CameraController[] = []

    afterEach(() => {
      for (const camera of cameras.splice(0)) {
        camera.handleControllerRemoved()
      }
    })

    // A camera with the camera capabilities block over the given sensors and streaming options, by default the fixture's with its no-op delegate, which
    // records from its camera buffer.
    function wiredCamera(sensors: readonly CameraVideoSensor[] = [SENSOR, SECOND_SENSOR], streamingOptions = idleStreaming()): CameraController {
      const camera = new CameraController(capabilitiesCameraOptions({
        videoSensors: [...sensors],
        streaming: streamingOptions,
      }))

      cameras.push(camera)
      return camera
    }

    // A wired camera's services, constructed and configured as a first run of the accessory configures them, and the camera handed a published context.
    function configured(camera: CameraController): CameraControllerServiceMap {
      const map = camera.constructServices()
      camera.configureServices()
      handPublishedContext(camera)

      return map
    }

    function multiTierServiceOf(map: CameraControllerServiceMap, key: string): CameraMultiTierRTPStreamManagement {
      return map[key] as CameraMultiTierRTPStreamManagement
    }

    function prefixedKeys(map: CameraControllerServiceMap): string[] {
      return Object.keys(map).filter(key => key.startsWith('cameraCapabilities:') && map[key] !== undefined)
    }

    // The tier table a wired camera built a video sensor's management with.
    function tableOf(camera: CameraController, sensorUUID: string): TierTable {
      // @ts-expect-error: private access
      return camera.multiTierStreamManagements.get(sensorUUID.toLowerCase()).table
    }

    it('gives each video sensor\'s management a tier table of its own, built for that sensor', () => {
      const camera = wiredCamera()
      const map = configured(camera)
      const tables = [SENSOR, SECOND_SENSOR].map(sensor => tableOf(camera, sensor.uuid))

      expect(tables[0]).not.toBe(tables[1])
      expect(tables.map(table => table.sensorUUID)).toEqual([SENSOR, SECOND_SENSOR].map(sensor => sensor.uuid.toLowerCase()))
      expect(tables.map(table => MultiTierStreamManagement.serviceKey(table.streamTiers.sensorUUID))).toEqual([SERVICE_KEY, SECOND_KEY])
      expect([SERVICE_KEY, SECOND_KEY].map(key => multiTierServiceOf(map, key).getCharacteristic(Characteristic.SupportedVideoStreamTiers).value))
        .toEqual(tables.map(table => encodeSupportedVideoStreamTiers(table.streamTiers.videoStreamTiers)))
    })

    it('answers a sensor\'s best tier: the most pixels, the higher target bitrate between two of one size, and the earlier advertised between two of both',
      () => {
        // The best tier's identifier among tiers of the widths and bitrates given, each at 16 by 9 and identified by its place from 1.
        const bestOf = (...tiers: (readonly [number, number])[]): number | undefined => bestStreamTier(tiers.map(([width, targetAverageBitrate], index) => ({
          ...TIERS.videoStreamTiers.tiers[0],
          height: width * 9 / 16,
          identifier: index + 1,
          targetAverageBitrate,
          width,
        })))?.identifier

        expect(bestOf([1280, 768], [1920, 1000], [1920, 1700], [640, 180])).toBe(3)
        expect(bestOf([1920, 1700], [1920, 1700])).toBe(1)
        expect(bestOf([640, 180], [1280, 768])).toBe(2)
        expect(bestOf()).toBeUndefined()
      })

    it('holds every tier a sensor uses and, apart, the tiers it offers in their advertised order, each offered tier carrying the very stream tier object '
      + 'both of the sensor\'s services advertise, and a tier whose use is \'record\' among the used tiers alone', () => {
      const sensors = [RECORDED_ALONE_SENSOR, SECOND_SENSOR]
      const camera = new CameraController(capabilitiesCameraOptions({
        videoSensors: sensors,
        streaming: idleStreaming(),
        webrtc: webRTCStreamingOptions(),
      }))
      cameras.push(camera)
      const handed = vi.spyOn(camera as unknown as { webRTCStreamManagementOptions: () => WebRTCStreamManagementOptions[] }, 'webRTCStreamManagementOptions')

      const map = configured(camera)

      const webRTCOptions = handed.mock.results.at(-1)!.value as WebRTCStreamManagementOptions[]

      expect(webRTCOptions.map(options => options.sensorUUID)).toEqual(sensors.map(sensor => sensor.uuid.toLowerCase()))

      for (const { audioStreamTiers, sensorUUID, videoStreamTiers } of webRTCOptions) {
        const table = tableOf(camera, sensorUUID)
        const offeredTiers = Array.from(table.offeredTiers.values())

        expect(Array.from(table.offeredTiers.keys())).toEqual(videoStreamTiers.tiers.map(tier => tier.identifier))
        expect(multiTierServiceOf(map, MultiTierStreamManagement.serviceKey(sensorUUID)).getCharacteristic(Characteristic.SupportedVideoStreamTiers).value)
          .toBe(encodeSupportedVideoStreamTiers(videoStreamTiers))

        for (const [index, tier] of offeredTiers.entries()) {
          expect(tier.encoding).toBe(videoStreamTiers.tiers[index])
          expect(table.videoTiers.get(tier.tierId)).toBe(tier)
        }

        expect(table.audioTier.advertised).toBe(audioStreamTiers.tiers[0])
      }

      expect([SENSOR, SECOND_SENSOR].map(sensor => [
        Array.from(tableOf(camera, sensor.uuid).videoTiers.keys()),
        Array.from(tableOf(camera, sensor.uuid).offeredTiers.keys()),
      ])).toEqual([
        [
          [1, 2, 3, 4],
          [1, 2, 3],
        ],
        [
          [1, 2, 3],
          [1, 2, 3],
        ],
      ])
    })

    it('constructs one multi-tier stream service per video sensor under its key after the capabilities key, and none without the block', () => {
      const map = wiredCamera().constructServices()

      expect(prefixedKeys(map)).toEqual([
        CAPABILITIES_KEY,
        GLOBAL_KEY,
        SERVICE_KEY,
        SECOND_KEY,
        WEBRTC_KEY,
        SECOND_WEBRTC_KEY,
        ...RECORDING_KEYS,
      ])
      expect(map[SERVICE_KEY]!.UUID).toBe(Service.CameraMultiTierRTPStreamManagement.UUID)
      expect(map[SERVICE_KEY]!.subtype).toBe(SENSOR_UUID.toLowerCase())
      expect(prefixedKeys(new CameraController(createCameraControllerOptions()).constructServices())).toEqual([])
    })

    it('keys each sensor\'s service and advertises its configuration in the plugin\'s order, the first Primary, for a camera given its package sensor first',
      () => {
        const map = wiredCamera([SECOND_SENSOR, SENSOR]).constructServices()
        const decoded = decodeCameraCapabilities(map[CAPABILITIES_KEY]!.getCharacteristic(Characteristic.CameraCapabilitiesData).value as string)

        expect(prefixedKeys(map)).toEqual([
          CAPABILITIES_KEY,
          GLOBAL_KEY,
          SECOND_KEY,
          SERVICE_KEY,
          SECOND_WEBRTC_KEY,
          WEBRTC_KEY,
          ...RECORDING_KEYS,
        ])
        expect(decoded.cameraSensors.map(({ sensorIntent, sensorType, sensorUUID }) => ({ sensorIntent, sensorType, sensorUUID }))).toEqual([
          {
            sensorIntent: CameraSensorIntent.PACKAGE,
            sensorType: CameraSensorType.PRIMARY,
            sensorUUID: SECOND_SENSOR.uuid.toLowerCase(),
          },
          {
            sensorIntent: CameraSensorIntent.MAIN,
            sensorType: CameraSensorType.GENERIC,
            sensorUUID: SENSOR_UUID.toLowerCase(),
          },
        ])
      })

    it('constructs every service in the order the accessory adds them, the block first, and links each sensor after the data stream service', () => {
      const map = wiredCamera().constructServices()

      expect(Object.keys(map)).toEqual([
        CAPABILITIES_KEY,
        GLOBAL_KEY,
        SERVICE_KEY,
        SECOND_KEY,
        WEBRTC_KEY,
        SECOND_WEBRTC_KEY,
        ...RECORDING_KEYS,
        'microphone',
        'speaker',
        'motionService',
        'occupancyService',
        'cameraEventRecordingManagement',
        'cameraOperatingMode',
        'dataStreamTransportManagement',
      ])
      expect(map.speaker).toBeUndefined()
      expect(map.cameraEventRecordingManagement!.linkedServices).toEqual([
        map.dataStreamTransportManagement,
        map.motionService,
        map.occupancyService,
      ])
    })

    it('adopts each saved sensor service, creates a missing one and deletes a removed sensor\'s at a restore, keeping every claimed key', () => {
      const saved = savedMapOf(wiredCamera([SENSOR, REMOVED_SENSOR]))
      const adopted = saved[SERVICE_KEY]

      const restored = wiredCamera().initWithServices(saved)!

      expect(restored[SERVICE_KEY]).toBe(adopted)
      expect(restored[SECOND_KEY]!.UUID).toBe(Service.CameraMultiTierRTPStreamManagement.UUID)
      expect(restored[REMOVED_KEY]).toBeUndefined()
      expect(prefixedKeys(restored)).toEqual([
        CAPABILITIES_KEY,
        GLOBAL_KEY,
        SERVICE_KEY,
        SECOND_KEY,
        WEBRTC_KEY,
        SECOND_WEBRTC_KEY,
        ...RECORDING_KEYS,
      ])
    })

    it('builds each configuration from the streaming options it validated, whatever the plugin changes in its options object afterward', async () => {
      const streamingOptions = idleStreaming()
      const sensors = [
        videoSensor(SENSOR_UUID),
        SECOND_SENSOR,
      ]
      const camera = wiredCamera(sensors, streamingOptions)
      configured(camera)
      const videoStreamTiers = encodeSupportedVideoStreamTiers(TIERS.videoStreamTiers)

      // The plugin drops the second sensor, changes the first's tier in place and sets a session bound validation refuses, then reconfigures.
      sensors.pop()
      sensors[0].tiers[0].bitrate = 1000
      streamingOptions.maxSessions = 0
      camera.handleControllerRemoved()

      const map = configured(camera)
      const service = multiTierServiceOf(map, SERVICE_KEY)
      const from = await endpoint()

      expect(prefixedKeys(map)).toEqual([
        CAPABILITIES_KEY,
        GLOBAL_KEY,
        SERVICE_KEY,
        SECOND_KEY,
        WEBRTC_KEY,
        SECOND_WEBRTC_KEY,
        ...RECORDING_KEYS,
      ])
      expect(service.getCharacteristic(Characteristic.SupportedVideoStreamTiers).value).toBe(videoStreamTiers)
      expect(await prepare(service, buildEmitterConnection(), from, crypto.randomUUID())).toMatchObject({ status: SetupEndpointsStatus.SUCCESS })
    })

    it('serializes and restores each sensor\'s slice, carries a removed sensor\'s and a record without the block, and drops it at a reset', () => {
      const SENSOR_SLICE = SENSOR_UUID.toLowerCase()
      const SECOND_SLICE = SECOND_SENSOR.uuid.toLowerCase()

      expect(wiredCamera().serialize()!.multiTierStreamManagements).toBeUndefined()

      const camera = wiredCamera()
      configured(camera)

      expect(camera.serialize()!.multiTierStreamManagements).toEqual({
        [SENSOR_SLICE]: { streamingEnabled: true },
        [SECOND_SLICE]: { streamingEnabled: true },
      })

      const restored = wiredCamera([SENSOR])
      const map = configured(restored)
      restored.deserialize({
        streamManagements: [],
        multiTierStreamManagements: {
          [SENSOR_SLICE]: { streamingEnabled: false },
          [SECOND_SLICE]: { streamingEnabled: false },
        },
      })

      expect(multiTierServiceOf(map, SERVICE_KEY).getCharacteristic(Characteristic.StreamingEnabled).value).toBe(false)
      expect(restored.serialize()!.multiTierStreamManagements).toEqual({
        [SENSOR_SLICE]: { streamingEnabled: false },
        [SECOND_SLICE]: { streamingEnabled: false },
      })

      restored.handleFactoryReset()

      expect(restored.serialize()!.multiTierStreamManagements).toEqual({
        [SENSOR_SLICE]: { streamingEnabled: true },
      })

      const plain = new CameraController(createCameraControllerOptions())
      const record = {
        [SECOND_SLICE]: { streamingEnabled: false },
      }
      plain.deserialize({
        streamManagements: [],
        multiTierStreamManagements: record,
      })

      expect(plain.serialize()!.multiTierStreamManagements).toEqual(record)

      plain.handleFactoryReset()

      expect(plain.serialize()!.multiTierStreamManagements).toBeUndefined()

      // A record that is no plain object, or a slice that is none, restores nothing and throws nothing.
      expect(() => restored.deserialize({
        streamManagements: [],
        multiTierStreamManagements: [] as unknown as Record<string, MultiTierStreamManagementState>,
      })).not.toThrow()
      expect(() => restored.deserialize({
        streamManagements: [],
        multiTierStreamManagements: { [SENSOR_SLICE]: null } as unknown as Record<string, MultiTierStreamManagementState>,
      })).not.toThrow()
      expect(restored.serialize()!.multiTierStreamManagements).toEqual({
        [SENSOR_SLICE]: { streamingEnabled: true },
      })
    })

    it('ends every multi-tier service\'s sessions and turns its status active off at camera off, and one service\'s alone at its streaming enabled', async () => {
      const map = configured(wiredCamera())
      const first = multiTierServiceOf(map, SERVICE_KEY)
      const second = multiTierServiceOf(map, SECOND_KEY)
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const base = udpSockets()
      const firstAnswer = await streaming(first, connection, from)
      const secondAnswer = await streaming(second, connection, from)

      second.updateCharacteristic(Characteristic.StreamingEnabled, false)
      await settle()
      await until(() => udpSockets() === base + 2)

      expect(first.getCharacteristic(Characteristic.StatusActive).value).toBe(true)
      expect(second.getCharacteristic(Characteristic.StatusActive).value).toBe(false)
      expect(await end(second, connection, secondAnswer.sessionIdentifier)).toBe(RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER)

      map[GLOBAL_KEY]!.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)
      await settle()
      await until(() => udpSockets() === base)

      expect(first.getCharacteristic(Characteristic.StatusActive).value).toBe(false)
      expect(await end(first, connection, firstAnswer.sessionIdentifier)).toBe(RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER)
    })

    it.each([
      {
        back: (camera: CameraController): void => camera.updateSourceState('available'),
        leave: (camera: CameraController): void => camera.updateSourceState('away'),
        leaving: 'its source stated away',
      },
      {
        back: (camera: CameraController): void => handPublishedContext(camera),
        leave: (camera: CameraController): void => camera.handleAccessoryContext({
          accessoryInformation: new Service.AccessoryInformation('Camera') as AccessoryInformation,
          accessoryUUID: NUMBERED_ACCESSORY_UUID,
          published: false,
        }),
        leaving: 'its accessory not published',
      },
    ])('fails a setup endpoints write with the communication failure while the camera is out of service, $leaving, binding no socket and moving no '
      + 'status active, answers error while it is switched off as well, and success once it is back and switched on', async ({ back, leave }) => {
      const camera = wiredCamera()
      const map = configured(camera)
      const service = multiTierServiceOf(map, SERVICE_KEY)
      const statusActive = service.getCharacteristic(Characteristic.StatusActive)
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const createSocket = vi.spyOn(dgram, 'createSocket')
      const moves: unknown[] = []

      statusActive.on(CharacteristicEventTypes.CHANGE, ({ newValue }) => moves.push(newValue))
      leave(camera)

      await expect(writeSetup(service, connection, from)).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      await expect(readSetupEndpoints(service, connection)).resolves.toBe('AgEC')
      await expect(statusActive.handleGetRequest()).resolves.toBe(true)
      expect(createSocket).not.toHaveBeenCalled()
      expect(moves).toEqual([])

      const switchedOff = crypto.randomUUID()

      map[GLOBAL_KEY]!.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)

      expect(await prepare(service, connection, from, switchedOff)).toEqual({ status: SetupEndpointsStatus.ERROR, sessionIdentifier: switchedOff })

      back(camera)
      map[GLOBAL_KEY]!.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.ON)

      expect(await prepare(service, connection, from, crypto.randomUUID())).toMatchObject({ status: SetupEndpointsStatus.SUCCESS })
    })

    it('fails a setup endpoints write with the communication failure for a camera stated away while its sockets bind, leaving no socket open', async () => {
      const camera = wiredCamera()
      const service = multiTierServiceOf(configured(camera), SERVICE_KEY)
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const base = udpSockets()
      const localAddress = connection.getLocalAddress.bind(connection)

      // The camera leaves service after the write's first check, as its sockets are about to bind.
      vi.spyOn(connection, 'getLocalAddress').mockImplementation((addressVersion) => {
        camera.updateSourceState('away')

        return localAddress(addressVersion)
      })

      await expect(writeSetup(service, connection, from)).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      await until(() => udpSockets() === base)
    })

    it('publishes one debug event of a setup endpoints write failed while the camera is out of service and no answer\'s, and neither for one refused '
      + 'while it is switched off as well', async () => {
      const camera = wiredCamera()
      const map = configured(camera)
      const service = multiTierServiceOf(map, SERVICE_KEY)
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const events = captureDebugEvents('HAP-NodeJS:Camera:MultiTier')

      camera.updateSourceState('away')
      await expect(writeSetup(service, connection, from)).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)

      const failed = events.splice(0)

      map[GLOBAL_KEY]!.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)
      await prepare(service, connection, from, crypto.randomUUID())

      expect(failed).toEqual([
        {
          accessoryUUID: NUMBERED_ACCESSORY_UUID,
          kind: 'setup-out-of-service',
          sentence: 'Setup Endpoints fails with the communication failure while the camera is out of service.',
        },
      ])
      expect(events.map(({ kind }) => kind)).toEqual(['setup-refused', 'write-answered'])
    })

    it('ends every session and withdraws nothing at a user\'s switch-off of a published camera, the pending start of its kept tier left pending with its '
      + 'signal unaborted until it settles', async () => {
      const delegate = scriptedTierDelegate()
      const pending = pendingStart(delegate)
      const camera = wiredCamera([
        {
          ...SENSOR,
          tiers: SENSOR.tiers.map(tier => keptRunning(tier, tier.id === 3)),
        },
      ], { delegate })
      const map = configured(camera)
      const service = multiTierServiceOf(map, SERVICE_KEY)
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const base = udpSockets()
      const answer = await streaming(service, connection, from)
      const kept = streamOf(delegate, 3)
      const withdraw = vi.spyOn(TierTable.prototype, 'withdraw')

      map[GLOBAL_KEY]!.updateCharacteristic(Characteristic.HomeKitCameraActive, Characteristic.HomeKitCameraActive.OFF)
      await settle()
      await until(() => udpSockets() === base)

      expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER)
      expect([
        withdraw.mock.calls.length,
        signalOf(delegate, kept).aborted,
        disposedOf(delegate, kept),
      ]).toEqual([0, false, 0])

      // The kept tier's keeper released it, and its start's settling ends its demand, releasing what the start registered.
      pending.resolve()
      await settle()

      expect([
        signalOf(delegate, kept).aborted,
        disposedOf(delegate, kept),
      ]).toEqual([false, 1])
    })

    it('emits a streaming enabled change naming its sensor and views at home for a write, a restore and a reset, beside each webrtc service\'s change '
      + 'from away at the reset', async () => {
      const camera = wiredCamera()
      const map = configured(camera)
      const changes: StreamingEnabledChange[] = []
      camera.on(CameraControllerEvents.STREAMING_ENABLED_CHANGED, change => changes.push(change))

      await map[SECOND_KEY]!.getCharacteristic(Characteristic.StreamingEnabled).handleSetRequest(false, buildEmitterConnection())
      camera.deserialize({
        streamManagements: [],
        multiTierStreamManagements: {
          [SENSOR_UUID.toLowerCase()]: { streamingEnabled: false },
        },
      })
      camera.handleFactoryReset()

      expect(changes).toEqual([
        {
          reason: 'write',
          sensorUUID: SECOND_SENSOR.uuid.toLowerCase(),
          value: false,
          where: 'home',
        },
        {
          reason: 'restore',
          sensorUUID: SENSOR_UUID.toLowerCase(),
          value: false,
          where: 'home',
        },
        {
          reason: 'reset',
          sensorUUID: SENSOR_UUID.toLowerCase(),
          value: true,
          where: 'home',
        },
        {
          reason: 'reset',
          sensorUUID: SECOND_SENSOR.uuid.toLowerCase(),
          value: true,
          where: 'home',
        },
        {
          reason: 'reset',
          sensorUUID: SENSOR_UUID.toLowerCase(),
          value: true,
          where: 'away',
        },
        {
          reason: 'reset',
          sensorUUID: SECOND_SENSOR.uuid.toLowerCase(),
          value: true,
          where: 'away',
        },
      ])
    })

    it('ends a multi-tier session at a force-stop of its identifier and ignores an identifier no session holds', async () => {
      const camera = wiredCamera()
      const service = multiTierServiceOf(configured(camera), SERVICE_KEY)
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const base = udpSockets()
      const answer = await streaming(service, connection, from)

      expect(() => camera.forceStopStreamingSession(UNKNOWN_SESSION)).not.toThrow()
      await settle()

      expect(udpSockets()).toBe(base + 2)

      camera.forceStopStreamingSession(answer.sessionIdentifier)
      await settle()
      await until(() => udpSockets() === base)

      expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER)
    })

    it('ends every session and leaves no camera listener on a removed service at a reset and a removal, the second run throwing nothing', async () => {
      const camera = wiredCamera()
      const map = configured(camera)
      const service = multiTierServiceOf(map, SERVICE_KEY)
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const base = udpSockets()
      const answer = await streaming(service, connection, from)

      camera.handleFactoryReset()
      camera.handleControllerRemoved()

      expect(() => {
        camera.handleFactoryReset()
        camera.handleControllerRemoved()
      }).not.toThrow()
      await settle()
      await until(() => udpSockets() === base)

      expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER)

      // Each characteristic keeps only its service's own change listener, and no service keeps a configuration listener.
      for (const removed of Object.values(map).filter(candidate => candidate !== undefined)) {
        expect(removed.listenerCount(ServiceEventTypes.SERVICE_CONFIGURATION_CHANGE)).toBe(0)

        for (const characteristic of removed.characteristics) {
          expect(characteristic.listenerCount(CharacteristicEventTypes.CHANGE)).toBe(1)
        }
      }
    })

    it('sends each demand of a removed camera its end, naming its own stream, before the next camera\'s first start of that tier', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const delegate = scriptedTierDelegate()
      const streamingOptions = { delegate }
      const removed = wiredCamera([SENSOR], streamingOptions)
      const removedService = multiTierServiceOf(configured(removed), SERVICE_KEY)
      const from = await endpoint()
      const connection = buildEmitterConnection()

      // Video tier 1 starts for one session, and a second session's Start is answered at once on video tier 2, whose start never settles.
      await streaming(removedService, connection, from)
      const waiting = crypto.randomUUID()
      await prepare(removedService, connection, from, waiting)
      delegate.tierDemandStarted.mockImplementationOnce(async () => new Promise<void>(() => undefined))

      expect(await start(removedService, connection, waiting, 2)).toBe(RTPStreamingStatus.SUCCESS)
      await settle()
      const removedStarts = delegate.tierDemandStarted.mock.calls.length
      const aborted = vi.fn<() => void>()

      signalOf(delegate, streamOf(delegate, 2)).addEventListener('abort', aborted)

      // The next camera's sessions are prepared and started at once, with no wait for the removed camera's sessions to end.
      removed.handleControllerRemoved()
      const next = multiTierServiceOf(configured(wiredCamera([SENSOR], streamingOptions)), SERVICE_KEY)
      await streaming(next, connection, from)
      await streaming(next, connection, from, 2)

      const streams = streamsOf(delegate)
      const [settledStream, pendingStream] = streams

      expect(streams.map(({ tier }) => tier.id)).toEqual([1, 2, 1, 2])
      expect(streams.map(({ tier }) => tier.sensorUUID)).toEqual(Array.from({ length: 4 }).fill(SENSOR_UUID.toLowerCase()))

      // The settled start's end is the release of what it registered, bound to its own stream, and the pending start's, which registered nothing, is the
      // abort of its signal, each before the next camera's first start of that tier.
      expect([
        disposedOf(delegate, settledStream),
        signalOf(delegate, settledStream).aborted,
      ]).toEqual([1, false])
      expect([
        disposedOf(delegate, pendingStream),
        aborted.mock.calls.length,
      ]).toEqual([0, 1])

      for (const [stream, end] of [
        [settledStream, delegate.disposals.get(settledStream)!.mock.invocationCallOrder[0]],
        [pendingStream, aborted.mock.invocationCallOrder[0]],
      ] as const) {
        const nextStart = streams.findIndex((candidate, index) => (index >= removedStarts) && (candidate.tier.id === stream.tier.id))

        expect(end).toBeLessThan(delegate.tierDemandStarted.mock.invocationCallOrder[nextStart])
      }
    })

    it('hands the state-change delegate to every multi-tier management, which is how each one\'s streaming enabled saves the camera', async () => {
      const camera = wiredCamera()
      const map = configured(camera)
      const saves = vi.fn()
      camera.setupStateChangeDelegate(saves)

      await map[SERVICE_KEY]!.getCharacteristic(Characteristic.StreamingEnabled).handleSetRequest(false, buildEmitterConnection())
      await map[SECOND_KEY]!.getCharacteristic(Characteristic.StreamingEnabled).handleSetRequest(false, buildEmitterConnection())

      expect(saves).toHaveBeenCalledTimes(2)

      camera.setupStateChangeDelegate(undefined)
      map[SECOND_KEY]!.updateCharacteristic(Characteristic.StreamingEnabled, true)

      expect(saves).toHaveBeenCalledTimes(2)
    })

    it('tells of a view at home once as its Start is answered and once as its session ends, naming the sensor, the session and the tier', async () => {
      const camera = wiredCamera()
      const service = multiTierServiceOf(configured(camera), SECOND_KEY)
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const base = udpSockets()
      const events: (readonly [string, CameraLiveView])[] = []
      camera.on(CameraControllerEvents.LIVE_VIEW_STARTED, view => events.push(['started', view]))
      camera.on(CameraControllerEvents.LIVE_VIEW_ENDED, view => events.push(['ended', view]))

      // A session prepared and ended without a Start is no view.
      const prepared = crypto.randomUUID()
      await prepare(service, connection, from, prepared)

      expect(await end(service, connection, prepared)).toBe(RTPStreamingStatus.NO_SUCH_STREAM)
      expect(events).toEqual([])

      const answer = await streaming(service, connection, from, 2)
      const view: CameraLiveView = {
        sensorUUID: SECOND_SENSOR.uuid.toLowerCase(),
        sessionIdentifier: answer.sessionIdentifier,
        tierId: 2,
        where: 'home',
      }

      expect(events).toStrictEqual([
        ['started', view],
      ])

      // A second Start of the streaming session is refused and tells of nothing.
      expect(await start(service, connection, answer.sessionIdentifier, 2)).toBe(RTPStreamingStatus.ERROR)
      expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)
      // No frame was sent and no report came, and a view at home lists no moves.
      expect(events).toStrictEqual([
        ['started', view],
        [
          'ended',
          {
            ...view,
            statistics: {
              seconds: expect.any(Number),
              packetsSent: 0,
              octetsSent: 0,
              framesSent: 0,
              keyframeRequests: 0,
              reception: {
                packetsLost: 0,
                reports: 0,
                jitter: 0,
                rtcp: {},
              },
            },
          },
        ],
      ])

      await settle()
      await until(() => udpSockets() === base)

      expect(events).toHaveLength(2)
    })

    it('tells a removed camera\'s listeners of the end of each view at home in the removal\'s own turn, before the controller drops them', async () => {
      const camera = wiredCamera()
      const service = multiTierServiceOf(configured(camera), SERVICE_KEY)
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const base = udpSockets()
      const answer = await streaming(service, connection, from)
      const ended = vi.fn<(view: CameraLiveViewEnd) => void>()
      camera.on(CameraControllerEvents.LIVE_VIEW_ENDED, ended)

      camera.handleControllerRemoved()

      expect(ended.mock.calls).toStrictEqual([
        [
          {
            sensorUUID: SENSOR_UUID.toLowerCase(),
            sessionIdentifier: answer.sessionIdentifier,
            statistics: expect.objectContaining({
              packetsSent: 0,
              reception: expect.objectContaining({ reports: 0 }),
            }),
            tierId: 1,
            where: 'home',
          },
        ],
      ])
      expect(camera.listenerCount(CameraControllerEvents.LIVE_VIEW_ENDED)).toBe(0)

      await settle()
      await until(() => udpSockets() === base)

      expect(ended).toHaveBeenCalledOnce()
    })

    it('logs each live-view listener that throws, calls the next listener, answers the Start and ends the session all the same', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const camera = wiredCamera()
      const service = multiTierServiceOf(configured(camera), SERVICE_KEY)
      const from = await endpoint()
      const connection = buildEmitterConnection()
      const base = udpSockets()
      const heard: string[] = []
      const failing = (): void => {
        throw new Error('The listener failed.')
      }
      camera.on(CameraControllerEvents.LIVE_VIEW_STARTED, failing)
      camera.on(CameraControllerEvents.LIVE_VIEW_STARTED, () => heard.push('started'))
      camera.on(CameraControllerEvents.LIVE_VIEW_ENDED, failing)
      camera.on(CameraControllerEvents.LIVE_VIEW_ENDED, () => heard.push('ended'))

      const answer = await streaming(service, connection, from)

      expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.SUCCESS)

      await settle()
      await until(() => udpSockets() === base)

      expect(heard).toEqual(['started', 'ended'])
      expect(error.mock.calls.map(([line]) => String(line).split(': ')[0])).toEqual([
        '[Camera] A listener of the camera controller\'s live-view-started event failed',
        '[Camera] A listener of the camera controller\'s live-view-ended event failed',
      ])
    })

    describe('as it leaves service', () => {
      const USERNAME = 'CA:FE:00:00:00:05'
      const BRIDGE_USERNAME = 'CA:FE:00:00:00:06'
      // The first sensor's tier the camera keeps running, whose first start stays pending, and the tier it records.
      const KEPT_TIER = 3
      const RECORDED_TIER = 1

      /* What every row reads once the camera has left service: each of its tiers ended, its recording cancelled, its view at home ended while each Status
       * Active stays on, since the user's switches alone move it, and the kept tier's pending start withdrawn with a debug line, its signal aborted, and no
       * warning. The recording has sent its initialization segment alone, under the four-second target: a camera that leaves service by its accessory's
       * path closes it to the hub as cancelled, and one whose source is stated away sends its segment in progress as it stands as its last fragment, a
       * media segment marked last with no end marker after it.
       */
      const ENDED = {
        alerts: [],
        registrations: [1, 1],
        session: RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER,
        signal: true,
        statusActive: [true, true],
        warnings: [],
        withdrawn: [
          `HAP-NodeJS withdrew the pending start of the video tier ${KEPT_TIER} of the video sensor "${SENSOR_UUID.toLowerCase()}" as the camera went `
          + 'out of service: every join waiting on it is refused.',
        ],
      }

      // How the recording ends, as its outcomes and what its packets end with: the close the recorder threw, naming its reason, or the last packet, which
      // a last fragment is as a media segment marked last, longer than the one octet of the end marker.
      const CLOSED = [
        ['cancelled'],
        HDSProtocolSpecificErrorReason.CANCELLED,
      ]
      const LAST_FRAGMENT = [
        ['cancelled'],
        expect.objectContaining({
          data: expect.toSatisfy((data: Buffer) => data.length > 1),
          isLast: true,
        }),
      ]

      // The accessories a row publishes or bridges, destroyed after it. No server, record or context outlives its row.
      const accessories: Accessory[] = []

      afterEach(async () => {
        for (const accessory of accessories.splice(0)) {
          await accessory.destroy()
        }
      })

      // How a row's camera leaves service and how it comes back, once it is in service.
      interface ServicePath {
        readonly back: () => Promise<void>
        readonly leave: () => Promise<void>
      }

      // A camera serving as it leaves service: its accessory and path, the stream of its kept tier and of its recorded tier, the recording
      // open on the recorded tier and its view at home on it, and what it raised, ended and wrote meanwhile.
      interface Serving {
        readonly accessory: Accessory
        readonly alerts: CameraProblem[]
        readonly answer: Prepared
        readonly base: number
        // The reason of the close the recording's iterable threw as it ended, absent for one that ended without.
        readonly closed: () => HDSProtocolSpecificErrorReason | undefined
        readonly connection: HAPConnection
        readonly delegate: ScriptedTierDelegate
        readonly ends: CameraRecordingEnd[]
        readonly kept: TierStream
        readonly lines: string[]
        readonly packets: RecordingPacket[]
        readonly path: ServicePath
        readonly pending: Deferred
        readonly recorded: TierStream
        readonly services: CameraMultiTierRTPStreamManagement[]
        readonly warn: Mock
      }

      // Publishes an accessory through the advertiser the suite mocks, and nothing is announced.
      async function publish(accessory: Accessory, username = USERNAME): Promise<void> {
        if (!accessories.includes(accessory)) {
          accessories.push(accessory)
        }

        await accessory.publish({
          advertiser: MDNSAdvertiser.BONJOUR,
          category: Categories.CAMERA,
          pincode: '031-45-154',
          username,
        })
      }

      // The accessory published alone, leaving service at its unpublish and coming back at its publish.
      async function alone(accessory: Accessory): Promise<ServicePath> {
        await publish(accessory)

        return {
          back: async () => publish(accessory),
          leave: async () => accessory.unpublish(),
        }
      }

      // The accessory bridged to a published bridge, leaving service as it is taken off the bridge and coming back as it is put back.
      async function bridged(accessory: Accessory): Promise<ServicePath> {
        const bridge = new Bridge('Bridge', uuid.generate('a bridge its camera leaves'))

        await publish(bridge, BRIDGE_USERNAME)
        accessories.push(accessory)
        bridge.addBridgedAccessory(accessory)

        return {
          back: async () => {
            bridge.addBridgedAccessory(accessory)
          },
          leave: async () => {
            bridge.removeBridgedAccessory(accessory)
          },
        }
      }

      // The accessory published alone, its camera leaving service as its source is stated away and coming back as it is stated available.
      async function stated(accessory: Accessory, camera: CameraController): Promise<ServicePath> {
        await publish(accessory)

        return {
          back: async () => {
            camera.updateSourceState('available')
          },
          leave: async () => {
            camera.updateSourceState('away')
          },
        }
      }

      // A camera on an accessory of its own, configured there: its first sensor's tier 3 marked keepRunning, whose first start, that tier's, stays
      // pending, its first sensor's tier 1 recorded buffered at a prebuffer of 1 millisecond, and every tier of its second sensor viewed alone.
      function keptCamera(): { accessory: Accessory, camera: CameraController, delegate: ScriptedTierDelegate, pending: Deferred } {
        const delegate = scriptedTierDelegate()
        const pending = pendingStart(delegate)
        const camera = new CameraController(capabilitiesCameraOptions({
          recording: { prebuffer: 1 },
          streaming: { delegate },
          videoSensors: [
            {
              ...SENSOR,
              tiers: recordingUses([1]).map(tier => keptRunning(tier, tier.id === KEPT_TIER)),
            },
            {
              ...SECOND_SENSOR,
              tiers: recordingUses([]),
            },
          ],
        }))
        const accessory = new Accessory('Camera', uuid.generate('a camera leaving service'))

        cameras.push(camera)
        accessory.configureController(camera)

        return { accessory, camera, delegate, pending }
      }

      // The kept camera with recording on, put in service by the path given, its recorded tier written a ready buffer, a recording opened on it and a view
      // at home started on it, the problems heard on its accessory's channel and its recording ends kept, the tiers' debug log captured and every warning
      // held.
      async function serving(enter: (accessory: Accessory, camera: CameraController) => Promise<ServicePath>): Promise<Serving> {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
        const lines = captureDebug('HAP-NodeJS:Camera:Tier')
        const { accessory, camera, delegate, pending } = keptCamera()
        const recordingManagement = camera.recordingManagement!
        const { problems: alerts } = problemsOf(accessory.UUID)
        const ends: CameraRecordingEnd[] = []
        const packets: RecordingPacket[] = []
        let thrown: unknown

        camera.on(CameraControllerEvents.RECORDING_ENDED, end => ends.push(end))
        recordingManagement.recordingManagementService.getCharacteristic(Characteristic.Active).updateValue(Characteristic.Active.ACTIVE)

        const path = await enter(accessory, camera)
        const recorded = streamOf(delegate, RECORDED_TIER)

        // The buffer is ready once its second frame stands its prebuffer past the keyframe it opens on.
        recorded.write(tierStreamInitialization({ parameterSets: TIER_STREAM_PARAMETER_SETS }))
        frames(recorded, 0, 2)

        const recording = recordingManagement.delegate.handleRecordingStreamRequest(1)

        void (async () => {
          try {
            for await (const packet of recording) {
              packets.push(packet)
            }
          } catch (error) {
            thrown = error
          }
        })()
        frames(recorded, 2, 45)

        const services = accessory.services.filter(service => service.UUID === Service.CameraMultiTierRTPStreamManagement.UUID)
        const from = await endpoint()
        const connection = buildEmitterConnection()
        const base = udpSockets()
        const answer = await streaming(services[0] as CameraMultiTierRTPStreamManagement, connection, from, RECORDED_TIER)

        return {
          accessory,
          alerts,
          answer,
          base,
          closed: () => (thrown instanceof HDSProtocolError)
            ? thrown.reason
            : undefined,
          connection,
          delegate,
          ends,
          kept: streamOf(delegate, KEPT_TIER),
          lines,
          packets,
          path,
          pending,
          recorded,
          services: services as CameraMultiTierRTPStreamManagement[],
          warn,
        }
      }

      function statusActiveOf(services: readonly CameraMultiTierRTPStreamManagement[]): unknown[] {
        return services.map(service => service.getCharacteristic(Characteristic.StatusActive).value)
      }

      // What the camera ended once it left service and the view's exit has settled, in the shape of the readings every row expects.
      async function endedBy(served: Serving): Promise<Record<keyof typeof ENDED | 'recording', unknown>> {
        await settle()
        await until(() => udpSockets() === served.base)
        await settle()

        return {
          alerts: served.alerts,
          recording: [
            served.ends.map(({ outcome }) => outcome),
            served.closed() ?? served.packets.at(-1),
          ],
          registrations: [served.kept, served.recorded].map(stream => disposedOf(served.delegate, stream)),
          session: await end(served.services[0], served.connection, served.answer.sessionIdentifier),
          signal: signalOf(served.delegate, served.kept).aborted,
          statusActive: statusActiveOf(served.services),
          warnings: served.warn.mock.calls,
          withdrawn: served.lines.filter(line => line.startsWith('HAP-NodeJS withdrew')),
        }
      }

      it.each([
        ['its accessory is unpublished and published again', alone, CLOSED],
        ['its accessory is taken off its published bridge and put back', bridged, CLOSED],
        ['its source is stated away and then available', stated, LAST_FRAGMENT],
      ] as const)('ends its kept and recorded tiers, its recording and its view at home, withdrawing its kept tier\'s pending start with no warning, as '
        + '%s, and raises each tier it holds afresh with no alert once back', async (_path, enter, recording) => {
        const served = await serving(enter)

        await served.path.leave()

        expect(await endedBy(served)).toEqual({ ...ENDED, recording })

        const before = streamsOf(served.delegate).length

        await served.path.back()
        await settle()

        expect([
          streamsOf(served.delegate).slice(before).map(({ tier }) => tier.id),
          served.alerts,
          statusActiveOf(served.services),
        ]).toEqual([
          [KEPT_TIER, RECORDED_TIER],
          [],
          [true, true],
        ])

        served.pending.resolve()
      })

      it.each([
        ['standing alone', alone],
        ['bridged', bridged],
      ] as const)('ends its kept and recorded tiers, its recording and its view at home, withdrawing its kept tier\'s pending start with no warning, at '
        + 'the destroy of its accessory %s', async (_path, enter) => {
        const served = await serving(enter)

        await served.accessory.destroy()

        expect(await endedBy(served)).toEqual({ ...ENDED, recording: CLOSED })

        served.pending.resolve()
      })

      it('calls tierDemandStarted no more at its removal from its published accessory than it did as the accessory was published, its kept tier\'s '
        + 'start still pending, and writes no warning', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
        const { accessory, camera, delegate, pending } = keptCamera()

        await alone(accessory)
        await settle()

        const published = delegate.tierDemandStarted.mock.calls.length

        accessory.removeController(camera)
        await settle()

        expect([
          published,
          delegate.tierDemandStarted.mock.calls.length,
          warn.mock.calls,
        ]).toEqual([1, 1, []])

        pending.resolve()
      })

      /* Whether the keeper's raise at the statement of available joins the demand the ending view still holds or raises the tier afresh follows the order
       * of the session's release and the raise, which is why the row counts no start: it reads the tier running once the view's exit has settled, and every start
       * matched by an end once a later away has ended it.
       */
      it('ends a view at home on its kept tier and holds the tier running once the view\'s exit has settled, its source stated away and then available in '
        + 'one turn, and ends the tier at a later away, the plugin hearing as many ends of the tier as starts', async () => {
        const { accessory, camera, delegate, pending } = keptCamera()
        const running = (): number => streamsOf(delegate, KEPT_TIER).length - endsOf(delegate, KEPT_TIER)

        pending.resolve()
        await alone(accessory)

        const service = accessory.getServiceById(Service.CameraMultiTierRTPStreamManagement, SENSOR_UUID.toLowerCase()) as CameraMultiTierRTPStreamManagement
        const from = await endpoint()
        const connection = buildEmitterConnection()
        const base = udpSockets()
        const answer = await streaming(service, connection, from, KEPT_TIER)

        camera.updateSourceState('away')
        camera.updateSourceState('available')
        await settle()
        await until(() => udpSockets() === base)
        await settle()

        const held = running()

        expect(await end(service, connection, answer.sessionIdentifier)).toBe(RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER)

        camera.updateSourceState('away')
        await settle()

        expect([
          held,
          running(),
        ]).toEqual([1, 0])
      })
    })
  })
})

describe('a camera replaced or removed with a view at home open on its published accessory', () => {
  // The order each row reads: the views' ends, the streams' starts and cleanups, and the call's own marks.
  const log: string[] = []

  afterEach(() => {
    log.splice(0)
  })

  /* A camera over the fixture's sensor whose delegate logs each start and its cleanup under the label given and then runs what the row hands it, keeping
   * tier 1 running where the row says, and whose listener logs each view's end. It is torn down as the row ends.
   */
  function camera(label: string, keepRunning = false, started: () => void = () => undefined): CameraController {
    const delegate = scriptedTierDelegate()

    delegate.tierDemandStarted.mockImplementation(async (stream) => {
      log.push(`${label} start ${stream.tier.id}`)
      stream.defer(() => void log.push(`${label} cleanup ${stream.tier.id}`))
      started()
    })

    const made = new CameraController(capabilitiesCameraOptions({
      videoSensors: [
        {
          ...SENSOR,
          tiers: SENSOR.tiers.map(tier => keptRunning(tier, keepRunning && (tier.id === 1))),
        },
      ],
      streaming: { delegate },
    }))

    made.on('live-view-ended', () => void log.push(`${label} live-view-ended`))
    onTestFinished(() => made.handleControllerRemoved())

    return made
  }

  // The accessory published through the advertiser the suite mocks with the camera configured, and a view at home started on its tier 1, its Start's status
  // answered.
  async function viewed(first: CameraController, accessory = new Accessory('Camera', uuid.generate(crypto.randomUUID()))): Promise<RTPStreamingStatus> {
    accessory.configureController(first)
    onTestFinished(async () => {
      await accessory.destroy()
    })
    await accessory.publish({
      advertiser: MDNSAdvertiser.BONJOUR,
      category: Categories.CAMERA,
      pincode: '031-45-154',
      username: Array.from(crypto.randomBytes(6), octet => octet.toString(16).padStart(2, '0').toUpperCase()).join(':'),
    })
    const service = accessory.getService(Service.CameraMultiTierRTPStreamManagement) as CameraMultiTierRTPStreamManagement
    const connection = buildEmitterConnection()
    const sessionIdentifier = crypto.randomUUID()

    await prepare(service, connection, await endpoint(), sessionIdentifier)

    const status = await start(service, connection, sessionIdentifier)

    await settle()

    return status
  }

  it('tells the view\'s end to the running camera inside a replacement, and ends its stream before the replacement starts the tier', async () => {
    const first = camera('first')
    const accessory = new Accessory('Camera', uuid.generate(crypto.randomUUID()))

    expect(await viewed(first, accessory)).toBe(RTPStreamingStatus.SUCCESS)

    log.push('call')
    accessory.replaceController(first, camera('second', true))
    log.push('returned')

    expect(log.slice(log.indexOf('call'))).toEqual([
      'call',
      'first live-view-ended',
      'first cleanup 1',
      'second start 1',
      'returned',
    ])
  })

  it('tells the view\'s end, then ends its stream, before a removal returns', async () => {
    const first = camera('first')
    const accessory = new Accessory('Camera', uuid.generate(crypto.randomUUID()))

    expect(await viewed(first, accessory)).toBe(RTPStreamingStatus.SUCCESS)

    log.push('call')
    accessory.removeController(first)
    log.push('returned')

    expect(log.slice(log.indexOf('call'))).toEqual([
      'call',
      'first live-view-ended',
      'first cleanup 1',
      'returned',
    ])
  })

  it('refuses a replacement, a configure and a removal inside the view\'s end a replacement tells, and the replacement stands', async () => {
    const first = camera('first')
    const second = camera('second')
    const accessory = new Accessory('Camera', uuid.generate(crypto.randomUUID()))

    expect(await viewed(first, accessory)).toBe(RTPStreamingStatus.SUCCESS)
    const refusals: string[] = []
    const attempt = (call: () => void): void => {
      try {
        call()
      } catch (error) {
        refusals.push((error as Error).message.replace(/^\[.*?\] /, ''))
      }
    }

    first.on('live-view-ended', () => {
      attempt(() => accessory.replaceController(second, camera('third')))
      attempt(() => accessory.configureController(camera('fourth')))
      attempt(() => accessory.removeController(first))
    })
    accessory.replaceController(first, second)

    expect(refusals).toEqual(['replaceController', 'configureController', 'removeController'].map(method => `${method} was called while HAP-NodeJS was calling `
      + 'a controller of the accessory. Call it on a later turn.'))
    // @ts-expect-error: private access
    expect(accessory.activeCameraController).toBe(second)
  })

  it('allows a replacement inside the tier\'s start a view\'s Start raised, which prints nothing a turn later', async () => {
    const warn = vi.spyOn(console, 'warn')
    const error = vi.spyOn(console, 'error')
    const second = camera('second')
    const thrown: unknown[] = []
    const accessory = new Accessory('Camera', uuid.generate(crypto.randomUUID()))
    // The view's start of its tier replaces the camera, a call of the plugin's made outside every call HAP-NodeJS makes into a controller.
    const first = camera('first', false, () => {
      try {
        accessory.replaceController(first, second)
      } catch (cause) {
        thrown.push(cause)
      }
    })

    // The hub's Start reads its session unknown, since the session left with the camera within the start.
    expect(await viewed(first, accessory)).toBe(RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER)
    await new Promise(resolve => setImmediate(resolve))
    await settle()

    expect(thrown).toEqual([])
    // @ts-expect-error: private access
    expect(accessory.activeCameraController).toBe(second)
    expect([warn.mock.calls, error.mock.calls]).toEqual([[], []])
  })
})
