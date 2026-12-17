import { describe, expect, it } from 'vitest'

import { hvc1SampleEntry, initializationSegment, mp4aSampleEntry } from '../../../test-utils/mp4Fixtures.js'
import { CameraVideoQuality } from '../capabilities/streamTiers.js'
import {
  ClipTrack,
  closingMediaPlaylist,
  codecsOf,
  CONTENT_TYPES,
  extinfDuration,
  initializationPath,
  mediaPlaylistPath,
  MULTIVARIANT_PLAYLIST,
  multivariantPlaylist,
  openingMediaPlaylist,
  segmentPath,
  sessionFolder,
  VIDEO_TRACK_OF_QUALITY,
} from './clipPackaging.js'
import { ProducerReferenceTimeWriter } from './ProducerReferenceTimeWriter.js'

const KEY = 'METHOD=AES-256-GCM,URI="hksv3:10004000.key"'

// A sealed start as the packaging takes it, base64 text it writes as given.
const SEALED_START = 'c2VhbGVkIHN0YXJ0'

// The longest segment a camera's recording can cut, which a media playlist states as its target duration in its opening and its closing form.
const TARGET_DURATION = 15

// A multivariant playlist's lines through the empty line after its date line.
const MULTIVARIANT_HEADER = [
  '#EXTM3U',
  '#EXT-X-VERSION:11',
  '#EXT-X-INDEPENDENT-SEGMENTS',
  `#EXT-X-SESSION-KEY:${KEY}`,
  `#EXT-X-SESSION-DATA:DATA-ID="com.apple.encrypted-datetime.timestamp",VALUE="${SEALED_START}"`,
  '',
]

// A track's media playlist's lines through its first map, which names the track's first initialization segment.
function mediaHeader(track: ClipTrack): string[] {
  return [
    '#EXTM3U',
    '#EXT-X-VERSION:11',
    '#EXT-X-TARGETDURATION:15',
    '#EXT-X-MEDIA-SEQUENCE:1001',
    '#EXT-X-PLAYLIST-TYPE:EVENT',
    '#EXT-X-INDEPENDENT-SEGMENTS',
    `#EXT-X-KEY:${KEY}`,
    `#EXT-X-MAP:URI="${track}.init"`,
  ]
}

// The sound of a clip with sound as the multivariant playlist takes it, of the channel count given.
function sound(channels?: number): { average: number, channels?: number, codecs: string, peak: number, track: ClipTrack } {
  return {
    average: 40000,
    channels,
    codecs: 'Opus',
    peak: 50000,
    track: ClipTrack.audio,
  }
}

describe('clipPackaging', () => {
  it('names the tracks a clip sends: each video track by its tier\'s quality, highest, high, mid and low, and its audio track audio1', () => {
    expect(ClipTrack).toEqual({
      audio: 'audio1',
      high: 'high',
      highest: 'highest',
      low: 'low',
      mid: 'mid',
    })
    expect(VIDEO_TRACK_OF_QUALITY).toEqual({
      [CameraVideoQuality.HIGHEST]: 'highest',
      [CameraVideoQuality.HIGH]: 'high',
      [CameraVideoQuality.MEDIUM]: 'mid',
      [CameraVideoQuality.LOW]: 'low',
    })
    expect(Object.isFrozen(VIDEO_TRACK_OF_QUALITY)).toBe(true)
  })

  it('writes the multivariant playlist of a clip with sound: the media line of its audio track in the audio group without the attribute Apple\'s line '
    + 'leaves out, and its video track\'s stream line with the sound\'s bit rates added, the sound\'s codec after its own and the audio group, its channel '
    + 'count left out where unknown', () => {
    const video = [
      {
        average: 360000,
        codecs: 'hvc1.1.6.L120.90',
        peak: 400000,
        resolution: { height: 1080, width: 1920 },
        track: ClipTrack.high,
      },
    ]
    const stream = [
      '#EXT-X-STREAM-INF:BANDWIDTH=450000,AVERAGE-BANDWIDTH=400000,RESOLUTION=1920x1080,CODECS="hvc1.1.6.L120.90,Opus",AUDIO="aud"',
      'high/index.m3u8',
      '',
    ]

    expect(multivariantPlaylist({
      audio: sound(1),
      keyAttributes: KEY,
      sealedStart: SEALED_START,
      video,
    })).toBe([
      ...MULTIVARIANT_HEADER,
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Camera Audio",DEFAULT=YES,CHANNELS="1",URI="audio1/index.m3u8"',
      ...stream,
    ].join('\n'))
    expect(multivariantPlaylist({
      audio: sound(),
      keyAttributes: KEY,
      sealedStart: SEALED_START,
      video,
    })).toBe([
      ...MULTIVARIANT_HEADER,
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Camera Audio",DEFAULT=YES,URI="audio1/index.m3u8"',
      ...stream,
    ].join('\n'))
    expect(multivariantPlaylist({
      audio: sound(2),
      keyAttributes: KEY,
      sealedStart: SEALED_START,
      video,
    })).toContain(
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Camera Audio",DEFAULT=YES,CHANNELS="2",URI="audio1/index.m3u8"\n',
    )
  })

  it('writes the multivariant playlist of a clip without sound with its session key line and its date line after it, naming its video track with its bit '
    + 'rates, picture and codecs, leaving out any it lacks, and naming no audio group', () => {
    const [named, partial] = [
      multivariantPlaylist({
        keyAttributes: KEY,
        sealedStart: SEALED_START,
        video: [
          {
            average: 400000,
            codecs: 'avc1.4d0028,mp4a.40.2',
            peak: 450000,
            resolution: { height: 1080, width: 1920 },
            track: ClipTrack.high,
          },
        ],
      }),
      multivariantPlaylist({
        keyAttributes: KEY,
        sealedStart: SEALED_START,
        video: [
          {
            average: 1,
            peak: 2,
            track: ClipTrack.high,
          },
        ],
      }),
    ]

    expect(named).toBe([
      ...MULTIVARIANT_HEADER,
      '#EXT-X-STREAM-INF:BANDWIDTH=450000,AVERAGE-BANDWIDTH=400000,RESOLUTION=1920x1080,CODECS="avc1.4d0028,mp4a.40.2"',
      'high/index.m3u8',
      '',
    ].join('\n'))
    expect(partial).toBe([
      ...MULTIVARIANT_HEADER,
      '#EXT-X-STREAM-INF:BANDWIDTH=2,AVERAGE-BANDWIDTH=1',
      'high/index.m3u8',
      '',
    ].join('\n'))

    for (const playlist of [named, partial]) {
      expect(playlist).not.toContain('#EXT-X-MEDIA:')
      expect(playlist).not.toContain('AUDIO=')
    }
  })

  it('names the video sensor a clip was taken from on the line directly after its date line, its UUID in capitals, and writes no such line for a clip '
    + 'that names no sensor', () => {
    const video = [
      {
        average: 400000,
        peak: 450000,
        track: ClipTrack.high,
      },
    ]
    const tracks = [
      '#EXT-X-STREAM-INF:BANDWIDTH=450000,AVERAGE-BANDWIDTH=400000',
      'high/index.m3u8',
      '',
    ]

    expect(multivariantPlaylist({
      keyAttributes: KEY,
      sealedStart: SEALED_START,
      sensorUUID: 'd2000002-0000-4000-8000-00000000000a',
      video,
    })).toBe([
      ...MULTIVARIANT_HEADER.slice(0, -1),
      '#EXT-X-SESSION-DATA:DATA-ID="com.apple.homekit.sensor-id",VALUE="D2000002-0000-4000-8000-00000000000A"',
      '',
      ...tracks,
    ].join('\n'))
    expect(multivariantPlaylist({
      keyAttributes: KEY,
      sealedStart: SEALED_START,
      video,
    })).toBe([
      ...MULTIVARIANT_HEADER,
      ...tracks,
    ].join('\n'))
  })

  it('writes a stream line for each video track in the order handed, each of its own bit rates with the sound\'s added, its own picture and codecs, '
    + 'and the sound\'s codec on the first alone', () => {
    const playlist = multivariantPlaylist({
      audio: sound(1),
      keyAttributes: KEY,
      sealedStart: SEALED_START,
      video: [
        {
          average: 1600000,
          codecs: 'hvc1.1.6.L120.90',
          peak: 1750000,
          resolution: { height: 1080, width: 1920 },
          track: ClipTrack.high,
        },
        {
          average: 700000,
          codecs: 'hvc1.1.6.L93.90',
          peak: 780000,
          resolution: { height: 720, width: 1280 },
          track: ClipTrack.mid,
        },
      ],
    })

    expect(playlist.split('\n').slice(MULTIVARIANT_HEADER.length + 1)).toEqual([
      '#EXT-X-STREAM-INF:BANDWIDTH=1800000,AVERAGE-BANDWIDTH=1640000,RESOLUTION=1920x1080,CODECS="hvc1.1.6.L120.90,Opus",AUDIO="aud"',
      'high/index.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=830000,AVERAGE-BANDWIDTH=740000,RESOLUTION=1280x720,CODECS="hvc1.1.6.L93.90",AUDIO="aud"',
      'mid/index.m3u8',
      '',
    ])
  })

  it('writes each track\'s opening media playlist as an event from segment 1001 at version 11 with its key line, and its first map, the track\'s own, '
    + 'after the key line', () => {
    for (const track of Object.values(ClipTrack)) {
      expect(openingMediaPlaylist({ keyAttributes: KEY, targetDuration: TARGET_DURATION, track })).toBe([
        ...mediaHeader(track),
        '',
      ].join('\n'))
    }
  })

  it('writes each track\'s closing media playlist listing every segment at six decimals, stating the target it is given whatever its segments last, and '
    + 'its end', () => {
    for (const track of Object.values(ClipTrack)) {
      expect(closingMediaPlaylist({
        keyAttributes: KEY,
        segments: [
          { initialization: 1, seconds: 4 },
          { initialization: 1, seconds: 3.9666666 },
          { initialization: 1, seconds: 4.1 },
        ],
        targetDuration: TARGET_DURATION,
        track,
      })).toBe([
        ...mediaHeader(track),
        '#EXTINF:4.000000,',
        'segment_1001.m4s',
        '#EXTINF:3.966667,',
        'segment_1002.m4s',
        '#EXTINF:4.100000,',
        'segment_1003.m4s',
        '#EXT-X-ENDLIST',
        '',
      ].join('\n'))
    }
  })

  it('opens a discontinuity in a track\'s playlist with the key line, and after it the track\'s later initialization segment\'s map named by its order', () => {
    for (const track of Object.values(ClipTrack)) {
      expect(closingMediaPlaylist({
        keyAttributes: KEY,
        segments: [
          { initialization: 1, seconds: 4 },
          { initialization: 2, seconds: 4 },
          { initialization: 2, seconds: 2.5 },
        ],
        targetDuration: TARGET_DURATION,
        track,
      })).toBe([
        ...mediaHeader(track),
        '#EXTINF:4.000000,',
        'segment_1001.m4s',
        '#EXT-X-DISCONTINUITY',
        `#EXT-X-KEY:${KEY}`,
        `#EXT-X-MAP:URI="${track}_2.init"`,
        '#EXTINF:4.000000,',
        'segment_1002.m4s',
        '#EXTINF:2.500000,',
        'segment_1003.m4s',
        '#EXT-X-ENDLIST',
        '',
      ].join('\n'))
    }
  })

  it('lists a gap in a track\'s closing playlist as its EXTINF line, EXT-X-GAP and its name, under its own number in place, first, between two segments, '
    + 'after a segment of the track\'s later initialization segment and first under a later order, a gap under a later order opening that order\'s '
    + 'discontinuity with its key line and map', () => {
    expect(closingMediaPlaylist({
      keyAttributes: KEY,
      segments: [
        { gap: true, initialization: 1, seconds: 3 },
        { initialization: 1, seconds: 4 },
        { gap: true, initialization: 1, seconds: 2.5 },
        { initialization: 1, seconds: 4 },
        { initialization: 2, seconds: 4 },
        { gap: true, initialization: 2, seconds: 1 },
        { initialization: 2, seconds: 4 },
        { gap: true, initialization: 3, seconds: 2 },
        { initialization: 3, seconds: 4 },
      ],
      targetDuration: TARGET_DURATION,
      track: ClipTrack.mid,
    })).toBe([
      ...mediaHeader(ClipTrack.mid),
      '#EXTINF:3.000000,',
      '#EXT-X-GAP',
      'segment_1001.m4s',
      '#EXTINF:4.000000,',
      'segment_1002.m4s',
      '#EXTINF:2.500000,',
      '#EXT-X-GAP',
      'segment_1003.m4s',
      '#EXTINF:4.000000,',
      'segment_1004.m4s',
      '#EXT-X-DISCONTINUITY',
      `#EXT-X-KEY:${KEY}`,
      '#EXT-X-MAP:URI="mid_2.init"',
      '#EXTINF:4.000000,',
      'segment_1005.m4s',
      '#EXTINF:1.000000,',
      '#EXT-X-GAP',
      'segment_1006.m4s',
      '#EXTINF:4.000000,',
      'segment_1007.m4s',
      '#EXT-X-DISCONTINUITY',
      `#EXT-X-KEY:${KEY}`,
      '#EXT-X-MAP:URI="mid_3.init"',
      '#EXTINF:2.000000,',
      '#EXT-X-GAP',
      'segment_1008.m4s',
      '#EXTINF:4.000000,',
      'segment_1009.m4s',
      '#EXT-X-ENDLIST',
      '',
    ].join('\n'))
  })

  it('names every path under its track\'s folder and every type, a segment\'s duration header at five decimals, and the codecs read from the media', () => {
    expect(sessionFolder(17n)).toBe('session_17/')
    expect([
      MULTIVARIANT_PLAYLIST,
      mediaPlaylistPath(ClipTrack.high),
      initializationPath(ClipTrack.high, 1),
      initializationPath(ClipTrack.high, 2),
      segmentPath(ClipTrack.high, 1001),
      mediaPlaylistPath(ClipTrack.mid),
      initializationPath(ClipTrack.mid, 1),
      segmentPath(ClipTrack.mid, 1001),
      mediaPlaylistPath(ClipTrack.audio),
      initializationPath(ClipTrack.audio, 1),
      initializationPath(ClipTrack.audio, 2),
      segmentPath(ClipTrack.audio, 1001),
    ]).toEqual([
      'index.m3u8',
      'high/index.m3u8',
      'high/high.init',
      'high/high_2.init',
      'high/segment_1001.m4s',
      'mid/index.m3u8',
      'mid/mid.init',
      'mid/segment_1001.m4s',
      'audio1/index.m3u8',
      'audio1/audio1.init',
      'audio1/audio1_2.init',
      'audio1/segment_1001.m4s',
    ])
    expect(CONTENT_TYPES).toEqual({ initialization: 'video/mp4', playlist: 'application/vnd.apple.mpegurl', segment: 'video/iso.segment' })
    expect([
      extinfDuration(4),
      extinfDuration(3.9666666),
    ]).toEqual(['4.00000', '3.96667'])
    expect(codecsOf([
      { codec: 'avc1.4d0028', type: 'avc1' },
      { codec: 'mp4a.40.2', type: 'mp4a' },
    ])).toBe('avc1.4d0028,mp4a.40.2')
    expect(codecsOf([
      { codec: 'avc1.4d0028', type: 'avc1' },
      { type: 'opus' },
    ])).toBeUndefined()
  })

  it('names an HEVC track\'s codecs in the multivariant playlist as its initialization segment\'s sample entries read', () => {
    const { initialization } = new ProducerReferenceTimeWriter().writePacket(initializationSegment(
      {
        handler: 'vide',
        id: 1,
        sampleEntry: hvc1SampleEntry(1920, 1080),
        timescale: 90000,
      },
      {
        handler: 'soun',
        id: 2,
        sampleEntry: mp4aSampleEntry(2),
        timescale: 16000,
      },
    ), Date.parse('2026-11-12T00:00:00.000Z'))

    expect(multivariantPlaylist({
      keyAttributes: KEY,
      sealedStart: SEALED_START,
      video: [
        {
          average: 400000,
          codecs: codecsOf(initialization!.sampleEntries.values()),
          peak: 450000,
          track: ClipTrack.high,
        },
      ],
    })).toContain('#EXT-X-STREAM-INF:BANDWIDTH=450000,AVERAGE-BANDWIDTH=400000,CODECS="hvc1.1.6.L120.90,mp4a.40.2"\n')
  })

  it('leaves the codecs out when a track holds no sample entry beside one with a codec', () => {
    expect(codecsOf([
      undefined,
      { codec: 'mp4a.40.2', type: 'mp4a' },
    ])).toBeUndefined()
  })
})
