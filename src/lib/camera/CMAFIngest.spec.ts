import type { TestSegmentOptions } from '../../test-utils/fmp4.js'
import type { CMAFRecordingDelegate, CMAFSegment, SecureVideoIngestCredentials } from '../controller/SecureVideoController.js'
import type { CMAFContentKey } from './CMAFEncryption.js'
import type { CMAFIngestContext } from './CMAFIngest.js'
import type { CMAFTrackSegment } from './CMAFTracks.js'

import { Buffer } from 'node:buffer'
import { createDecipheriv } from 'node:crypto'
import { EventEmitter } from 'node:events'
import http2 from 'node:http2'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { initSegment, mediaSegment } from '../../test-utils/fmp4.js'
import { deriveContentKey } from './CMAFEncryption.js'
import { buildMediaPlaylist, buildMultivariantPlaylist, CMAFIngest, formatDuration, formatUserAgent, mapStatus } from './CMAFIngest.js'
import { splitInitSegment, splitMediaSegment } from './CMAFTracks.js'
import { BufferUploadCommandType, BufferUploadStopAction, CMAFError } from './SecureVideoTypes.js'

const VIDEO = { id: 1, handler: 'vide' as const, timescale: 90000 }
const AUDIO = {
  id: 2,
  handler: 'soun' as const,
  timescale: 32000,
  defaultSampleDuration: 1024,
}
const BASE = '/v1/token/'
const SENSOR_UUID = '6E4A1C2B-0D3F-4A5B-9C8D-7E6F5A4B3C2D'
const KEY = deriveContentKey(Buffer.alloc(32, 7), 1n)

interface Request {
  path: string
  contentType: string
  userAgent?: string
  extinf?: string
  body: string
}

function fragment(seconds: number, nonSyncStart = false, options: TestSegmentOptions = {}): Buffer {
  return mediaSegment(1, [
    {
      trackId: 1,
      durations: [seconds * 45000, seconds * 45000],
      samples: [
        Buffer.alloc(100, 1),
        Buffer.alloc(100, 1),
      ],
      nonSyncStart,
    },
    {
      trackId: 2,
      durations: [1024],
      samples: [
        Buffer.alloc(20, 2),
      ],
    },
  ], options)
}

function open(body: string): Buffer {
  const data = Buffer.from(body, 'latin1')
  const decipher = createDecipheriv('aes-256-gcm', KEY.key, data.subarray(0, 16))
  decipher.setAuthTag(data.subarray(-16))
  return Buffer.concat([
    decipher.update(data.subarray(16, -16)),
    decipher.final(),
  ])
}

function fakeClient(requests: Request[], status: (path: string, attempt: number) => number, attempts: Map<string, number>) {
  return {
    on: vi.fn(),
    closed: false,
    destroyed: false,
    close: vi.fn(),
    request: (headers: http2.OutgoingHttpHeaders) => {
      const stream = new EventEmitter() as EventEmitter & { end(body: Buffer): void }
      stream.end = (body) => {
        const path = String(headers[':path']).slice(BASE.length)
        const attempt = attempts.get(path) ?? 0
        attempts.set(path, attempt + 1)
        requests.push({
          path,
          contentType: String(headers['content-type']),
          userAgent: headers['user-agent'] as string | undefined,
          extinf: headers['x-extinf-duration'] as string | undefined,
          body: body.toString('latin1'),
        })
        setImmediate(() => {
          stream.emit('response', {
            ':status': status(path, attempt),
            'x-apple-request-uuid': '4f1c',
          })
          stream.emit('end')
        })
      }
      return stream
    },
  } as unknown as http2.ClientHttp2Session
}

function setup(segments: CMAFSegment[], status: (path: string, attempt: number) => number = () => 201, key: CMAFContentKey | null = KEY) {
  const requests: Request[] = []
  const events: string[] = []
  const errors: string[] = []
  const attempts = new Map<string, number>()
  let sessionNumber = 0n
  const connect = vi.spyOn(http2, 'connect').mockImplementation(() => fakeClient(requests, status, attempts))

  let resolveDone!: () => void
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve
  })
  const delegate: CMAFRecordingDelegate = {
    async* streamClip() {
      try {
        yield* segments
      } finally {
        // the generator is closed in the upload's cleanup, after the last request; give the event loop a few turns
        setTimeout(resolveDone, 20)
      }
    },
  }
  const context: CMAFIngestContext = {
    userAgent: () => 'test-agent/1.0',
    credentials: () => ({
      publishingPoint: { url: `https://ingest.example.com${BASE}`, serverCACertificates: [] },
      privateKey: 'key',
      clientCertificate: Buffer.from('cert'),
      keys: [],
    }) as unknown as SecureVideoIngestCredentials,
    nextSessionNumber: () => ++sessionNumber,
    contentKey: () => key ?? undefined,
    sensorUUID: () => SENSOR_UUID,
    reportSessionStart: number => events.push(`start ${number}`),
    reportSessionStop: number => events.push(`stop ${number}`),
    reportError: (number, error, detail) => {
      events.push(`error ${number} ${error}`)
      errors.push(detail ?? '')
    },
  }

  const ingest = new CMAFIngest(delegate, context)
  const clipId = ingest.handleUploadCommand({ sessionId: 99n, command: BufferUploadCommandType.START_AND_STOP })
  return {
    requests,
    events,
    errors,
    clipId,
    done,
    connects: () => connect.mock.calls.length,
  }
}

function videoSegments(requests: Request[], session: number) {
  return requests.filter(request => request.path.startsWith(`session_${session}/high/segment_`)).length
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('cMAFIngest', () => {
  it('builds the multivariant playlist in the form of the iCloud ingest sample', () => {
    const tracks = splitInitSegment(initSegment([VIDEO, AUDIO]))
    const segments = [
      splitMediaSegment(fragment(4), tracks),
      splitMediaSegment(fragment(2), tracks),
    ]
    const rate = (part: CMAFTrackSegment) => part.data.length * 8 / part.duration
    const average = (parts: CMAFTrackSegment[]) =>
      parts.reduce((sum, part) => sum + part.data.length, 0) * 8 / parts.reduce((sum, part) => sum + part.duration, 0)
    const [video, audio] = [0, 1].map(index => segments.map(parts => parts[index]))
    const peak = Math.ceil(Math.max(...video.map(rate)) + Math.max(...audio.map(rate)))
    const mean = Math.ceil(average(video) + average(audio))

    expect(buildMultivariantPlaylist(tracks, segments).split('\n')).toEqual([
      '#EXTM3U',
      '#EXT-X-VERSION:11',
      '#EXT-X-INDEPENDENT-SEGMENTS',
      '',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Camera Audio",DEFAULT=YES,CHANNELS="1",URI="audio1/index.m3u8"',
      '',
      `#EXT-X-STREAM-INF:BANDWIDTH=${peak},AVERAGE-BANDWIDTH=${mean},RESOLUTION=1920x1080,CODECS="hvc1.1.6.L93.B0,mp4a.40.2",AUDIO="aud"`,
      'high/index.m3u8',
      '',
    ])
  })

  it('lists one variant per video track, highest first', () => {
    const tracks = splitInitSegment(initSegment([
      {
        ...VIDEO,
        id: 3,
        width: 640,
        height: 360,
      },
      VIDEO,
    ]))
    const lines = buildMultivariantPlaylist(tracks, []).split('\n')

    expect(lines.filter(line => !line.startsWith('#') && line)).toEqual(['high/index.m3u8', 'mid/index.m3u8'])
    expect(lines.some(line => line.startsWith('#EXT-X-MEDIA') || line.includes('AUDIO='))).toBe(false)
  })

  it('formats the user agent of the iCloud ingest', () => {
    expect(formatUserAgent({
      software: 'camera.ui-homekit',
      vendor: 'Acme',
      model: 'Cam (2); 4K',
      firmwareVersion: 'v1:2',
    }))
      .toBe('HKSV/3.0 camera.ui-homekit (Acme; Cam 2 4K; v1 2)')
    expect(formatUserAgent({
      software: 'Home Helper 1.0',
      vendor: '',
      model: 'G234',
      firmwareVersion: '4.56.21',
    }))
      .toBe('HKSV/3.0 Home-Helper-1.0 (unknown; G234; 4.56.21)')
  })

  it('builds the initial and the final media playlist', () => {
    const [video] = splitInitSegment(initSegment([VIDEO]))

    expect(buildMediaPlaylist(video, 5).split('\n')).toEqual([
      '#EXTM3U',
      '#EXT-X-VERSION:11',
      '#EXT-X-TARGETDURATION:5',
      '#EXT-X-MEDIA-SEQUENCE:1001',
      '#EXT-X-PLAYLIST-TYPE:EVENT',
      '#EXT-X-INDEPENDENT-SEGMENTS',
      '#EXT-X-MAP:URI="high.init"',
      '',
    ])

    const final = buildMediaPlaylist(video, 5, [4, 6.4]).split('\n')
    expect(final).toContain('#EXT-X-TARGETDURATION:6')
    expect(final.slice(final.indexOf('#EXTINF:4.00000,'))).toEqual([
      '#EXTINF:4.00000,',
      'segment_1001.m4s',
      '#EXTINF:6.40000,',
      'segment_1002.m4s',
      '#EXT-X-ENDLIST',
      '',
    ])
  })

  it('seals every object and announces the key, the sensor and the clip start', async () => {
    const ntp = BigInt(Date.UTC(2026, 10, 25, 19, 46, 55) / 1000 + 2208988800) << 32n
    const init = initSegment([VIDEO, AUDIO])
    const { requests, done } = setup([
      {
        type: 'init',
        data: init,
      },
      {
        type: 'media',
        data: fragment(4, false, {
          prft: { trackId: 1, ntp, mediaTime: 0n },
        }),
      },
      {
        type: 'media',
        data: fragment(4),
        last: true,
      },
    ])
    await done

    const multivariant = requests.find(request => request.path === 'session_1/index.m3u8')!.body
    expect(multivariant).toContain('#EXT-X-SESSION-KEY:METHOD=AES-256-GCM,URI="hksv3:14000.key"')
    expect(multivariant).toContain(`#EXT-X-SESSION-DATA:DATA-ID="com.apple.homekit.sensor-id",VALUE="${SENSOR_UUID}"`)
    const timestamp = /DATA-ID="com\.apple\.encrypted-datetime\.timestamp",VALUE="([^"]+)"/.exec(multivariant)![1]
    expect(JSON.parse(Buffer.from(timestamp, 'base64').toString('utf8')).kid).toBe('14000')

    const media = requests.filter(request => request.path === 'session_1/high/index.m3u8').map(request => request.body.split('\n'))
    for (const lines of media) {
      expect(lines[lines.findIndex(line => line.startsWith('#EXT-X-MAP')) - 1]).toBe('#EXT-X-KEY:METHOD=AES-256-GCM,URI="hksv3:14000.key"')
    }
    const [video] = splitInitSegment(init)
    expect(requests.find(request => request.path === 'session_1/high/high.init')!.body.length).toBe(video.init.length + 32)
    const [firstVideo] = splitMediaSegment(fragment(4, false, {
      prft: { trackId: 1, ntp, mediaTime: 0n },
    }), splitInitSegment(init))
    expect(requests.find(request => request.path === 'session_1/high/segment_1001.m4s')!.body.length).toBe(firstVideo.data.length + 32)
  })

  it('uploads nothing without a content key', () => {
    const { requests, events } = setup([
      {
        type: 'init',
        data: initSegment([VIDEO, AUDIO]),
      },
    ], undefined, null)

    expect(events).toEqual([`error 1 ${CMAFError.INVALID_STATE}`])
    expect(requests).toEqual([])
  })

  it('formats durations with five decimals', () => {
    expect(formatDuration(4)).toBe('4.00000')
    expect(formatDuration(4.123456)).toBe('4.12346')
  })

  it('uploads a clip in the order of the Matter HLS ingest', async () => {
    const { requests, events, clipId, done } = setup([
      {
        type: 'init',
        data: initSegment([VIDEO, AUDIO]),
      },
      {
        type: 'media',
        data: fragment(4),
      },
      {
        type: 'media',
        data: fragment(4),
        last: true,
      },
    ])
    await done

    expect(requests.map(({ path, contentType, extinf }) => `${path} ${contentType}${extinf
      ? ` ${extinf}`
      : ''}`)).toEqual([
      'session_1/index.m3u8 application/vnd.apple.mpegurl',
      'session_1/high/index.m3u8 application/vnd.apple.mpegurl',
      'session_1/audio1/index.m3u8 application/vnd.apple.mpegurl',
      'session_1/high/high.init video/mp4',
      'session_1/audio1/audio1.init video/mp4',
      'session_1/high/segment_1001.m4s video/iso.segment 4.00000',
      'session_1/audio1/segment_1001.m4s video/iso.segment 4.00000',
      'session_1/high/segment_1002.m4s video/iso.segment 4.00000',
      'session_1/audio1/segment_1002.m4s video/iso.segment 4.00000',
      'session_1/high/index.m3u8 application/vnd.apple.mpegurl',
      'session_1/audio1/index.m3u8 application/vnd.apple.mpegurl',
    ])
    expect(requests.every(request => request.userAgent === 'test-agent/1.0')).toBe(true)
    expect(requests[1].body).not.toContain('#EXT-X-ENDLIST')
    expect(requests[9].body).toContain('segment_1002.m4s\n#EXT-X-ENDLIST')
    expect(events).toEqual(['start 1', 'stop 1'])
    // the hub links the upload to its clip through the first CMAF session number
    expect(clipId).toBe(1n)
  })

  it('continues a recording longer than five minutes in the next session', async () => {
    const { requests, events, done } = setup([
      {
        type: 'init',
        data: initSegment([VIDEO, AUDIO]),
      },
      {
        type: 'media',
        data: fragment(100),
      },
      {
        type: 'media',
        data: fragment(100),
      },
      {
        type: 'media',
        data: fragment(90),
      },
      {
        type: 'media',
        data: fragment(100),
      },
      {
        type: 'media',
        data: fragment(100),
        last: true,
      },
    ])
    await done

    expect(videoSegments(requests, 1)).toBe(3)
    expect(videoSegments(requests, 2)).toBe(2)
    const paths = requests.map(request => request.path)
    expect(paths.indexOf('session_2/index.m3u8')).toBeGreaterThan(paths.lastIndexOf('session_1/audio1/index.m3u8'))
    expect(events).toEqual([
      'start 1',
      'stop 1',
      'start 2',
      'stop 2',
    ])
  })

  it('never leaves a session with a single segment', async () => {
    const { requests, done } = setup([
      {
        type: 'init',
        data: initSegment([VIDEO, AUDIO]),
      },
      {
        type: 'media',
        data: fragment(100),
      },
      {
        type: 'media',
        data: fragment(100),
      },
      {
        type: 'media',
        data: fragment(50),
      },
      {
        type: 'media',
        data: fragment(100),
        last: true,
      },
    ])
    await done

    // 100 + 100 + 50 fit, but the last 100 would then form a session of its own
    expect(videoSegments(requests, 1)).toBe(2)
    expect(videoSegments(requests, 2)).toBe(2)
  })

  it('lets a fragment without a sync sample continue the segment before it', async () => {
    const { requests, done } = setup([
      {
        type: 'init',
        data: initSegment([VIDEO, AUDIO]),
      },
      {
        type: 'media',
        data: fragment(2),
      },
      {
        type: 'media',
        data: fragment(0.5, true),
      },
      {
        type: 'media',
        data: fragment(2),
        last: true,
      },
    ])
    await done

    const video = requests.filter(request => request.path.startsWith('session_1/high/segment_'))
    expect(video.map(request => `${request.path.split('/').pop()} ${request.extinf}`)).toEqual(['segment_1001.m4s 2.50000', 'segment_1002.m4s 2.00000'])
    expect(open(video[0].body).toString('latin1').split('moof').length - 1).toBe(2)
  })

  it('sends a request again on a new connection after a server error', async () => {
    const { requests, events, connects, done } = setup([
      {
        type: 'init',
        data: initSegment([VIDEO, AUDIO]),
      },
      {
        type: 'media',
        data: fragment(4),
        last: true,
      },
    ], (path, attempt) => (path === 'session_1/index.m3u8' && attempt === 0
      ? 503
      : 201))
    await done

    expect(requests.filter(request => request.path === 'session_1/index.m3u8')).toHaveLength(2)
    expect(connects()).toBe(2)
    expect(events).toEqual(['start 1', 'stop 1'])
  })

  it('reports the first refusal once and closes the opened tracks', async () => {
    const { requests, events, errors, done } = setup([
      {
        type: 'init',
        data: initSegment([VIDEO, AUDIO]),
      },
      {
        type: 'media',
        data: fragment(4),
      },
      {
        type: 'media',
        data: fragment(4),
        last: true,
      },
    ], path => (path.endsWith('segment_1001.m4s')
      ? 400
      : 201))
    await done

    expect(events).toEqual(['start 1', `error 1 ${CMAFError.HTTP_BAD_REQUEST}`])
    expect(errors[0]).toMatch(/^PUT session_1\/(high|audio1)\/segment_1001\.m4s \(\d+ bytes\) -> 400 x-apple-request-uuid=4f1c$/)
    // a 4xx is not sent again
    expect(requests.filter(request => request.path === 'session_1/high/segment_1001.m4s')).toHaveLength(1)
    // the server saw the session begin, so its tracks are closed even though the upload failed
    expect(requests.slice(-2).map(request => request.path)).toEqual(['session_1/high/index.m3u8', 'session_1/audio1/index.m3u8'])
    expect(requests.at(-1)!.body).toContain('#EXT-X-ENDLIST')
  })

  it('passes the stop command to the delegate', () => {
    const handleUploadStop = vi.fn()
    const delegate = {
      streamClip: vi.fn(),
      handleUploadStop,
    } as unknown as CMAFRecordingDelegate
    const ingest = new CMAFIngest(delegate, {} as CMAFIngestContext)
    const stop = {
      sessionId: 7n,
      command: BufferUploadCommandType.STOP,
      stop: 123n,
      stopAction: BufferUploadStopAction.FINALIZE,
    }

    expect(ingest.handleUploadCommand(stop)).toBe(0n)
    expect(handleUploadStop).toHaveBeenCalledWith(stop)
  })

  it('maps http statuses to cmaf errors', () => {
    expect(mapStatus(400)).toBe(CMAFError.HTTP_BAD_REQUEST)
    expect(mapStatus(401)).toBe(CMAFError.HTTP_INVALID_TOKEN)
    expect(mapStatus(403)).toBe(CMAFError.HTTP_INVALID_TOKEN)
    expect(mapStatus(404)).toBe(CMAFError.HTTP_NOT_FOUND)
    expect(mapStatus(412)).toBe(CMAFError.HTTP_INIT_MISSING)
    expect(mapStatus(415)).toBe(CMAFError.HTTP_UNSUPPORTED_MEDIA_TYPE)
    expect(mapStatus(503)).toBe(CMAFError.HTTP_SERVICE_UNAVAILABLE)
    expect(mapStatus(500)).toBe(CMAFError.HTTP_INTERNAL_SERVER_ERROR)
    expect(mapStatus(418)).toBe(CMAFError.UNKNOWN)
  })
})
