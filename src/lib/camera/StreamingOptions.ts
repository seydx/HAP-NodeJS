import type { Buffer } from 'node:buffer'

import type { CameraBufferRecordingOptions, CameraRecordingTierIds } from '../controller/index.js'
import type { CameraSensorIntent, CameraVideoStreamCapabilities, SensorConfiguration, SensorDimensions } from './capabilities/cameraSensors.js'
import type { SupportedAudioStreamTiersPayload, SupportedVideoStreamTiersPayload, VideoStreamTier } from './capabilities/streamTiers.js'
import type { MotionZones } from './MotionZonesManagement.js'
import type { CameraChangeReason } from './OperatingModePolicy.js'

import { counted } from '../util/counted.js'
import * as uuid from '../util/uuid.js'
import { CAMERA_SENSOR_INTENT_VALUES, CameraSensorType } from './capabilities/cameraSensors.js'
import {
  CAMERA_VIDEO_QUALITY_VALUES,
  CameraVideoQuality,
  encodeSupportedAudioStreamTiers,
  encodeSupportedVideoStreamTiers,
  TieredAudioBitDepth,
  TieredAudioCodecType,
  TieredAudioSampleRate,
  TieredVideoCodecType,
} from './capabilities/streamTiers.js'

/**
 * A medium of a tier's stream, its picture or its sound, which the library reads from the stream and sends on runs of its own.
 */
export type StreamTierMedium = 'audio' | 'video'

/**
 * What a tier's stream has carried since its demand started, its picture and its sound together: the RTP packets the library sent the tier's RTP sessions,
 * summed over them, and the consumers the tier serves. A consumer the library hands whole frames is counted among the consumers and in none of the packet
 * counts.
 *
 * @group Camera
 */
export interface TierStreamStatistics {
  /**
   * The RTP packets the library cut from the stream's picture and sound and sent the tier's RTP sessions, one for each packet and session.
   */
  readonly packets: number
  /**
   * The bytes of those packets, their RTP headers included.
   */
  readonly bytes: number
  /**
   * Each sample of the stream the library refused, counted once, and each packet an RTP session's send refused under pressure, one for each packet and
   * session.
   */
  readonly drops: number
  /**
   * Every join of the tier's stream, of every kind: each RTP session once for each medium it takes, each consumer it hands whole frames, and the
   * library's own hold of the tier, which joins with no consumer.
   */
  readonly consumers: number
}

/**
 * One encoded frame of a tier's stream, in the form the library sends it, read from one sample of the stream's picture or its sound.
 */
export interface TierFrame {
  /**
   * The frame's bytes. A video frame is its HEVC NAL units in decode order, each behind its length in four octets, big-endian, with a keyframe's parameter
   * sets before its picture: a keyframe that holds each of HEVC's video, sequence and picture parameter sets is its sample's octets, and one that holds
   * fewer takes its stream's whole block of them after its access unit delimiter or at its front. An audio frame is one Opus packet. A consumer reads the
   * bytes before its call returns and never keeps them.
   */
  readonly data: Buffer
  /**
   * The frame's presentation time, the moment its picture or sound was captured, in microseconds on its source's own clock, which picture and sound
   * share: a frame is placed at its time's distance from its run's first, and the distance between a picture and a sound is their source's own, whenever
   * the tier's pacer releases it.
   */
  readonly time: number
  /**
   * Whether a video frame can be decoded with nothing before it.
   */
  readonly keyframe?: boolean
}

// The octets of the big-endian length each NAL unit of a video frame stands behind.
export const FRAME_LENGTH_SIZE = 4

// The octets of HEVC's NAL unit header, which every unit of a video frame opens with, and the mask of the unit's type, which the header's first octet
// carries in the six bits below its top bit (ITU-T H.265 7.3.1.2).
export const HEVC_HEADER_LENGTH = 2
export const HEVC_TYPE_MASK = 0x3F

/**
 * How a plugin registers what it makes on a handle the library gives it, for something whose life the library decides: the plugin registers each resource
 * as it makes it, and the library releases every registration once, where the handle's life ends, whichever way it ends, and the plugin releases none of
 * it itself.
 *
 * The release calls each cleanup in that one call, newest first, through the library's guard, and awaits none: a throw, or the rejection of a promise a
 * cleanup answers, is a `plugin-failure` problem on the camera's channel, printed where nothing subscribes, and every other cleanup is still called. A
 * cleanup's answer is read for a promise's rejection alone, and a cleanup that answers a promise carries on past that call. A plugin that needs one
 * cleanup finished before another begins registers one function that awaits the first and then calls the second. A registration made once the release has
 * begun is released in a turn of its own, never inside the call that registers it: the line after it always runs first. The platform's
 * `AsyncDisposableStack` differs here, since it awaits each cleanup before the next and refuses a registration once it is disposed. A value with neither
 * dispose method, or a `defer` of no function, throws a `TypeError`.
 *
 * `use` and `defer` are called on their handle, as `stream.use(...)` and `talker.defer(...)` are, and one taken off a tier's stream and called alone throws
 * a `TypeError`, as a method taken off the platform's stack does.
 *
 * Nothing registered is taken back. A plugin that replaces its source at a reconnect registers one function, once, that stops whichever source is
 * current, rather than each source it makes, which would keep every earlier source for the handle's life.
 *
 * @group Camera
 */
export interface ResourceScope {
  /**
   * Registers a disposable, which the library disposes at the release through its `[Symbol.asyncDispose]` where it has one and its `[Symbol.dispose]`
   * otherwise, as `await using` chooses, the method read as the value is registered and called on the value. A resource is made and registered in one
   * line. Null and undefined register nothing. A value with neither method throws a `TypeError` and registers nothing.
   * @param value - The disposable, or null or undefined.
   * @returns The value, unchanged.
   */
  use<T extends AsyncDisposable | Disposable | null | undefined>(value: T): T
  /**
   * Registers a function, which the library calls with no argument at the release, for what has a stop of its own and no dispose method. A value that is
   * no function throws a `TypeError` and registers nothing.
   * @param release - The function.
   */
  defer(release: () => unknown): void
}

/**
 * Why the library asked for a tier's stream, which the stream's {@link TierStream.reason} carries: `'view'` where a live view at home or from away asked;
 * `'recording'` where a hub's recording asked, which only a tier a camera records on demand states; and `'keepRunning'` where nobody asked and the
 * library keeps the stream running, for a tier the plugin marked {@link CameraVideoTierOptions.keepRunning} or for each buffered tier a camera records.
 *
 * @group Camera
 */
export type TierDemandReason = 'keepRunning' | 'recording' | 'view'

/**
 * The handle a plugin writes one video tier's stream through, valid from the tier's `tierDemandStarted` to the demand's end, where the library releases
 * what was registered on it, as {@link ResourceScope} sets out, after which a write is ignored. The stream carries its tier, the video tier its encoding is
 * for, as the camera settled it. The stream is fragmented MP4, fMP4, the form an encoder or a camera's controller delivers: the initialization segment
 * first, then fragments in the `default_base_moof` layout, whose runs place their data from their own `moof`. Its picture is the stream's first video track, HEVC
 * under an `hvc1` or `hev1` sample entry whose samples write each NAL unit's length in four octets, and its sound is the stream's first Opus track. A
 * stream without an Opus track is a tier without sound. Where the tier's sensor states its audio's {@link CameraAudioTier.source} `'shared'`, the library
 * ignores the Opus track of every tier's stream but the sound's tier's, the one tier whose {@link TierStream.tier} reads `sound` true. A later initialization
 * segment replaces everything read from the one before it. From ffmpeg, that is an fMP4 output with `-movflags empty_moov+default_base_moof`, each fragment
 * cut by duration with `-frag_duration`, at any frame rate, a frame's length in microseconds giving the least delay; fragments written without
 * `default_base_moof` place their data by an absolute file offset, which a stream cannot follow, and fail the tier.
 *
 * A stream states when its pictures were taken with a `prft` box in front of a `moof`: the box's NTP time stands at its media time, a presentation time
 * on the track it names, and states the wall clock of that fragment's pictures and sound, which a recording of the tier is dated from. A box states
 * the clock of the fragment it stands in front of and of no other, and a stream that states its times carries one in front of every fragment. The
 * library keeps one clock for each run of the stream and dates every picture and sound on it: the first time the stream states sets it and the stream's
 * own times carry it on, a later stated time that reads earlier corrects it at once, and one that reads later moves it by no more than 2 milliseconds
 * for each second of video. A stream whose stated times agree with its own times is dated exactly as stated, a fragment with no box in a stream that
 * has stated a time is dated on that clock, and a stream that carries no box keeps its clock the same way, by when each picture arrives. Keeping the
 * stream's stated times true is the plugin's. The library reads a stated time against the computer's clock for one purpose alone, to tell an
 * on-demand recording's lead-up from live video: on a stream whose {@link TierStream.reason} reads `'recording'`, video and
 * sound stated before the start and handed over within 10 seconds of the stream's first sample are lead-up, and so is every sound in a fragment that
 * states no time handed over within those 10 seconds, until the stream's first video that is no lead-up, which means a stream's sound that states no
 * time, written ahead of its first picture, is kept from the viewers of an on-demand recording's start. A stream stated behind the computer's clock
 * therefore holds its live video back from those viewers for up to the same 10 seconds, and then until the stream's next keyframe, and a plugin hands its
 * whole lead-up over within 10 seconds of its stream's first bytes. A box the library cannot read states nothing and fails nothing. From ffmpeg,
 * `-write_prft wallclock` writes the box in front of every fragment from the computer's clock, and `-write_prft pts` states the stream's own times as a
 * date in 1970, which dates every recording there.
 *
 * The library reads the stream as it arrives, with nothing decoded, and makes every RTP packet an RTP session is sent: it times the picture and the sound
 * on one run of times, every tier of a video sensor on the sensor's one clock, puts the initialization segment's parameter sets in each picture keyframe
 * it sends that holds fewer than each of HEVC's video, sequence and picture parameter sets, after its access unit delimiter or at its front, sends one
 * that holds each of them as its sample's octets, and cuts each sample into the tier's packets and numbers them. A run opens at the first sample the pacer
 * sends, picture or sound, which a recording's lead-up never is, from that sample's decode time, and places each sample at its presentation time's
 * distance from that decode time, picture and sound each at its own rate, and the distance between them is the stream's own; a sound timed before that
 * decode time is dropped and counted. A run ends at a discontinuity, at an initialization segment and at a sample timed more than a second ahead of where
 * the one before it of its track and the time since that one arrived put it, with no discontinuity marked, and the next sample opens a later run for
 * picture and sound alike. A viewer at home takes its sound from the tier it started where that tier's `sound` reads true, and otherwise from the
 * sensor's sound tier, which it joins for its sound alone, and a viewer from away takes its sound from the sensor's sound tier, as
 * {@link CameraAudioTier.source} sets out.
 *
 * The tier has one pacer for every viewer, at home and from away. The library keeps each sample in the tier's camera buffer as it arrives, a recording's
 * lead-up among them, which it keeps for the recording and sends to no viewer, and the pacer releases every other sample at the moment it falls due on one
 * schedule, read from the stream's own times and the moments its fragments arrived, as `write` sets out: to every viewer joined then, or to none, a
 * picture to no viewer of the live pictures still waiting for a keyframe, as the paragraph below sets out. A fragment is paced from its last byte: the
 * stream's fragment length sets the delay a viewer sees and how many frames the library holds while it paces them alike, and a plugin that wants a short
 * delay writes short fragments, a frame's length the shortest.
 *
 * A view opens from the camera buffer. A viewer that joins a tier whose buffer keeps a picture keyframe the pacer has released is handed the pictures
 * from the latest such keyframe on, on timestamps that begin past every timestamp the tier has sent and run at many times the stream's speed, lower for a
 * stretch heavier than the specification's heaviest maximum so its burst stays that of a stream at the maximum, each as the live releases reach it and at
 * home as fast as its session's sender has room, and then each picture the pacer releases, which is why its picture starts at once and is level with the live
 * releases within a small fraction of the stretch where its sender has room, while its sound joins the live releases at once. From the pacer's release
 * of a run's first keyframe until the run ends, the tier's stream stops or the buffer passes a ceiling, the buffer keeps a keyframe the pacer has
 * released, however long the pacer holds a newer keyframe back.
 * A viewer that joins a tier whose buffer keeps no keyframe the pacer has released is sent each sound the pacer releases from its join on and no picture
 * before the next keyframe the pacer releases, whether the buffer holds it already or the stream has yet to bring it, and its picture starts at that
 * keyframe. Each run's opening holds every viewer of the live pictures the same way: after a restart a viewer is sent no picture before the run's first
 * keyframe while its sound flows meanwhile, and a view opened from the camera buffer starts at a keyframe already. A viewer still opening when the
 * buffer lets its keyframe go, at a restart, a ceiling or once the pacer has released a later keyframe, carries on from the latest keyframe the pacer
 * has released that the buffer keeps, its timestamps beginning afresh, and with none waits, sent nothing, and opens from the next keyframe as the pacer
 * releases it, which means it is never sent a picture it cannot decode.
 *
 * A viewer's keyframe request, a report of a lost picture or an ask for a full intra frame, at home from its session and from away from its stream, opens
 * the consumer it came through again from the latest keyframe the pacer has released, as a joining viewer opens, once for each keyframe: a lost
 * picture comes back after a replay of a fraction of a second, and no other viewer is touched. A request during the viewer's own opening is passed by,
 * since its opening sends it that stretch already. A request the buffer cannot answer, where it keeps no keyframe the pacer has released or its latest
 * is the one the viewer was last answered from, since a replay that did not take is never sent again, opens nothing, and the viewer's picture comes back
 * at the stream's next keyframe.
 *
 * A tier's stream is expected to stay within its tier's bitrates, those an offered tier advertises and a tier whose use is `'record'` states as its own,
 * its {@link CameraVideoTierOptions.bitrate} on average and its {@link CameraVideoTierOptions.peakBitrate} at its peak. A heavier stream is accepted and
 * never refused, but a view of it can start rough, its recovery from a lost picture can wait for the stream's next keyframe, and its picture can stand
 * behind live. A view's opening and the replay that answers a keyframe request each send the stretch since the latest keyframe the pacer has released,
 * and a replay's size is the stream's rate times the time since that keyframe. A stream that runs past twice its tier's peak over that stretch, read over
 * a second at least, is told of once for its demand, a `stream-fault` problem on the camera's channel under the camera capabilities block's `strict` and
 * a debug event under `HAP-NodeJS:Camera:Tier` otherwise, and a tier whose {@link CameraVideoTierOptions.bitrate} is above the specification's maximum
 * for its resolution is refused under `strict` and accepted with a debug event under `HAP-NodeJS:Camera:Controller` otherwise.
 *
 * @group Camera
 */
export interface TierStream extends ResourceScope {
  /**
   * The video tier the stream is for, its sensor's entry as the camera settled it and froze: its peak at its default where the entry gives none, its
   * `keepRunning` mark as a boolean, its `use` as the camera settled it, `'both'` on a tier the camera records and offers to viewers, `'record'` on a
   * tier it records alone and `'view'` on every other, `recordOnDemand`, true on a tier the camera records on demand and false on every other, its
   * sensor's UUID in lowercase, and `sound`, true on a tier whose stream must carry the sensor's sound: where the sensor's audio states its
   * {@link CameraAudioTier.source} `'tier'` or states none, each tier whose use is not `'record'` and the served tier, and where it states `'shared'`
   * the sound's tier alone, which is how a plugin reads at a start whether to encode Opus for the stream. Every demand of one tier carries the same object.
   */
  readonly tier: Readonly<Required<CameraVideoTierOptions>> & { readonly sensorUUID: string, readonly sound: boolean }
  /**
   * Why the tier's demand was raised, read once as it was raised and left as it is while other joiners come and go: a stream a view raised reads
   * `'view'` whoever joins its tier later. Each buffered tier a camera records has its stream read `'keepRunning'` at every start, and each tier it
   * records on demand has its stream read `'recording'` at each start the library makes while it holds the tier for recording, whether or not the plugin
   * also marked the tier `keepRunning`. A plugin writes a recording's lead-up, video and sound from before the start that its source kept, only on a stream
   * that reads `'recording'`, as {@link TierStream} sets out: lead-up written on any other stream is live video to its viewers.
   */
  readonly reason: TierDemandReason
  /**
   * Writes the stream's next bytes, which may end anywhere in a box. The library keeps each sample in the tier's camera buffer as the write completes its
   * octets and those of every sample the stream places before it, and the tier's one pacer sends it to every consumer of the tier later, a picture to none
   * still waiting for a keyframe, in a turn of its own and never inside this call: a fragment once its last byte is written, its first picture held to the
   * lateness the stream's recent fragments arrived at, by at most a second, and each later sample at its decode time's distance from that picture.
   * A recording's lead-up is kept for the recording and sent to no viewer. A plugin writes each fragment as it has it and the library sends every viewer
   * one steady schedule. A chunk belongs to the library once written: the plugin never changes or reuses it, since the library may keep a view of it. A
   * sample whose octets the library cannot send, a picture whose lengths do not tile it or a sound of no octets, is dropped and counted and reaches no
   * consumer. A sound too long for one packet is dropped and counted as it is cut for the sessions at home alone, and still reaches every other
   * consumer. A picture keyframe whose sample and initialization segment lack HEVC's video, sequence or picture parameter set between them is sent as it
   * stands, with one `stream-fault` problem for such a keyframe. Bytes the library cannot read, a sample whose decode time does not rise past the one
   * before it in its track since the stream's last initialization segment or discontinuity, a stream whose initialization segment holds no video track,
   * and a silence, no picture within the bounds {@link MultiTierStreamingDelegate.tierDemandStarted} sets out whatever sound is written, fail the tier
   * with a `stream-failed` problem saying what was wrong, as {@link TierStream.fail} does, after which nothing more of the stream is sent and every chunk
   * is ignored. A version 0 `tfdt`'s 32-bit decode time that wraps to zero past its last value is no step back: the stream's decode times carry on past
   * the wrap.
   * @param chunk - The bytes.
   */
  write(chunk: Buffer): void
  /**
   * Marks the source's restart, at a reconnect: the octets of a box read so far, a fragment waiting for its media data and a `prft` box waiting for its
   * fragment are dropped, the tracks read stay, and the next sample opens a new run of times for picture and sound alike, a fragment with no decode time
   * of its own counting from zero. Inside a fragment's media data, the samples already read are sent in the pacer's next turn, with every sample of the
   * run still waiting, and the rest of the box is dropped, and the next chunk is read from a box's first octet.
   */
  discontinuity(): void
  /**
   * Sends the pictures that open each run of the stream at once while they arrive faster than they play, as the pictures a source caches up to its latest
   * keyframe do at a start: a view catches up to live as it would on plain RTP, where the pacer otherwise paces them and holds every viewer up to a second
   * behind the stream's arrivals. The first picture arriving at its pace or later ends it, and pacing runs on from there. Call it before the first chunk.
   */
  flushStartBurst(): void
  /**
   * Fails the tier with one `stream-failed` problem on the camera's channel: every holder joined to the tier loses its hold, one still waiting on the
   * tier's start among them, and each view and each tier the library holds stays and asks for the tier again. No RTP session's Start is answered busy
   * for it, a stream failed inside the start among them. From the failure on nothing more of the stream is sent, the samples the pacer had not yet sent
   * among them, and every chunk written is ignored. A failure reported once the demand has ended does nothing, which is why a listener on an encoder's
   * exit may report it: the exit the library's own kill brings arrives after that end.
   * @param reason - Why the tier failed, which the problem's sentence names.
   */
  fail(reason: string): void
  /**
   * What the stream has carried since its tier's demand started.
   * @returns The stream's statistics.
   */
  statistics(): TierStreamStatistics
}

/**
 * One talker's handle, which `talkbackStarted` is handed: the sensor's UUID, and what the plugin registers on it for the talker, such as its decoder, as
 * {@link ResourceScope} sets out. The library releases every registration once where the talker's talkback ends: from away, where the session stops holding
 * the key of a viewer that seals its voice, removed by the hub or dropped past the store's bound; at its session's teardown, at home and from away, where a
 * browser's talker on a view sent without SFrame ends unless it was declined; at home inside a sink's own `write` that ends its session through the
 * camera controller, before that `write` returns, and from away a turn later, at the session's teardown, a `write` that fails its tier's stream ending
 * no session and releasing nothing; and at every decline, after which no packet is written. A viewer whose key the hub removes in one update and writes
 * again in a later one is a new talker, handed a handle of its own, and a key removed and written again within one update keeps its talker.
 *
 * @group Camera
 */
export interface Talker extends ResourceScope {
  /**
   * The UUID of the sensor whose stream the talker talks on, in lowercase.
   */
  readonly sensorUUID: string
}

/**
 * The plugin's receiver of one talker's talkback, the audio a viewer sends while its user talks, from the talker's first talkback packet to the end of its
 * talkback, on a multi-tier stream at home and on a WebRTC stream from a view away from home alike. Each talker takes a sink of its own, at home a
 * controller's session and from away a viewer of the view: talkers at once never share one and a plugin decides who is heard on both paths alike. A
 * plugin that plays one voice at a time takes a sink for every talker and chooses which to play: a decline lasts the talker's whole time in the view and
 * the library asks no second time, which is why a plugin declines only a talker it will never play.
 *
 * A sink is an object with `write`, and the library asks nothing else of it. What the talker's talkback needs released at its end is registered on the
 * {@link Talker}. A sink that carries a dispose method and is not registered on its talker is not disposed, and nothing is reported, since a plugin may
 * share one decoder among talkers. A class with `write` and a dispose method is registered and answered in one line, since `use` answers its value.
 *
 * @example
 * A decoder class whose instance is the sink, registered on its talker, which the library disposes where the talker's talkback ends:
 *
 * ```ts
 * const delegate = {
 *   talkbackStarted: (talker: Talker): TalkbackSink => talker.use(new TalkbackDecoder(talker.sensorUUID)),
 * }
 * ```
 *
 * @group Camera
 */
export interface TalkbackSink {
  /**
   * Takes one talkback packet: a plain RTP packet, header included, carrying {@link TALKBACK_PAYLOAD_TYPE}, the payload type of the sensor's audio, whose
   * format it carries. At home it is the packet exactly as the controller sent it once unprotected, with the controller's SSRC, sequence numbers and
   * timestamps. From away the library writes each packet's RTP header itself, with that payload type, one SSRC for the sink, sequence numbers that run on
   * and the timestamp of the viewer's own packet: a HomeKit viewer's streams count one clock, which is why time not written stays a gap, and a browser's
   * stream counts its own, which a stream it sends on a new SSRC starts afresh. The payload is the viewer's own Opus packet, whose bandwidth and length may
   * change from one packet to the next, a HomeKit viewer's packet holding 40 milliseconds where one at home holds 20, which a decoder reads from each
   * packet. Packets are written as they arrive, which from away can be in clumps well behind their timestamps: a sink that plays live paces by the
   * timestamps. Each packet arrives in a buffer of its own, which the sink may keep, and the library holds no reference to it after the call. The call is
   * synchronous and the library waits for nothing. A sink whose decoder is still starting buffers or drops inside the sink. A throw, or the rejection
   * of a promise it returns, is a `plugin-failure` problem on the camera's channel, printed where nothing subscribes, and the session goes on.
   * @param packet - The packet.
   */
  write(packet: Buffer): void
}

/**
 * The encoder side of multi-tier streaming: the plugin starts and stops each video tier's encoding as consumers come and go, and writes each encoding's
 * stream, picture and sound together, to the tier's {@link TierStream}. The library owns every session. The delegate never sees one, and the sensor's
 * audio tier, which describes the sound the sensor's streams carry, raises no demand of its own. A rejection of the promise a method returns is a
 * `plugin-failure` problem on the camera's channel, printed where nothing subscribes.
 *
 * A tier's joiners are the viewers at home and from away, which the tier's one pacer sends the stream to, and the library itself, which holds a tier
 * with no viewer while the camera is in service, its accessory published and its source not stated away: each buffered tier the camera records while the
 * user's switch allows recording, each tier it records on demand from a hub's recording open while a recording is open or motion is detected, and each
 * tier marked {@link CameraVideoTierOptions.keepRunning} while the user's switch allows streaming. A stream's {@link TierStream.reason} names which of them
 * raised its demand. An opening needs the tier's stream already running, its frames since the latest keyframe its pacer has released kept in its camera
 * buffer: a view starts at once on a tier the library holds, but where that tier holds a recording's lead-up and no live keyframe yet, the view waits for
 * the first live keyframe, while the first viewer of any other tier waits for that tier's stream to start and bring its first keyframe. A plugin marks a tier
 * `keepRunning` when its views should start at once, at the cost of that tier's encoding running while nobody watches, and leaves unmarked a tier whose
 * encoding costs too much to run unwatched.
 *
 * Each tier's encoding is expected to stay within its tier's bitrates, those an offered tier advertises and a tier whose use is `'record'` states as
 * its own. A heavier stream is accepted and never refused, at the cost {@link TierStream} sets out for the views on it.
 *
 * @group Camera
 */
export interface MultiTierStreamingDelegate {
  /**
   * Called when a video tier gains its first joiner, which the stream's {@link TierStream.reason} names, its demand carrying the tier's picture and the
   * sound that comes in its stream. A consumer joins a tier in one step: one of the picture that finds a keyframe the tier's pacer has released in the
   * tier's camera buffer is handed the pictures from the latest such keyframe on and then each picture the pacer releases, and any other is sent each
   * sample the pacer releases from its join on, a picture from the next keyframe, as {@link TierStream} sets out. A stream written inside the call reaches
   * every consumer joined by the time it is released, the one whose join raised the demand among them, an RTP session whose Start raised it too, but for
   * a recording's lead-up, which the recording alone reads. A rejection of the promise refuses the demand: each join waiting on it is refused, the
   * stream ignores every write and what the start registered on it is released. A start not settled within 30 seconds of its call, whoever joined the
   * tier since, is withdrawn: its signal is aborted and every join waiting on it is refused, as at a rejection. No RTP session's Start waits on a start:
   * it is answered once its session has joined the tier.
   *
   * Each view and each tier the library holds that loses its tier, to a refused or withdrawn start or a failed stream, stays and asks for the tier again
   * on the tier's one schedule, which calls this method once a round however many of them wait: the first round a second after the loss, and each later
   * one at twice the wait before it, up to 30 seconds, the wait starting over at each keyframe picture the tier's stream hands over. A round's stream
   * states the reason of the library's own hold wherever that hold waits, and `'view'` otherwise.
   *
   * A started stream is held to its silence bounds, whoever joined the tier: its first picture within 30 seconds of the start's settling, a picture written
   * inside the call counting, and each later picture within 10 seconds of the one before. Sound counts for neither. A stream that misses a bound fails
   * the tier as {@link TierStream.fail} does, each view and each tier the library holds asking for it again, and the first join after the last release
   * raises a fresh demand and calls this method again. The tier's silence is told by one `stream-failed` problem, and by none more until the tier hands
   * over a picture again. A source stated reconnecting through {@link CameraController.updateSourceState} holds a running stream for 30 seconds from the
   * statement, once, until its next picture.
   *
   * The start registers on its stream what it makes, as it makes it, through {@link ResourceScope.use} and {@link ResourceScope.defer}, and the library
   * releases every registration once, where the demand ends, whichever way it ends: as the tier loses its last joiner, at a refused start and at a
   * withdrawal, after which the stream ignores a write. The library ends every demand of a camera as the camera goes out of service, its accessory
   * unpublished, destroyed or taken off its bridge or its source stated away, releasing what each start registered, which is why a plugin writes no shutdown code
   * for it: Homebridge's shutdown unpublishes every accessory before its plugins hear the shutdown event. The start's answer is read for when it settles,
   * and for nothing else: a settled value other than nothing is one `plugin-failure` problem, the delegate's failure, and nothing is released for it,
   * since what a start makes is released through its registration alone. A later start of the same tier can arrive in the turn the last demand's cleanups
   * were called, and the rest of an asynchronous cleanup can overlap it.
   *
   * The signal is aborted only where the library stops waiting on a start still pending, as it withdraws the demand at the start's bound, at a reset, at
   * the camera's removal and as the camera goes out of service, and never once the library has read the start settled, which for a start that answers at
   * once is a microtask after it returns: such a start may leave the signal unread, and one that awaits hands it to what it awaits. A start cut while it
   * is pending has its signal aborted first and then what it registered released, while its own code may still be running: a start whose every wait takes
   * the signal has stopped by then, and one that waits on something that takes no signal calls `signal.throwIfAborted()` after that wait, before it
   * touches what it registered. A rejection that follows that abort raises no problem. A listener on the signal runs outside the library's guard: a
   * throw from it is an uncaught exception that ends the process. A child process started with the signal raises an error when the signal aborts,
   * which ends the process where the plugin listens for no `error` on that child process.
   *
   * @example
   * A start that spawns the tier's encoder and registers the process, which the library kills at the demand's end through its `[Symbol.dispose]`, and
   * that fails the tier where the encoder cannot start or ends by itself. A signal that stops the plugin's process can reach its encoders too, and an
   * encoder's exit can then come before the library has ended its stream: a plugin that has begun its own stop fails no tier for an exit after that.
   *
   * ```ts
   * const delegate = {
   *   tierDemandStarted: (stream: TierStream): void => {
   *     const encoder = stream.use(spawn('ffmpeg', argsFor(stream.tier)))
   *
   *     encoder.on('error', (error: Error) => stream.fail(error.message))
   *     encoder.on('exit', (code, signal) => stream.fail(`The encoder ended with ${signal ?? `code ${code}`}.`))
   *     encoder.stdout.on('data', (chunk: Buffer) => stream.write(chunk))
   *   },
   * }
   * ```
   * @example
   * A start that awaits a camera's feed, handing the wait its signal, and registers the feed's close once it has the feed:
   *
   * ```ts
   * const delegate = {
   *   tierDemandStarted: async (stream: TierStream, signal: AbortSignal): Promise<void> => {
   *     const feed = await camera.openFeed(stream.tier, { signal })
   *
   *     stream.defer(() => feed.close())
   *     feed.on('segment', (segment: Buffer) => stream.write(segment))
   *   },
   * }
   * ```
   * @param stream - The handle the tier's stream is written through, which carries its tier and takes what the start registers.
   * @param signal - Aborted where the library stops waiting on the start while it is pending.
   * @returns Nothing, or a promise of nothing.
   */
  tierDemandStarted(stream: TierStream, signal: AbortSignal): void | Promise<void>
  /**
   * Called once for each talker, at home at a session's first talkback packet and from away at the first packet that says voice of each viewer the library
   * follows, a browser's on a view sent without SFrame among them, with the talker's {@link Talker}, and answers the sink that packet and every later one
   * of that talker is written to, until the talker's talkback ends. At home that packet is the first that authenticates under the controller's audio key,
   * and from away it is the first whose own Opus says voice, by the speech layer's voice flag or the transform layer's silence flag, which a device sends
   * as its talk goes on and before the first word. The silence a viewer sends as a view opens starts nothing. A viewer whose key the hub removes in one
   * update and writes again in a later one is a new talker. While the camera's Speaker is muted the library writes no talkback packet to a sink and starts
   * none, at home and from away: no packet starts a talker, and a sink already started stays started and is written again once the Speaker is unmuted. The
   * call returns at once and takes no signal, since the library waits on nothing it answers. A plugin whose decoder takes time to start buffers or drops
   * inside its sink.
   *
   * The call registers on its talker what it makes for the talker, as it makes it, through {@link ResourceScope.use} and {@link ResourceScope.defer}, and
   * the library releases every registration once where the talker's talkback ends, as {@link Talker} sets out. It answers the sink itself, and every other
   * answer declines talkback for that talker: an answer of nothing, `undefined` among them; a throw, and an answer whose `then` throws when read, each a
   * `plugin-failure` problem on the camera's channel as the call's failure; a promise, reported as such a problem once, which the library never awaits and
   * whose sink it never writes; and an answer with no `write` function, reported as such a problem once. Each decline releases what the call registered,
   * and what a promise's function registers after it is released as it is registered. A declined talker's later talkback packets are dropped, and a
   * decline lasts the talker's whole time in the view, at home its session and from away for as long as the session holds a sealing viewer's key, a key
   * replaced under its ID included, or a browser's whole view, and the library asks no second time. A delegate without this method takes no talkback at
   * all. A camera publishes its Speaker exactly when its delegate has this method: a controller at home offers talkback to that camera, and a plugin builds
   * each camera's delegate with the method where the camera has a speaker and without it elsewhere.
   *
   * @example
   * A delegate given the method only for a camera that has a speaker, which means a camera without one publishes no Speaker:
   *
   * ```ts
   * const delegate: MultiTierStreamingDelegate = {
   *   tierDemandStarted: async (stream: TierStream, signal: AbortSignal): Promise<void> => await device.openFeed(stream, { signal }),
   * }
   *
   * if (device.hasSpeaker) {
   *   delegate.talkbackStarted = (talker: Talker): TalkbackSink => talker.use(new TalkbackDecoder(talker.sensorUUID))
   * }
   * ```
   * @example
   * A decoder class whose instance is the sink, registered on the talker and answered in one line:
   *
   * ```ts
   * const delegate = {
   *   talkbackStarted: (talker: Talker): TalkbackSink => talker.use(new TalkbackDecoder(talker.sensorUUID)),
   * }
   * ```
   * @example
   * A decoder with a stop of its own, registered on the talker, and a sink that writes to it:
   *
   * ```ts
   * const delegate = {
   *   talkbackStarted: (talker: Talker): TalkbackSink => {
   *     const decoder = startDecoder(talker.sensorUUID)
   *
   *     talker.defer(() => decoder.stop())
   *
   *     return { write: (packet: Buffer) => decoder.send(packet) }
   *   },
   * }
   * ```
   * @param talker - The talker's handle, which carries the sensor's UUID and takes what the call registers.
   * @returns The talker's sink, or `undefined` to decline.
   */
  talkbackStarted?(talker: Talker): TalkbackSink | undefined
  /**
   * Called as each view from away is offered, and answers the bitrate that view's offer states for its tiers, in kbps by the tier's ID. A viewer from away
   * budgets by the bitrate its offer states and climbs only to a tier whose stated bitrate its connection's budget holds, which is why a plugin that knows
   * what a tier's source really sends states that here: a tier stated above its stream is passed over by a viewer that could carry it, and one stated below
   * hands a viewer more than its connection carries. The answer reaches that one offer alone. A hub at home reads each tier's
   * {@link CameraVideoTierOptions.bitrate} from the published tiers, which no answer changes.
   *
   * The call runs while the offer gathers its candidates, and the offer waits on it for at most a second. The offer states a tier at its own bitrate where
   * the answer leaves the tier out or gives no positive, finite number for it, and every tier where the delegate has no such method, where the call throws or
   * rejects or answers no `Map`, each a `plugin-failure` problem on the camera's channel, and where it does not answer within the second. The signal is
   * aborted at that second and as the session ends during its offer. A stated bitrate is rounded up to a whole kbps.
   *
   * @example
   * A delegate that states each tier at the rate its source sent over the last half minute, which its own measurement keeps, and a tier it has no rate for
   * at the bitrate the tier was published with:
   *
   * ```ts
   * const delegate: MultiTierStreamingDelegate = {
   *   tierDemandStarted: stream => startEncoder(stream),
   *   viewBitrates: async () => new Map(await Promise.all(tiers.map(async tier => [tier.id, await measuredKbps(tier)] as const))),
   * }
   * ```
   * @param sensorUUID - The video sensor the view streams from.
   * @param sessionIdentifier - The view's WebRTC session.
   * @param signal - Aborted as the offer stops waiting on the call.
   * @returns The bitrate to state, in kbps by the tier's ID, or a promise of it.
   */
  viewBitrates?(sensorUUID: string, sessionIdentifier: string, signal: AbortSignal): ReadonlyMap<number, number> | Promise<ReadonlyMap<number, number>>
}

/**
 * What the camera uses a video tier for, which the tier's {@link CameraVideoTierOptions.use} states: `'view'` offers it to viewers and records it
 * never, `'record'` records it and offers it to no viewer, and `'both'` offers it to viewers and records it.
 *
 * @group Camera
 */
export type CameraTierUse = 'both' | 'record' | 'view'

/**
 * Every member a video tier of a video sensor states: an encoding of the sensor's picture the plugin runs while the tier has a joiner and writes to the
 * tier's {@link TierStream}, what the camera uses it for and how its stream is supplied. A plugin's own type of a tier extends this interface, since a
 * sensor's `tiers` take the form {@link CameraVideoTier}, a union of each use with the supply members that use takes, which no interface can extend.
 *
 * @group Camera
 */
export interface CameraVideoTierOptions {
  /**
   * The tier's identifier, a whole number each tier of the sensor holds alone. The library derives the capability's UUID from it and the sensor's UUID,
   * which is why a tier keeps its identifier for as long as it stays the same encoding.
   */
  id: number
  /**
   * The width of the tier's picture, in pixels.
   */
  width: number
  /**
   * The height of the tier's picture, in pixels.
   */
  height: number
  /**
   * The frames a second the tier's picture runs at.
   */
  frameRate: number
  /**
   * The tier's target average bitrate, in kbps.
   */
  bitrate: number
  /**
   * The tier's quality, how a controller ranks it among the sensor's tiers.
   */
  quality: CameraVideoQuality
  /**
   * The tier's peak bitrate, in kbps: by default the specification's maximum for the tier's resolution where the bitrate is at or under it, and the
   * bitrate where the resolution is in no class the specification lists or the bitrate is above that maximum. The camera controller's constructor throws
   * a `TypeError` for a peak below the bitrate.
   */
  peakBitrate?: number
  /**
   * Whether the library holds the tier while the user's switch allows streaming and the camera is in service, its accessory published and its source
   * not stated away, raising its demand through `tierDemandStarted` with no viewer, its stream's {@link TierStream.reason} reading `'keepRunning'` unless
   * a recording on demand holds the tier too, and asking for it again after a failure, as it holds each buffered tier the camera records while the user's
   * switch allows recording and the camera is in service. A camera whose served tier is on demand serves a hub's recording at once from the latest keyframe
   * of that tier where it is marked. A tier left unmarked is raised only on demand. `false` by default. A tier whose use is `'record'` takes none, since
   * no viewer takes it and a prebuffer keeps a recorded tier running: the types refuse it there, and the camera controller's constructor throws a
   * `TypeError` for one given there at any value.
   */
  keepRunning?: boolean
  /**
   * What the camera uses the tier for: `'view'` offers it to viewers at home and from away and records it never, `'record'` records it and offers it to
   * no viewer, and `'both'` does both. Left out, the tier follows the camera: `'both'` on the video sensor the camera capabilities block's `recording`
   * option records, the first by default, and `'view'` on every other sensor. Where `recording` is `false`, a tier whose use is `'both'` is viewed and
   * one whose use is `'record'` is used for nothing, which one `tier-unused` debug event under `HAP-NodeJS:Camera:Controller` tells, and turning
   * recording off and on changes no stream tier list.
   *
   * A tier whose use is `'record'` is offered nowhere: it is in neither stream service's list of stream tiers, it is no capability in Camera Capabilities
   * and no layer of a view from away, and a Start that names it is refused as one naming a tier the sensor does not offer. It is recorded as any recorded
   * tier is: the library holds its stream for recording, it can be the served tier a hub's recording is pulled from, and it is a level of each clip.
   * What it withholds is its picture alone. Where its sensor's audio states its {@link CameraAudioTier.source} `'shared'` and it is the served tier, it
   * is the sound's tier: each view of the sensor joins it for its sound, which runs it for that view where nothing else holds it, its stream's
   * {@link TierStream.reason} then reading `'view'`, and a view from away takes its sound once it runs, asking for it again where it is refused or
   * fails. A recording served from such a tier on demand then opens at once only while a view holds the tier for its sound. A plugin that can hand Opus
   * inside every tier's stream leaves `source` at `'tier'`, where no view reads such a tier.
   *
   * The camera controller's constructor throws a `TypeError` for a value that is none of these and for a sensor whose every tier's use is `'record'`,
   * and, where the camera records, for a use of `'both'` or `'record'` on a sensor it does not record, for a sensor it records whose every tier's use is
   * `'view'` and for two tiers it records of one quality.
   */
  use?: CameraTierUse
  /**
   * Whether a tier the camera records has its stream started at a hub's recording open, and held while a recording is open or Motion Detected reads
   * raised, rather than kept running while recording is allowed. `true` records the tier on demand whatever the camera's `prebuffer`, and `false` or
   * leaving it out has the tier follow the camera: buffered where the camera states a prebuffer, and on demand where it states none. It is read for
   * nothing on a tier the camera does not record. A tier whose use is `'view'` takes none: the types refuse it there, and the camera controller's
   * constructor throws a `TypeError` for one given there at any value, and for a value that is not a boolean.
   */
  recordOnDemand?: boolean
}

/**
 * One video tier of a video sensor, an encoding of the sensor's picture the plugin runs while the tier has a joiner and writes to the tier's
 * {@link TierStream}, in the form a sensor's `tiers` take: each use with the supply members it takes, a tier whose use is `'record'` taking no
 * `keepRunning` and one whose use is `'view'` no `recordOnDemand`. {@link CameraVideoTierOptions} names every member. A tier whose use is not `'record'`
 * is offered to viewers, and the library advertises it to a hub twice, as one of the sensor's stream tiers and as one of its capabilities in Camera
 * Capabilities, both derived from these members. A tier whose use is `'record'` is advertised in neither.
 *
 * A tier built from configuration narrows by its use: a `use` typed as any {@link CameraTierUse} compiles on a tier that states neither supply member,
 * and a tier that states one is built where its use is known to take it, as in each branch of a check on the use.
 *
 * @group Camera
 */
export type CameraVideoTier = (CameraVideoTierOptions & { use?: 'both' })
  | (CameraVideoTierOptions & { use: 'view', recordOnDemand?: never })
  | (CameraVideoTierOptions & { use: 'record', keepRunning?: never })

/**
 * The sound a video sensor's streams carry, Opus at 48 kHz with 16 bits a sample, which the library advertises as the sensor's audio tier and reads from
 * each tier's stream, or from the sound's tier's stream alone, as {@link CameraAudioTier.source} states.
 *
 * @group Camera
 */
export interface CameraAudioTier {
  /**
   * The sound's target average bitrate, in kbps, the plugin's own encoder's.
   */
  bitrate: number
  /**
   * The length of the sound in one packet, in milliseconds, 20 by default.
   */
  packetTime?: number
  /**
   * The sound's channels, one by default.
   */
  channels?: number
  /**
   * Where the sound of the sensor's views comes from. `'tier'`, the default, has each tier's stream carry its own sound as its first Opus track, the
   * stream of a tier whose use is `'record'` excepted where it is not the served tier: nothing reads that tier's sound, and its Opus track is ignored.
   * `'shared'` has one tier's sound, the sound's tier, serve every view of the sensor: the camera's served tier, the best buffered tier it records or the
   * best tier it records where none is buffered, over every tier it records, offered or not, where the sensor holds it, and the sensor's best offered
   * tier otherwise. The Opus track of every other tier's stream is then ignored, and a recording served from the served tier carries that tier's own
   * sound. A served tier whose use is `'record'` runs for a view's sound, as {@link CameraVideoTierOptions.use} sets out. Sound and
   * picture are in exact sync on the sound's tier's own pictures, and only approximate on another tier's pictures, the two lined up by the moment each
   * tier's run opened and not by the media's own times. A view at home of another tier joins the sound's tier for its sound alone: it starts and runs on
   * its own tier, its sound joining as the sound's tier runs, which runs for the view where nothing else holds it, and where the sound's tier is refused,
   * cut or fails, a silence of its pictures among the failures, the view goes on silent, the failure told as that tier's own problem, and asks for that
   * tier again, taking its sound back in the same view. A stream of the sound's tier that carries no Opus track raises one `stream-fault` problem for its
   * demand, and no view of the sensor then has sound.
   *
   * A plugin that can hand Opus inside every tier's stream leaves the setting at `'tier'`, the better path, since each view's sound then comes from the
   * stream of its own pictures. `'shared'` serves a plugin that cannot: it encodes sound for the sound's tier alone and writes every other tier's stream as
   * it has it, reading `stream.tier.sound` at each `tierDemandStarted` to know which streams carry the sound, rather than working the choice out. The camera
   * controller's constructor throws a `TypeError` for a value that is neither.
   */
  source?: 'shared' | 'tier'
}

/**
 * One video sensor of a camera with the camera capabilities block, stated once: the library derives from it the sensor's Sensor Configuration in Camera
 * Capabilities, the stream tiers its stream services advertise and, where it takes zones, its Camera Motion Zones service. The camera lists its sensors in
 * the order the block gives them, the first labelled Primary and the rest Generic, in Camera Capabilities and in its stream services alike, because a
 * controller shows the sensor that comes first. The library fills in each value only it chooses: each sensor's type, one capability for each tier it
 * offers to viewers, HEVC video, Opus audio and both payload types.
 *
 * @group Camera
 */
export interface CameraVideoSensor {
  /**
   * The sensor's UUID, its HomeKit identity, in any case. Derive it from stable device identity, such as a hardware address, and never generate it at
   * startup. The camera controller's constructor throws a `TypeError` for a UUID that is not a UUID and for sensors that share one, the error naming the
   * sensor's index in `videoSensors`.
   */
  uuid: string
  /**
   * The sensor's width and height in pixels, which bound every vertex of its motion zones. The camera controller's constructor throws a `TypeError` for a
   * sensor without them.
   */
  dimensions: SensorDimensions
  /**
   * What the sensor watches, as Camera Capabilities advertises it.
   */
  intent: CameraSensorIntent
  /**
   * The sensor's video tiers, at least one, each identifier once, each stating its use or following the camera's, as
   * {@link CameraVideoTierOptions.use} sets out, and at least one offered to viewers, since each sensor publishes its stream services. The
   * specification asks for at least three offered. The camera controller's constructor throws a `TypeError` for a tier that is not an object, the error
   * naming the tier's index in `tiers`, and for a sensor whose every tier's use is `'record'`.
   */
  tiers: CameraVideoTier[]
  /**
   * The sound the sensor's streams carry, in each tier's stream or in the sound's tier's alone, as its `source` states.
   */
  audio: CameraAudioTier
  /**
   * Applies the zones a hub draws over the sensor to its motion detection, and gives the sensor a Camera Motion Zones service by being present. The
   * library calls it as a plain function, with no receiver: it reads no `this`.
   *
   * It is called at each write of the sensor's Camera Zones or `Active`, a hub's or the plugin's own `setValue`, and awaited, one write at a time in the
   * order the writes arrive. A rejection, or a call still unsettled at the bound the library sets on every awaited delegate call, fails the write and
   * keeps the zones in force. The library also calls it with the zones in force at a restore and at a factory reset without awaiting it. A reset's
   * call can arrive while a write's call is unsettled, and the library makes no call at a start with no saved zones, when `Active` is on and no zone is set.
   *
   * Each call is handed a signal of its own. A write's call's signal is aborted where the library stops waiting on that call: at the write's bound, at a
   * factory reset and at the camera's removal, and at a reset before the reset's own call is made, which is why a plugin hears that a write is not wanted before it
   * hears the defaults. A restore's or a reset's call is handed a signal that never aborts, and every rejection of such a call is a `plugin-failure`
   * problem on the camera's channel. A plugin hands the signal to the work the call awaits and to nothing that outlives the call. A rejection that follows
   * a write's abort raises no problem. A listener on the signal runs outside the library's guard: a throw from it is an uncaught exception that ends
   * the process. A child process started with the signal raises an error when the signal aborts, which ends the process where the plugin listens for
   * no `error` on that child process.
   * @param zones - The zones in force once a write's call settles, or in force already at a restore or a reset.
   * @param reason - `'write'` for a write, `'restore'` for a restore and `'reset'` for a factory reset.
   * @param signal - For a write, aborted where the library stops waiting on the call; for a restore or a reset, never aborted.
   */
  motionZones?: (zones: MotionZones, reason: CameraChangeReason, signal: AbortSignal) => Promise<void>
}

/**
 * One video sensor's tier set, which the options boundary builds from the sensor's entry and the stream internals read: the stream tiers the sensor's
 * services advertise, which are the tiers it offers to viewers, the encoding and the entry of each tier the camera uses, as the boundary settled them,
 * and whether the camera was given strict, which the camera keeps for its life with the set. A tier whose use is `'record'` is used where the camera
 * records and used for nothing where it records nothing, which leaves it out of the set.
 */
export interface SensorStreamTiers {
  /**
   * The sensor's UUID, in lowercase.
   */
  sensorUUID: string
  /**
   * The sensor's video stream tiers, those it offers to viewers, every used tier whose use is not `'record'`, in the sensor's order.
   */
  videoStreamTiers: SupportedVideoStreamTiersPayload
  /**
   * Each used tier's encoding in the stream tier form by its identifier, in the sensor's order: an offered tier's the very object `videoStreamTiers`
   * advertises, and a tier whose use is `'record'` an object of its own, which no list advertises. Whatever reads a tier's resolution, frame rate or
   * bitrate reads it here.
   */
  encodings: ReadonlyMap<number, VideoStreamTier>
  /**
   * The sensor's audio stream tier, exactly one.
   */
  audioStreamTiers: SupportedAudioStreamTiersPayload
  /**
   * Where the sound of the sensor's views comes from, as its audio states it, `'tier'` where it states none.
   */
  audioSource: 'shared' | 'tier'
  /**
   * The identifier of the sensor's sound tier, the tier a view from away takes its sound from: under `'shared'` the camera's served tier, the best
   * buffered recorded tier or the best recorded tier where none is buffered, offered or not, where the sensor holds it and the sensor's best offered tier
   * otherwise, and under `'tier'` the sensor's best offered tier.
   */
  soundTierId: number
  /**
   * Each used tier's entry by its identifier, in the sensor's order, settled and frozen: its peak at its default where none is given, `keepRunning` as a
   * boolean, `use` as the camera settled it, `'both'` or `'record'` on each tier the camera records and `'view'` on every other, `recordOnDemand` true on
   * each tier the camera records on demand and false on every other, the sensor's UUID in lowercase, and `sound`, true on a tier whose stream must carry
   * the sensor's sound: the sound's tier, and under `'tier'` each tier whose use is not `'record'` and the served tier.
   */
  tiers: ReadonlyMap<number, TierStream['tier']>
  /**
   * Whether the camera was given strict, under which a tier's stream that runs past twice its tier's peak over the stretch a view opens on,
   * read over a second at least, raises one `stream-fault` problem for its demand rather than writing a debug event.
   */
  strict: boolean
}

/**
 * A camera's multi-tier streaming: one delegate for every tier of every video sensor, and the bound on each sensor's sessions.
 *
 * @group Camera
 */
export interface MultiTierStreamingOptions {
  /**
   * The delegate every sensor's tiers report their demand to.
   */
  delegate: MultiTierStreamingDelegate
  /**
   * The most sessions each video sensor's service holds at once, prepared or streaming: a positive integer, 5 by default, the specification's floor. A
   * value below the floor is taken as given, with a debug event under `HAP-NodeJS:Camera:Controller`, and refused under the camera capabilities block's
   * `strict`.
   */
  maxSessions?: number
}

/**
 * The reason a hub gives for a resource request, which a plugin reads through `api.hap`, as in `hap.ResourceRequestReason.EVENT`.
 *
 * @group Camera
 */
export enum ResourceRequestReason {
  /**
   * The reason describes periodic resource requests.
   * In the example of camera image snapshots those are the typical preview images every 10 seconds.
   */
  PERIODIC = 0,
  /**
   * The resource request is the result of some event.
   * In the example of camera image snapshots, requests are made due to e.g. a motion event or similar.
   */
  EVENT = 1,
}

/**
 * The newest keyframe of a video sensor's best running tier, as a movie of that one picture. The library keeps the movie and hands the same one again
 * while that keyframe is the newest, which is why a plugin reads its bytes and never changes them.
 *
 * @group Camera
 */
export interface CameraKeyframe {
  /**
   * An MP4 of the one HEVC picture: an initialization segment and one fragment holding the keyframe.
   */
  readonly movie: Buffer
  /**
   * The picture's width in pixels, from the stream's description.
   */
  readonly width: number
  /**
   * The picture's height in pixels, from the stream's description.
   */
  readonly height: number
  /**
   * The picture's age in milliseconds since it arrived.
   */
  readonly age: number
}

/**
 * One snapshot a hub asks of a camera with the camera capabilities block, as the block's snapshot function is handed it, over the data stream or a
 * resource request alike.
 *
 * @group Camera
 */
export interface CameraSnapshotRequest {
  /**
   * The picture's width in pixels, a positive whole number.
   */
  readonly width: number
  /**
   * The picture's height in pixels, a positive whole number.
   */
  readonly height: number
  /**
   * The reason the hub gives for the snapshot, where it gives one.
   */
  readonly reason?: ResourceRequestReason
  /**
   * The UUID of the video sensor the snapshot shows, the camera's first, in lowercase.
   */
  readonly sensorUUID: string
  /**
   * The newest keyframe of that sensor's best running tier, as the camera controller's `latestKeyframe` answers it, where the library holds one: none
   * from a tier for as long as its newest keyframe is a recording's lead-up, which lasts past the lead-up's end until the tier's first live keyframe.
   */
  readonly keyframe?: CameraKeyframe
}

/**
 * The part of a snapshot's request that each of the library's fetches of a picture carries, the asked size and the hub's reason, a type of the library's
 * own that the camera barrel does not name.
 */
export type SnapshotFetchRequest = Pick<CameraSnapshotRequest, 'height' | 'reason' | 'width'>

/**
 * Why the snapshot gate of a camera with the camera capabilities block refuses a snapshot, a cause each path answers with a status of its own:
 * `not allowed` while streaming is not allowed or the user switched off the kind the request names, and `out of service` while the camera is out of
 * service. A type of the library's own that the camera barrel does not name.
 */
export type SnapshotRefusal = 'not allowed' | 'out of service'

/**
 * Whether a snapshot's asked size is one a picture can have, a width and a height that are each a positive whole number of pixels. A camera with the camera
 * capabilities block refuses a snapshot of any other size before its snapshot function is called, over the data stream and a resource request alike.
 * @param width - The asked width.
 * @param height - The asked height.
 * @returns Whether the width and the height are each a positive whole number.
 */
export function isPictureSize(width: number, height: number): boolean {
  return [width, height].every(size => Number.isInteger(size) && (size > 0))
}

/**
 * What the options boundary answers for a camera's video sensors, each sensor in the plugin's order.
 */
export interface ValidatedVideoSensors {
  /**
   * Each sensor's Sensor Configuration, the first Primary and the rest Generic, which the sensor registry encodes.
   */
  readonly configurations: SensorConfiguration[]
  /**
   * Each sensor's tier set.
   */
  readonly tierSets: SensorStreamTiers[]
  /**
   * Each zoned sensor's `motionZones` function, by the sensor's UUID in lowercase.
   */
  readonly motionZones: ReadonlyMap<string, NonNullable<CameraVideoSensor['motionZones']>>
  /**
   * The recorded sensor, by its UUID in lowercase, its recorded tiers, the supply of each and its served tier: the sensor the block's recording option
   * names, the first where it names none; each tier of that sensor whose use is `'both'` or `'record'`, stated or followed, in the sensor's order; each
   * recorded tier's prebuffer in milliseconds by its identifier, the camera's stated prebuffer on a buffered tier and 0 on a tier on demand; the served
   * tier, which a hub's recording is served from, the best buffered tier by {@link bestStreamTier} or the best recorded tier where none is buffered, read
   * over every recorded tier's encoding, offered or not; and the camera's prebuffer, the served tier's, which is the camera's stated prebuffer where a
   * recorded tier is buffered and 0 otherwise. Every reader of the recorded tiers and of their supply reads this one answer, which is absent for a camera
   * whose recording option is `false`, since it records nothing.
   */
  readonly recorded?: {
    readonly prebuffer: number
    readonly prebuffers: ReadonlyMap<number, number>
    readonly sensorUUID: string
    readonly served: number
    readonly tierIds: CameraRecordingTierIds
  }
  /**
   * The most sessions each sensor's multi-tier service holds, the block's own or the specification's floor by default, which each management takes.
   */
  readonly maxSessions: number
  /**
   * The sentence of each minimum of the specification the configuration falls below, in the order they are read, which the camera controller reads once
   * every refusal of its options has passed.
   */
  readonly minimums: readonly string[]
  /**
   * Each tier used for nothing, by its sensor's UUID in lowercase and its identifier, in the plugin's order: a tier whose use is `'record'` on a camera
   * whose recording option is `false`, which is validated as every tier is and enters no tier set. The camera controller tells of each with one debug
   * event once every refusal of its options has passed.
   */
  readonly unused: readonly { readonly sensorUUID: string, readonly tierId: number }[]
}

/**
 * The payload type of every talkback packet a {@link TalkbackSink} is written, and of the sound of every stream a video sensor's services send, from RFC
 * 3551's dynamic range: the one payload type a plugin's talkback decoder states.
 *
 * @group Camera
 */
export const TALKBACK_PAYLOAD_TYPE = 110

// The payload type of every video tier's picture, from RFC 3551's dynamic range, and the identifier of each sensor's one audio tier.
const VIDEO_PAYLOAD_TYPE = 99
const AUDIO_TIER_IDENTIFIER = 1

// A sensor's audio packet time in milliseconds and its channels, where its entry gives neither: the specification's own.
const DEFAULT_PACKET_TIME = 20
const DEFAULT_CHANNELS = 1

// The specification's floor of simultaneous RTP sessions per video sensor, and the default capacity of each sensor's service.
export const MINIMUM_SESSIONS = 5

// The prebuffer of a camera whose recording option states `true`, and the longest one it may state, in milliseconds.
const DEFAULT_PREBUFFER = 5000
const LONGEST_PREBUFFER = 30 * 1000

type ResolutionClass = '4K' | '2K' | '1080p' | '720p' | '360p or 240p'

interface ResolutionLimit {
  readonly resolutionClass: ResolutionClass
  readonly maximumKbps: number
}

// The resolution classes the specification lists, each with every resolution it names for the class and the class's maximum bitrate in kbps. A tier at a
// resolution outside them carries no class and no maximum.
const RESOLUTION_CLASSES: readonly (ResolutionLimit & { readonly resolutions: string })[] = [
  { resolutionClass: '4K', maximumKbps: 5000, resolutions: '3840x2160 2160x3840 2880x2160 2400x3200 2880x2880 3200x2400' },
  { resolutionClass: '2K', maximumKbps: 3000, resolutions: '2560x1440 1440x2560 2048x1536 1536x2048 1920x1920' },
  { resolutionClass: '1080p', maximumKbps: 1800, resolutions: '1920x1080 1080x1920 1600x1200 1200x1600 1440x1440' },
  { resolutionClass: '720p', maximumKbps: 800, resolutions: '1280x720 720x1280 1440x1080 960x1280 1080x1080' },
  { resolutionClass: '360p or 240p', maximumKbps: 190, resolutions: '640x360 360x640 640x480 480x640 480x480 480x360 427x240 320x240' },
]

// The specification's heaviest maximum, the highest any resolution class allows, in kbps: the rate an opening's burst is held to a multiple of.
export const HEAVIEST_MAXIMUM_KBPS = Math.max(...RESOLUTION_CLASSES.map(({ maximumKbps }) => maximumKbps))

const RESOLUTION_LIMITS: ReadonlyMap<string, ResolutionLimit> = new Map(
  RESOLUTION_CLASSES.flatMap(limit => limit.resolutions.split(' ').map(resolution => [resolution, limit] as const)),
)

function resolutionLimit(tier: Pick<VideoStreamTier, 'height' | 'width'>): ResolutionLimit | undefined {
  return RESOLUTION_LIMITS.get(`${tier.width}x${tier.height}`)
}

// A tier's peak where its entry gives none: its class's maximum where the bitrate is at or under it, and the bitrate where it has no class or exceeds it.
function defaultPeak(tier: CameraVideoTierOptions): number {
  const maximum = resolutionLimit(tier)?.maximumKbps

  return (maximum !== undefined) && (tier.bitrate <= maximum)
    ? maximum
    : tier.bitrate
}

// Every use a tier may state.
const TIER_USES: ReadonlySet<string> = new Set<CameraTierUse>(['both', 'record', 'view'])

/* The refusals of one sensor's entry the stream tier codec cannot make for itself, each a TypeError naming its member: tiers missing or empty, audio or its
 * bitrate missing, an audio source that is neither 'shared' nor 'tier', dimensions that are no object, a motionZones that is no function, an intent that is
 * no sensor intent, then for each tier in the sensor's order a tier that is no object, named by its index, two tiers sharing an identifier, a quality
 * that is no video quality, a keepRunning that is no boolean, a use that is none of the uses, a recordOnDemand that is no boolean, a keepRunning given on
 * a tier whose use is 'record', a recordOnDemand given on a tier whose use is 'view', and a peak below its bitrate, and last a sensor whose every tier's
 * use is 'record', which offers a viewer nothing. The sensor's UUID was refused already where it is no UUID, and each sentence names it in lowercase.
 */
function refuseSensor(sensor: CameraVideoSensor): void {
  const sensorUUID = sensor.uuid.toLowerCase()
  const { audio, dimensions, motionZones } = sensor
  // Each tier is read through every member a tier states: a tier read as the union narrows to never inside a check of a member its use refuses, where its
  // identifier cannot be named.
  const tiers: readonly CameraVideoTierOptions[] = sensor.tiers

  if (!Array.isArray(tiers) || (tiers.length === 0)) {
    throw new TypeError(`The tiers of the video sensor "${sensorUUID}" are missing or empty, but each sensor takes at least one.`)
  }

  if ((typeof audio !== 'object') || (audio === null)) {
    throw new TypeError(`The video sensor "${sensorUUID}" has no audio, which each sensor states with its bitrate.`)
  }

  if (audio.bitrate === undefined) {
    throw new TypeError(`The audio of the video sensor "${sensorUUID}" has no bitrate, which each sensor's audio states.`)
  }

  if ((audio.source !== undefined) && (audio.source !== 'shared') && (audio.source !== 'tier')) {
    throw new TypeError(`The audio of the video sensor "${sensorUUID}" takes a source of 'shared' or 'tier', but ${String(audio.source)} is neither.`)
  }

  if ((typeof dimensions !== 'object') || (dimensions === null)) {
    throw new TypeError(`The video sensor "${sensorUUID}" has no dimensions, which each sensor states with its width and height.`)
  }

  if ((motionZones !== undefined) && (typeof motionZones !== 'function')) {
    throw new TypeError(`The motionZones of the video sensor "${sensorUUID}" is not a function.`)
  }

  if (!CAMERA_SENSOR_INTENT_VALUES.has(sensor.intent)) {
    throw new TypeError(`The intent of the video sensor "${sensorUUID}", ${String(sensor.intent)}, is not a sensor intent.`)
  }

  const identifiers = new Set<number>()

  for (const [index, tier] of tiers.entries()) {
    if ((typeof tier !== 'object') || (tier === null)) {
      throw new TypeError(`The tiers of the video sensor "${sensorUUID}" hold an entry at index ${index} that is not an object.`)
    }

    if (identifiers.has(tier.id)) {
      throw new TypeError(`The video sensor "${sensorUUID}" has two tiers with the id ${tier.id}.`)
    }

    identifiers.add(tier.id)

    if (!CAMERA_VIDEO_QUALITY_VALUES.has(tier.quality)) {
      throw new TypeError(`The quality of the tier ${tier.id} of the video sensor "${sensorUUID}", ${String(tier.quality)}, is not a video quality.`)
    }

    if ((tier.keepRunning !== undefined) && (typeof tier.keepRunning !== 'boolean')) {
      throw new TypeError(`The keepRunning of the tier ${tier.id} of the video sensor "${sensorUUID}" is not a boolean.`)
    }

    if ((tier.use !== undefined) && !TIER_USES.has(tier.use)) {
      throw new TypeError(`The use of the tier ${tier.id} of the video sensor "${sensorUUID}", ${String(tier.use)}, is not 'view', 'record' or 'both'.`)
    }

    if ((tier.recordOnDemand !== undefined) && (typeof tier.recordOnDemand !== 'boolean')) {
      throw new TypeError(`The recordOnDemand of the tier ${tier.id} of the video sensor "${sensorUUID}" is not a boolean.`)
    }

    if ((tier.use === 'record') && (tier.keepRunning !== undefined)) {
      throw new TypeError(`The tier ${tier.id} of the video sensor "${sensorUUID}" takes no keepRunning, since its use is 'record' and no viewer takes it: a `
        + 'prebuffer keeps a recorded tier running.')
    }

    if ((tier.use === 'view') && (tier.recordOnDemand !== undefined)) {
      throw new TypeError(`The tier ${tier.id} of the video sensor "${sensorUUID}" takes no recordOnDemand, since its use is 'view' and the camera does not `
        + 'record it.')
    }

    if ((tier.peakBitrate !== undefined) && (tier.peakBitrate < tier.bitrate)) {
      throw new TypeError(`The peakBitrate of the tier ${tier.id} of the video sensor "${sensorUUID}", ${tier.peakBitrate} kbps, is below its bitrate of `
        + `${tier.bitrate} kbps.`)
    }
  }

  if (tiers.every(({ use }) => use === 'record')) {
    throw new TypeError(`The video sensor "${sensorUUID}" offers a viewer no tier, since the use of each of its tiers is 'record', but each sensor offers at `
      + 'least one.')
  }
}

// A video quality as a plugin names it, by its member of the constant set.
function qualityName(quality: CameraVideoQuality): string {
  return `CameraVideoQuality.${Object.entries(CameraVideoQuality).find(([, value]) => value === quality)![0]}`
}

/* The prebuffer a camera's recording option states, in milliseconds: 0 where it is left out, `false` or 0, which records every tier on demand, the
 * default where it is `true`, and a whole number up to the longest as given. Any other value is refused with a TypeError naming it.
 */
function statedPrebuffer(prebuffer: unknown): number {
  if ((prebuffer === undefined) || (prebuffer === false)) {
    return 0
  }

  if (prebuffer === true) {
    return DEFAULT_PREBUFFER
  }

  if ((typeof prebuffer !== 'number') || !Number.isInteger(prebuffer) || (prebuffer < 0) || (prebuffer > LONGEST_PREBUFFER)) {
    throw new TypeError(`The prebuffer of the camera capabilities block's recording option, ${String(prebuffer)}, is neither a boolean nor a whole number of `
      + `milliseconds from 0 to ${LONGEST_PREBUFFER}.`)
  }

  return prebuffer
}

/* The recorded sensor, its recorded tiers, the supply of each and its served tier of a camera that records: the sensor the block's recording option
 * names, the first where it names none and read in lowercase as every sensor's UUID is, then the prebuffer it states, then each tier of that sensor whose
 * use is 'both' or 'record', stated or followed, in the sensor's order, which is the order their refusals are read in. Each refusal is a TypeError naming
 * its member and the sensor by its UUID in lowercase, read in this order: a sensor named by anything but a string or that the block does not list, a
 * prebuffer the camera cannot state, a tier of any other sensor whose use is 'both' or 'record', the first in the plugin's order, a recorded sensor whose
 * every tier's use is 'view', and two recorded tiers of one quality, the first two in the sensor's order. Each recorded tier is buffered at the camera's
 * stated prebuffer unless it states recordOnDemand true, and is on demand at 0 where it does or the camera states none. The served tier is the best
 * buffered tier by the rule of bestStreamTier, and the best recorded tier where none is buffered, read over every recorded tier's encoding, offered or
 * not, in the sensor's order. The camera's prebuffer is the served tier's, which is the stated one where a recorded tier is buffered and 0 where every
 * recorded tier is on demand.
 */
function recordedOf(
  built: readonly { readonly encodings: ReadonlyMap<number, VideoStreamTier>, readonly sensor: CameraVideoSensor, readonly sensorUUID: string }[],
  recording: CameraBufferRecordingOptions | undefined,
): NonNullable<ValidatedVideoSensors['recorded']> {
  const { prebuffer: stated, sensorUUID: namedSensor } = recording ?? {}
  const recordedSensor = (namedSensor === undefined)
    ? built[0]
    : built.find(({ sensorUUID }) => (typeof namedSensor === 'string') && (sensorUUID === namedSensor.toLowerCase()))

  if (recordedSensor === undefined) {
    const shown = (typeof namedSensor === 'string')
      ? namedSensor.toLowerCase()
      : String(namedSensor)

    throw new TypeError(`The recording option of the camera capabilities block names the video sensor "${shown}", which the block does not list.`)
  }

  const prebuffer = statedPrebuffer(stated)
  const { encodings, sensor, sensorUUID } = recordedSensor

  for (const other of built) {
    const misplaced = (other === recordedSensor)
      ? undefined
      : other.sensor.tiers.find(({ use }) => (use === 'both') || (use === 'record'))

    if (misplaced !== undefined) {
      throw new TypeError(`The tier ${misplaced.id} of the video sensor "${other.sensorUUID}" has the use '${misplaced.use}', but the camera records the video `
        + `sensor "${sensorUUID}", and a tier of any other sensor is viewed alone.`)
    }
  }

  const recordedTiers = sensor.tiers.filter(({ use }) => use !== 'view')

  if (recordedTiers.length === 0) {
    throw new TypeError(`The video sensor "${sensorUUID}", which the camera records, gives every tier the use 'view', but the camera records at least one: give `
      + 'a tier the use \'both\' or \'record\', or give the recording option as false.')
  }

  const qualities = new Map<CameraVideoQuality, number>()

  for (const { id, quality } of recordedTiers) {
    const other = qualities.get(quality)

    if (other !== undefined) {
      throw new TypeError(`The video sensor "${sensorUUID}" records the tiers ${other} and ${id}, which share the quality ${qualityName(quality)}, but a camera `
        + 'records no two tiers of one quality: give the use \'view\' to a tier it need not record, or drop one.')
    }

    qualities.set(quality, id)
  }

  const prebuffers = new Map(recordedTiers.map(({ id, recordOnDemand }) => [
    id,
    (recordOnDemand === true)
      ? 0
      : prebuffer,
  ]))
  const recordedEncodings = recordedTiers.map(({ id }) => encodings.get(id)!)
  const served = (bestStreamTier(recordedEncodings.filter(({ identifier }) => prebuffers.get(identifier)! > 0)) ?? bestStreamTier(recordedEncodings)!).identifier

  // The quality check leaves one to four ids, each the id of a tier of its own quality, which the type states.
  return {
    prebuffer: prebuffers.get(served)!,
    prebuffers,
    sensorUUID,
    served,
    tierIds: Object.freeze(Array.from(prebuffers.keys())) as CameraRecordingTierIds,
  }
}

/**
 * Refuses a list of video sensor UUIDs, each read as the plugin gave it, with a `TypeError` for an entry that is not a UUID, one that is no string among
 * them, and for two that share one in any case, the first fault found in the plugin's order, an index the error names being the sensor's index in the
 * plugin's list. The options boundary runs it before it reads a UUID, and the sensor registry's constructor runs it over its configurations.
 * @param sensorUUIDs - Each video sensor's UUID, in the plugin's order.
 */
export function validateSensorUUIDs(sensorUUIDs: readonly string[]): void {
  const indexes = new Map<string, number>()

  for (const [index, given] of sensorUUIDs.entries()) {
    if (!uuid.isValid(given)) {
      throw new TypeError(`The video sensor at index ${index} has the sensor UUID "${given}", which is not a UUID.`)
    }

    const sensorUUID = given.toLowerCase()
    const first = indexes.get(sensorUUID)
    if (first !== undefined) {
      throw new TypeError(`The video sensors at index ${first} and index ${index} share the sensor UUID "${sensorUUID}", but each sensor needs its own.`)
    }
    indexes.set(sensorUUID, index)
  }
}

/**
 * The best of the video tiers given: the one with the most pixels, the higher target bitrate deciding between two of one size, and the earlier given
 * between two alike in size and bitrate. Over a sensor's offered tiers it is the sensor's sound tier, which a view from away takes its sound from, unless
 * the sensor's audio states its source `'shared'` and the sensor holds the camera's recorded tiers. By the same rule a camera's served tier, which a hub's
 * recording is served from, is the best buffered tier it records, or the best tier it records where none is buffered, read over every recorded tier's
 * encoding, offered or not.
 * @param tiers - The tiers, each a sensor's in the sensor's order.
 * @returns The best tier, or `undefined` where none is given.
 */
export function bestStreamTier(tiers: Iterable<VideoStreamTier>): VideoStreamTier | undefined {
  let best: VideoStreamTier | undefined
  let bestPixels = 0

  for (const tier of tiers) {
    const { height, targetAverageBitrate, width } = tier
    const pixels = width * height

    if ((best === undefined) || (pixels > bestPixels) || ((pixels === bestPixels) && (targetAverageBitrate > best.targetAverageBitrate))) {
      best = tier
      bestPixels = pixels
    }
  }

  return best
}

/**
 * Validates a camera's video sensors and builds from them what the camera advertises and streams: each sensor's Sensor Configuration, its tier set, which
 * carries its sound's source and its sound tier, its `motionZones` function, the recorded tiers with the supply of each and the served tier, and the tiers
 * used for nothing, every value only the library chooses filled in. Each tier's use, the recorded tiers, each one's supply, the served tier and each sound
 * tier are chosen here alone, once for the camera's life, the served tier before the sound tier it decides under a shared source. A rule that keeps the
 * entries coherent throws a `TypeError` naming its member, and a minimum of the specification throws nothing here: its sentence is answered, read over the
 * built tier sets once every rule has passed, and the camera controller writes it as a debug event, or throws the first as a `TypeError` under `strict`,
 * once every refusal of its options has passed. Each entry is read as given and copied, never kept, and a later change to the plugin's objects reaches
 * nothing the camera built.
 * @param sensors - The block's video sensors, in the plugin's order.
 * @param streaming - The block's multi-tier streaming, whose session bound is defaulted and validated here.
 * @param strict - Whether the camera was given strict, which each tier set carries, which means a running stream past twice its tier's peak raises a `stream-fault`
 * problem under it. Under it, the camera controller throws a specification minimum rather than writing a debug event.
 * @param recording - The block's recording option, which names the recorded sensor and its prebuffer, absent where the block gives none, and `false` for a
 * camera that records nothing, under which a tier whose use is `'record'` is used for nothing and every other tier is viewed alone.
 * @returns The configurations, the tier sets, the zones functions, the recorded tiers with their supply, absent for a camera that records nothing, the
 * session bound, the sentence of each minimum the configuration falls below and each tier used for nothing, each sensor in the plugin's order.
 */
export function validateVideoSensors(
  sensors: readonly CameraVideoSensor[],
  streaming: MultiTierStreamingOptions,
  strict: boolean,
  recording?: CameraBufferRecordingOptions | false,
): ValidatedVideoSensors {
  // The block's shape is refused before any entry is read, since an untyped caller can give any value. A refusal names the member rather than a property
  // read that fails on it.
  if (!Array.isArray(sensors as unknown)) {
    throw new TypeError('The camera capabilities block has no videoSensors list, which states each video sensor.')
  }

  if ((typeof streaming !== 'object') || (streaming === null)) {
    throw new TypeError('The camera capabilities block has no streaming member, which states the multi-tier streaming delegate.')
  }

  if (typeof streaming.delegate?.tierDemandStarted !== 'function') {
    throw new TypeError('The camera capabilities block\'s streaming delegate has no tierDemandStarted function, which starts each video tier\'s stream.')
  }

  for (const [index, sensor] of sensors.entries()) {
    if ((typeof sensor !== 'object') || (sensor === null)) {
      throw new TypeError(`The video sensor at index ${index} is not an object.`)
    }
  }

  // The registry's refusals of a sensor's UUID run next, by the plugin's index: every sentence after them names a sensor by its UUID in lowercase.
  validateSensorUUIDs(sensors.map(sensor => sensor.uuid))

  if (sensors.length === 0) {
    throw new TypeError('The camera capabilities block lists no video sensors, but it needs at least one.')
  }

  const { maxSessions = MINIMUM_SESSIONS } = streaming

  if (!Number.isInteger(maxSessions) || (maxSessions < 1)) {
    throw new TypeError(`The multi-tier streaming takes a maxSessions that is a positive integer, but ${maxSessions} is not one.`)
  }

  const built = sensors.map((sensor) => {
    refuseSensor(sensor)

    const sensorUUID = sensor.uuid.toLowerCase()
    // Every tier's encoding in the stream tier form, in the sensor's order. The services advertise the very objects of the tiers a viewer is offered,
    // every tier whose use is not 'record', which the recording option leaves as they are.
    const encodings = new Map<number, VideoStreamTier>(sensor.tiers.map(tier => [
      tier.id,
      {
        identifier: tier.id,
        quality: tier.quality,
        targetAverageBitrate: tier.bitrate,
        width: tier.width,
        height: tier.height,
        frameRate: tier.frameRate,
      },
    ]))
    const videoStreamTiers: SupportedVideoStreamTiersPayload = {
      codec: TieredVideoCodecType.H265,
      payloadType: VIDEO_PAYLOAD_TYPE,
      tiers: sensor.tiers.filter(({ use }) => use !== 'record').map(({ id }) => encodings.get(id)!),
    }
    const audioStreamTiers: SupportedAudioStreamTiersPayload = {
      codec: TieredAudioCodecType.OPUS,
      payloadType: TALKBACK_PAYLOAD_TYPE,
      tiers: [
        {
          identifier: AUDIO_TIER_IDENTIFIER,
          targetAverageBitrate: sensor.audio.bitrate * 1000,
          sampleRate: TieredAudioSampleRate.KHZ_48,
          bitDepth: TieredAudioBitDepth.BITS_16,
          packetTime: sensor.audio.packetTime ?? DEFAULT_PACKET_TIME,
          numberOfChannels: sensor.audio.channels ?? DEFAULT_CHANNELS,
        },
      ],
    }

    // The codec reads every tier the sensor states, as it reads the stream tiers a service advertises, which means a tier offered to no viewer, one used
    // for nothing among them, is held to the ranges of an advertised one.
    try {
      encodeSupportedVideoStreamTiers({
        ...videoStreamTiers,
        tiers: Array.from(encodings.values()),
      })
      encodeSupportedAudioStreamTiers(audioStreamTiers)
    } catch (error) {
      throw new TypeError(`The video sensor "${sensorUUID}" has tiers the stream tier codec cannot encode.`, { cause: error })
    }

    return {
      audioStreamTiers,
      encodings,
      sensor,
      sensorUUID,
      videoStreamTiers,
    }
  })

  /* A recording option of false records nothing, read ahead of the option's shape: it settles no recorded tier, which settles the use of every tier
   * 'view' but that of a tier whose use is 'record', which is used for nothing and enters no tier set, and a shared sound on its sensor's best offered
   * tier. An untyped caller can give any other value, which is why the option's shape is refused before a member is read.
   */
  if ((recording !== undefined) && (recording !== false) && ((typeof recording !== 'object') || (recording === null))) {
    throw new TypeError('The recording option of the camera capabilities block is not an object.')
  }

  const recorded = (recording === false)
    ? undefined
    : recordedOf(built, recording)
  const configurations: SensorConfiguration[] = []
  const tierSets: SensorStreamTiers[] = []
  const motionZones = new Map<string, NonNullable<CameraVideoSensor['motionZones']>>()
  const unused: { readonly sensorUUID: string, readonly tierId: number }[] = []

  for (const [index, { audioStreamTiers, encodings, sensor, sensorUUID, videoStreamTiers }] of built.entries()) {
    const capabilities: CameraVideoStreamCapabilities[] = []
    const usedEncodings = new Map<number, VideoStreamTier>()
    const tiers = new Map<number, TierStream['tier']>()
    // The sensor's sound tier, which a view from away takes its sound from, chosen here once so no reader of the sound chooses it again: under a shared
    // source the served tier where the sensor holds it, which means a recording reads its picture and its sound from one stream, whether or not a viewer
    // is offered that tier. Otherwise the sound tier is the best tier a viewer is offered.
    const audioSource = sensor.audio.source ?? 'tier'
    const recordedHere = sensorUUID === recorded?.sensorUUID
    const soundTierId = (audioSource === 'shared') && recordedHere
      ? recorded.served
      : bestStreamTier(videoStreamTiers.tiers)!.identifier

    // A capability for each tier a viewer is offered, and an encoding and a settled entry for each tier the camera uses, in the sensor's order.
    for (const tier of sensor.tiers) {
      if ((recorded === undefined) && (tier.use === 'record')) {
        unused.push({ sensorUUID, tierId: tier.id })
        continue
      }

      const peakBitrate = tier.peakBitrate ?? defaultPeak(tier)
      const prebuffer = recordedHere
        ? recorded.prebuffers.get(tier.id)
        : undefined
      const use = (prebuffer === undefined)
        ? 'view'
        : tier.use ?? 'both'

      if (use !== 'record') {
        capabilities.push({
          identifier: uuid.generate(`${sensorUUID}:${tier.id}`),
          videoQuality: tier.quality,
          width: tier.width,
          height: tier.height,
          framesPerSecond: tier.frameRate,
          averageBitRate: tier.bitrate,
          peakBitRate: peakBitrate,
        })
      }

      usedEncodings.set(tier.id, encodings.get(tier.id)!)
      tiers.set(tier.id, Object.freeze({
        bitrate: tier.bitrate,
        frameRate: tier.frameRate,
        height: tier.height,
        id: tier.id,
        keepRunning: tier.keepRunning ?? false,
        peakBitrate,
        quality: tier.quality,
        recordOnDemand: prebuffer === 0,
        sensorUUID,
        sound: (tier.id === soundTierId) || ((audioSource === 'tier') && ((use !== 'record') || (recordedHere && (tier.id === recorded.served)))),
        use,
        width: tier.width,
      }))
    }

    configurations.push({
      sensorDimensions: { width: sensor.dimensions.width, height: sensor.dimensions.height },
      sensorUUID: sensor.uuid,
      sensorType: index === 0
        ? CameraSensorType.PRIMARY
        : CameraSensorType.GENERIC,
      sensorIntent: sensor.intent,
      videoStreamCapabilities: capabilities,
    })
    tierSets.push({
      audioSource,
      audioStreamTiers,
      encodings: usedEncodings,
      sensorUUID,
      soundTierId,
      strict,
      tiers,
      videoStreamTiers,
    })

    if (sensor.motionZones !== undefined) {
      motionZones.set(sensorUUID, sensor.motionZones)
    }
  }

  /* A minimum is answered rather than thrown. A configuration below the specification still runs, a hub taking such a configuration and a plugin
   * stating what its camera has, and the controller reads every minimum once its refusals have passed: it writes each as a debug event, and throws the first
   * under strict. The count of three and the Highest rule read the tiers a viewer is offered, the stream tiers the services advertise, and the bitrate's
   * maximum reads every tier the camera uses.
   */
  const minimums: string[] = []

  if (maxSessions < MINIMUM_SESSIONS) {
    minimums.push(`The multi-tier streaming holds at most ${counted(maxSessions, 'session')} per video sensor, but the specification requires at least five.`)
  }

  for (const { audioStreamTiers, encodings, sensorUUID, tiers, videoStreamTiers } of tierSets) {
    const offered = videoStreamTiers.tiers
    const [audioTier] = audioStreamTiers.tiers

    if (offered.length < 3) {
      minimums.push(`The video sensor "${sensorUUID}" offers ${counted(offered.length, 'video stream tier')}, but the specification requires at least three.`)
    }

    if ((audioTier.sampleRate !== TieredAudioSampleRate.KHZ_48) || (audioTier.packetTime !== 20) || (audioTier.numberOfChannels !== 1)) {
      minimums.push(`The audio stream tier ${audioTier.identifier} of the video sensor "${sensorUUID}" is not at 48 kHz with a 20 ms packet time and one channel.`)
    }

    const classes = new Set(offered.map(tier => resolutionLimit(tier)?.resolutionClass))
    if (offered.some(tier => tier.quality === CameraVideoQuality.HIGHEST) && !(classes.has('4K') && classes.has('2K'))) {
      minimums.push(`The video sensor "${sensorUUID}" offers a Highest video stream tier without both a 4K and a 2K tier.`)
    }

    for (const tier of encodings.values()) {
      const { identifier, targetAverageBitrate: bitrate } = tier
      const maximum = resolutionLimit(tier)?.maximumKbps

      if ((maximum === undefined) || (bitrate <= maximum)) {
        continue
      }

      // A tier no viewer is offered is no stream tier, which its sentence says.
      if (tiers.get(identifier)!.use === 'record') {
        minimums.push(`The video tier ${identifier} of the video sensor "${sensorUUID}", which no viewer is offered, targets ${bitrate} kbps, above the `
          + `specification's maximum of ${maximum} kbps.`)
      } else {
        minimums.push(`The video stream tier ${identifier} of the video sensor "${sensorUUID}" targets ${bitrate} kbps, above the specification's maximum `
          + `of ${maximum} kbps.`)
      }
    }
  }

  return {
    configurations,
    maxSessions,
    minimums,
    motionZones,
    recorded,
    tierSets,
    unused,
  }
}
