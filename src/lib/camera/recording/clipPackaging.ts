/* A clip's packaging as an HLS session folder over CMAF: its paths beneath the publishing point, the content type of each object, and the text of its
 * playlists. Every function is pure. The forms are those of a clip the service accepts and plays back: HLS version 11, a multivariant playlist naming
 * each of the clip's video tracks on a stream line of its own, the served tier's first, each video track named by its tier's quality, and for a clip
 * with sound its audio track in the audio group every stream line names. Each track has its own folder, media playlist and initialization segments, its
 * segments numbered from 1001 on its own count, `#EXT-X-PLAYLIST-TYPE:EVENT` in its media playlist and each segment's duration in an `x-extinf-duration`
 * header. A track's later initialization segment, after a discontinuity, is named by its order in that track, and a segment the track lost before it was
 * sent is listed in its closing playlist as a gap under `#EXT-X-GAP`, in its place and under its own number.
 */
import type { Mp4SampleEntry } from '../mp4/mp4Boxes.js'

import { CameraVideoQuality } from '../capabilities/streamTiers.js'

/**
 * The name of each track a clip sends, which names the track's folder, its media playlist's path and its initialization segments: each video track by its
 * tier's quality, as {@link VIDEO_TRACK_OF_QUALITY} maps it, and the audio track of a clip with sound.
 */
export const ClipTrack = {
  audio: 'audio1',
  high: 'high',
  highest: 'highest',
  low: 'low',
  mid: 'mid',
} as const

/**
 * A track a clip sends, by its name.
 */
export type ClipTrack = (typeof ClipTrack)[keyof typeof ClipTrack]

/**
 * The name of the video track of a tier of each quality: Highest names `highest`, High `high`, Medium `mid` and Low `low`. A camera records no two tiers
 * of one quality, which is why no two video tracks of a clip share a name, and no quality names the audio track.
 */
export const VIDEO_TRACK_OF_QUALITY: Readonly<Record<CameraVideoQuality, Exclude<ClipTrack, typeof ClipTrack.audio>>> = Object.freeze({
  [CameraVideoQuality.HIGHEST]: ClipTrack.highest,
  [CameraVideoQuality.HIGH]: ClipTrack.high,
  [CameraVideoQuality.MEDIUM]: ClipTrack.mid,
  [CameraVideoQuality.LOW]: ClipTrack.low,
})

/**
 * The number of a track's first segment.
 */
export const FIRST_SEGMENT = 1001

/**
 * The content type of each kind of object a clip uploads.
 */
export const CONTENT_TYPES = Object.freeze({
  initialization: 'video/mp4',
  playlist: 'application/vnd.apple.mpegurl',
  segment: 'video/iso.segment',
})

/**
 * The multivariant playlist's path within a session folder.
 */
export const MULTIVARIANT_PLAYLIST = 'index.m3u8'

/**
 * The header carrying a segment's duration.
 */
export const EXTINF_DURATION_HEADER = 'x-extinf-duration'

// The version line every playlist states.
const VERSION_LINE = '#EXT-X-VERSION:11'

// The audio group every stream line of a clip with sound names, and the name its media line gives the sound.
const AUDIO_GROUP = 'aud'
const AUDIO_NAME = 'Camera Audio'

/**
 * One segment as a track's closing media playlist lists it, one the clip sent or a gap where the track lost one.
 */
export interface PlaylistSegment {
  /**
   * The segment's duration in seconds.
   */
  seconds: number
  /**
   * The order in its track of the initialization segment the segment follows, from 1.
   */
  initialization: number
  /**
   * Marks a gap: a segment of the track let go before it was sent, listed in its place under `#EXT-X-GAP` with nothing sent for it.
   */
  gap?: true
}

/**
 * A video track as the multivariant playlist names it on its stream line.
 */
export interface PlaylistVideoTrack {
  /**
   * The track's average bit rate in bits per second, its tier's as the camera states it.
   */
  readonly average: number
  /**
   * The track's codecs, left out when absent.
   */
  readonly codecs?: string
  /**
   * The track's peak bit rate in bits per second, its tier's as the camera states it.
   */
  readonly peak: number
  /**
   * The track's picture size, left out when absent.
   */
  readonly resolution?: { height: number, width: number }
  /**
   * The track.
   */
  readonly track: ClipTrack
}

/**
 * The audio track as the multivariant playlist names it on its media line, its bit rates added to each stream line's and its codecs named on the first.
 */
export interface PlaylistAudioTrack {
  /**
   * The track's average bit rate in bits per second, its sound's as the camera states it.
   */
  readonly average: number
  /**
   * The sound's channel count, left out when absent.
   */
  readonly channels?: number
  /**
   * The track's codecs, absent when unknown.
   */
  readonly codecs?: string
  /**
   * The track's peak bit rate in bits per second, its sound's as the camera states it.
   */
  readonly peak: number
  /**
   * The track.
   */
  readonly track: ClipTrack
}

/**
 * A clip's session folder beneath the publishing point.
 * @param clip - The clip's number.
 * @returns The folder, ending in a slash.
 */
export function sessionFolder(clip: bigint): string {
  return `session_${clip}/`
}

/**
 * A track's media playlist's path within a session folder.
 * @param track - The track.
 * @returns `<track>/index.m3u8`.
 */
export function mediaPlaylistPath(track: ClipTrack): string {
  return `${track}/index.m3u8`
}

/**
 * An initialization segment's name within its track's folder, as the track's media playlist names it.
 * @param track - The track.
 * @param order - The segment's order in its track, from 1.
 * @returns `<track>.init` for the first, `<track>_<k>.init` for the k-th from the second.
 */
export function initializationName(track: ClipTrack, order: number): string {
  return order === 1
    ? `${track}.init`
    : `${track}_${order}.init`
}

/**
 * An initialization segment's path within a session folder.
 * @param track - The track.
 * @param order - The segment's order in its track, from 1.
 * @returns The path.
 */
export function initializationPath(track: ClipTrack, order: number): string {
  return `${track}/${initializationName(track, order)}`
}

/**
 * A segment's name within its track's folder, as the track's media playlist names it.
 * @param sequence - The segment's number, from {@link FIRST_SEGMENT}.
 * @returns The name.
 */
export function segmentName(sequence: number): string {
  return `segment_${sequence}.m4s`
}

/**
 * A segment's path within a session folder.
 * @param track - The track.
 * @param sequence - The segment's number in its track, from {@link FIRST_SEGMENT}.
 * @returns The path.
 */
export function segmentPath(track: ClipTrack, sequence: number): string {
  return `${track}/${segmentName(sequence)}`
}

/**
 * A segment's `x-extinf-duration` value.
 * @param seconds - The segment's duration in seconds.
 * @returns The duration at five decimals.
 */
export function extinfDuration(seconds: number): string {
  return seconds.toFixed(5)
}

/**
 * A track's codecs as a stream line's `CODECS` attribute names them, read from the sample entries of its initialization segment.
 * @param entries - Each sample entry, or none for an entry that is absent or does not read.
 * @returns Every entry's codec, or `undefined` when an entry is absent or has no codec, which means the attribute is left out rather than naming the track
 * in part.
 */
export function codecsOf(entries: Iterable<Mp4SampleEntry | undefined>): string | undefined {
  const codecs: string[] = []

  for (const entry of entries) {
    if (entry?.codec === undefined) {
      return undefined
    }

    codecs.push(entry.codec)
  }

  return codecs.length === 0
    ? undefined
    : codecs.join(',')
}

/**
 * The multivariant playlist, stating the clip's start, sealed, in its date line. Each video track is named on a stream line of its own in the order
 * handed, its media playlist's path after it, and a clip with sound names its audio track on a media line before them, in the audio group every stream
 * line names. A stream line's bit rates are its video track's with the sound's added, as RFC 8216 sums them for a variant that names an audio group, each
 * track's figures the ones its tier or its sound states, known before any byte is sent. Its codecs are its video track's, the first line naming the sound's
 * after them. An attribute whose value is absent is left out, and `CODECS` wherever a codec it would name is absent. A clip of a camera of more than one
 * video sensor names the sensor it was taken from on a line of its own directly after the date line, its UUID in capitals, because the Home app on iOS 27.3
 * shows "No Recording" for such a camera's clip that names none. A camera of one sensor names none, and its clip plays without the line.
 * @param options - The clip's tracks, its key, its start and its sensor.
 * @param options.audio - The clip's audio track, absent for a clip without sound.
 * @param options.keyAttributes - The key's attributes, which the session key line after `#EXT-X-INDEPENDENT-SEGMENTS` carries.
 * @param options.sealedStart - The clip's start sealed under its content key, which the date line after the session key line carries.
 * @param options.sensorUUID - The UUID of the video sensor the clip was taken from, which the line after the date line names, absent for a clip of a
 * camera of one sensor.
 * @param options.video - The clip's video tracks, in the order their stream lines are written.
 * @returns The playlist, every line ending in a newline.
 */
export function multivariantPlaylist({ audio, keyAttributes, sealedStart, sensorUUID, video }: {
  audio?: PlaylistAudioTrack
  keyAttributes: string
  sealedStart: string
  sensorUUID?: string
  video: readonly PlaylistVideoTrack[]
}): string {
  return lines([
    '#EXTM3U',
    VERSION_LINE,
    '#EXT-X-INDEPENDENT-SEGMENTS',
    `#EXT-X-SESSION-KEY:${keyAttributes}`,
    `#EXT-X-SESSION-DATA:DATA-ID="com.apple.encrypted-datetime.timestamp",VALUE="${sealedStart}"`,
    ...(sensorUUID === undefined
      ? []
      : [`#EXT-X-SESSION-DATA:DATA-ID="com.apple.homekit.sensor-id",VALUE="${sensorUUID.toUpperCase()}"`]),
    '',
    ...(audio === undefined
      ? []
      : [`#EXT-X-MEDIA:${mediaAttributes(audio).join(',')}`]),
    ...video.flatMap((track, index) => [
      `#EXT-X-STREAM-INF:${streamAttributes(track, audio, index === 0).join(',')}`,
      mediaPlaylistPath(track.track),
    ]),
  ])
}

/**
 * A track's media playlist in its opening form, sent before any segment: its header and its first initialization segment's key line and map.
 * @param options - The playlist's attributes.
 * @param options.keyAttributes - The key's attributes, which the key line before the map carries.
 * @param options.targetDuration - The longest segment the camera's recording can cut, in whole seconds, which every media playlist of the clip states in
 * each form.
 * @param options.track - The track.
 * @returns The playlist, every line ending in a newline.
 */
export function openingMediaPlaylist({ keyAttributes, targetDuration, track }: { keyAttributes: string, targetDuration: number, track: ClipTrack }): string {
  return lines(mediaHeader(track, targetDuration, keyAttributes))
}

/**
 * A track's media playlist in its closing form, listing every segment of the track in its place and ending the playlist: each the clip sent, and each it
 * lost as a gap, its `#EXTINF` line, then `#EXT-X-GAP`, then the name its segment would have gone under, which keeps every later segment's number. An
 * entry, a segment or a gap, whose order differs from the one before it opens a discontinuity with the key line and its order's map, and a gap opens none
 * for being a gap.
 * @param options - The playlist's attributes.
 * @param options.keyAttributes - The key's attributes, which the key line before each map carries.
 * @param options.segments - Each segment of the track in order, the clip's gaps among them.
 * @param options.targetDuration - The longest segment the camera's recording can cut, in whole seconds, which every media playlist of the clip states in
 * each form.
 * @param options.track - The track.
 * @returns The playlist, every line ending in a newline.
 */
export function closingMediaPlaylist({ keyAttributes, segments, targetDuration, track }: {
  keyAttributes: string
  segments: readonly PlaylistSegment[]
  targetDuration: number
  track: ClipTrack
}): string {
  const body: string[] = []
  let initialization = 1

  for (const [index, segment] of segments.entries()) {
    if (segment.initialization !== initialization) {
      initialization = segment.initialization
      body.push('#EXT-X-DISCONTINUITY', ...mapLines(track, initialization, keyAttributes))
    }

    body.push(`#EXTINF:${segment.seconds.toFixed(6)},`)

    if (segment.gap === true) {
      body.push('#EXT-X-GAP')
    }

    body.push(segmentName(FIRST_SEGMENT + index))
  }

  return lines([
    ...mediaHeader(track, targetDuration, keyAttributes),
    ...body,
    '#EXT-X-ENDLIST',
  ])
}

// The audio track's media line: the sound in the audio group, the default, with its channel count where it is known and its media playlist's path.
function mediaAttributes({ channels, track }: PlaylistAudioTrack): string[] {
  return [
    'TYPE=AUDIO',
    `GROUP-ID="${AUDIO_GROUP}"`,
    `NAME="${AUDIO_NAME}"`,
    'DEFAULT=YES',
    ...(channels === undefined
      ? []
      : [`CHANNELS="${channels}"`]),
    `URI="${mediaPlaylistPath(track)}"`,
  ]
}

// A video track's stream line: its bit rates with the sound's added, its picture size, its codecs with the sound's after them on the first line, and the
// audio group for a clip with sound.
function streamAttributes({ average, codecs, peak, resolution }: PlaylistVideoTrack, audio: PlaylistAudioTrack | undefined, first: boolean): string[] {
  const named = first && (audio !== undefined)
    ? (codecs === undefined) || (audio.codecs === undefined)
        ? undefined
        : `${codecs},${audio.codecs}`
    : codecs

  return [
    `BANDWIDTH=${peak + (audio?.peak ?? 0)}`,
    `AVERAGE-BANDWIDTH=${average + (audio?.average ?? 0)}`,
    ...(resolution === undefined
      ? []
      : [`RESOLUTION=${resolution.width}x${resolution.height}`]),
    ...(named === undefined
      ? []
      : [`CODECS="${named}"`]),
    ...(audio === undefined
      ? []
      : [`AUDIO="${AUDIO_GROUP}"`]),
  ]
}

// A track's media playlist's header, through its first initialization segment's key line and map.
function mediaHeader(track: ClipTrack, targetDuration: number, keyAttributes: string): string[] {
  return [
    '#EXTM3U',
    VERSION_LINE,
    `#EXT-X-TARGETDURATION:${targetDuration}`,
    `#EXT-X-MEDIA-SEQUENCE:${FIRST_SEGMENT}`,
    '#EXT-X-PLAYLIST-TYPE:EVENT',
    '#EXT-X-INDEPENDENT-SEGMENTS',
    ...mapLines(track, 1, keyAttributes),
  ]
}

// The key line, then an initialization segment's map: a key line applies to the map after it, which states that the initialization segment is sealed.
function mapLines(track: ClipTrack, order: number, keyAttributes: string): string[] {
  return [
    `#EXT-X-KEY:${keyAttributes}`,
    `#EXT-X-MAP:URI="${initializationName(track, order)}"`,
  ]
}

// A playlist's text: every line ends in a newline.
function lines(text: readonly string[]): string {
  return `${text.join('\n')}\n`
}
