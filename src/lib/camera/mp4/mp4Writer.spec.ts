import type { Mp4Box, Mp4Sample } from './mp4Boxes.js'
import type { Mp4StreamSample, Mp4StreamTracks } from './Mp4StreamReader.js'
import type { SegmentRun } from './mp4Writer.js'

import { Buffer } from 'node:buffer'

import { describe, expect, it } from 'vitest'

import { box, hvcC, initializationSegment, opusSampleEntry, streamTracksOf, uint32, visualSampleEntry } from '../../../test-utils/mp4Fixtures.js'
import { detachedReporter } from '../../../test-utils/reporterFixtures.js'
import { RTP_VECTORS, tierFrameData } from '../../../test-utils/rtpVectors.js'
import { ProducerReferenceTimeWriter } from '../recording/ProducerReferenceTimeWriter.js'
import { ServedRecordings } from '../recording/ServedRecording.js'
import {
  readProducerReferenceTime,
  readSampleDefaults,
  readTrackBoxEntry,
  readTrackBoxEntryBytes,
  readTrackBoxes,
  readTrackBoxParameterSets,
  readTrackFragments,
  readTrackSamples,
  readVideoTrackBox,
  walkBoxes,
} from './mp4Boxes.js'
import { Mp4StreamReader } from './Mp4StreamReader.js'
import { writeInitializationSegment, writeKeyframeInitializationSegment, writeKeyframeMovie, writeProducerReferenceTime, writeSegment } from './mp4Writer.js'

// The boxes whose children the tree below descends into, and the full boxes whose version and flags it reads.
const CONTAINERS = new Set([
  'dinf',
  'mdia',
  'minf',
  'moov',
  'mvex',
  'stbl',
  'trak',
])
const FULL_BOXES = new Set([
  'dref',
  'hdlr',
  'mdhd',
  'mvhd',
  'smhd',
  'stco',
  'stsc',
  'stsd',
  'stsz',
  'stts',
  'tkhd',
  'trex',
  'url ',
  'vmhd',
])

// A box's type, its version and flags when it is a full box, and its children when it is a container, a data reference's entries among them.
interface BoxTree {
  type: string
  versionAndFlags?: number
  children?: BoxTree[]
}

// The tree of the boxes in a stretch of a buffer.
function treeOf(data: Buffer, start = 0, end = data.length): BoxTree[] {
  return walkBoxes(data, start, end).boxes.map(({ end, payload, type }) => {
    const node: BoxTree = { type }

    if (FULL_BOXES.has(type)) {
      node.versionAndFlags = data.readUInt32BE(payload)
    }

    if (CONTAINERS.has(type)) {
      node.children = treeOf(data, payload, end)
    }

    if (type === 'dref') {
      node.children = treeOf(data, payload + 8, end)
    }

    return node
  })
}

// The one top-level box of a type a buffer holds.
function only(data: Buffer, type: string): Mp4Box {
  return walkBoxes(data).boxes.find(candidate => candidate.type === type)!
}

// Each sample of a track a segment holds as the box reader reads it, its octets read at its offset in place of the offset.
function samplesOf(data: Buffer, trackId: number): (Omit<Mp4Sample, 'offset'> & { data: Buffer })[] {
  const { samples } = readTrackSamples(data, only(data, 'moof'), { limit: 4096, trackId })

  return samples.map(({ offset, size, ...sample }) => ({
    ...sample,
    data: data.subarray(offset, offset + size),
    size,
  }))
}

// What a stream reader reads from a whole movie: its tracks and every sample, in order.
function readMovie(movie: Buffer): { samples: Mp4StreamSample[], tracks: Mp4StreamTracks } {
  const samples: Mp4StreamSample[] = []
  let tracks: Mp4StreamTracks = {}

  new Mp4StreamReader({
    fail: (reason) => {
      throw new Error(reason)
    },
    fragmentEnd: () => undefined,
    sample: (sample) => {
      samples.push(sample)
    },
    tracks: (read) => {
      tracks = read
    },
  }).write(movie)

  return { samples, tracks }
}

// The vectors' frames, each its NAL units: a keyframe whose units open with its parameter sets, two frames after it and a second keyframe.
const HEVC = RTP_VECTORS.stream.frames.map(({ units }) => units.map(unit => Buffer.from(unit, 'hex')))

// The parameter sets the stream's keyframes open with, and an SEI of exactly a NAL unit header's two octets.
const HEVC_SETS = HEVC[0].slice(0, 3)
const SEI = Buffer.from('4e01', 'hex')

// A stream's picture under an hev1 entry whose hvcC holds the parameter sets in arrays left unmarked, as ffmpeg writes an hev1 entry's, a pixel aspect
// ratio box after it, and its sound as Opus.
const PASP = box('pasp', uint32(1), uint32(1))
const STREAM_VIDEO_ENTRY = visualSampleEntry('hev1', 64, 36, hvcC(HEVC_SETS.map((unit, index) => ({
  complete: false,
  type: 32 + index,
  units: [unit],
}))), PASP)
const OPUS_ENTRY = opusSampleEntry()
const STREAM = streamTracksOf(initializationSegment(
  {
    handler: 'vide',
    id: 3,
    sampleEntry: STREAM_VIDEO_ENTRY,
    timescale: 90000,
  },
  {
    handler: 'soun',
    id: 5,
    sampleEntry: OPUS_ENTRY,
    timescale: 48000,
  },
))

// A stream whose picture's hvcC holds no parameter sets.
const BARE = streamTracksOf(initializationSegment({
  handler: 'vide',
  id: 1,
  sampleEntry: visualSampleEntry('hvc1', 64, 36, hvcC([])),
  timescale: 90000,
}))

// The tree of an initialization segment's track, its media information header given.
function trakTree(mediaInformation: BoxTree): BoxTree {
  return {
    children: [
      { type: 'tkhd', versionAndFlags: 3 },
      {
        children: [
          { type: 'mdhd', versionAndFlags: 0 },
          { type: 'hdlr', versionAndFlags: 0 },
          {
            children: [
              mediaInformation,
              {
                children: [
                  {
                    children: [
                      { type: 'url ', versionAndFlags: 1 },
                    ],
                    type: 'dref',
                    versionAndFlags: 0,
                  },
                ],
                type: 'dinf',
              },
              {
                children: [
                  { type: 'stsd', versionAndFlags: 0 },
                  { type: 'stts', versionAndFlags: 0 },
                  { type: 'stsc', versionAndFlags: 0 },
                  { type: 'stsz', versionAndFlags: 0 },
                  { type: 'stco', versionAndFlags: 0 },
                ],
                type: 'stbl',
              },
            ],
            type: 'minf',
          },
        ],
        type: 'mdia',
      },
    ],
    type: 'trak',
  }
}

// Each array of an hvcC's record: the octet naming its completeness and NAL unit type, and its count of units.
function arraysOf(entry: Buffer): [number, number][] {
  const record = walkBoxes(entry, 8 + 78).boxes.find(({ type }) => type === 'hvcC')!
  const arrays: [number, number][] = []
  let at = record.payload + 23

  for (let array = 0; array < entry.readUInt8(record.payload + 22); array++) {
    const count = entry.readUInt16BE(at + 1)

    arrays.push([
      entry.readUInt8(at),
      count,
    ])
    at += 3

    for (let unit = 0; unit < count; unit++) {
      at += 2 + entry.readUInt16BE(at)
    }
  }

  return arrays
}

describe('mp4Writer', () => {
  it('writes an initialization segment of ffmpeg\'s boxes and brands that reads back through the box readers, the picture under hvc1 with the stream\'s '
    + 'own fields, boxes and codec, its parameter set arrays marked complete, and the sound under the stream\'s own Opus entry, one of picture alone, and '
    + 'one of a picture whose record holds no parameter sets with the sets handed in beside it, refusing it when given none', () => {
    const segment = writeInitializationSegment({ audio: STREAM.audio, video: STREAM.video! })
    const moov = only(segment, 'moov')
    const trackBoxes = readTrackBoxes(segment, moov)
    const [video, audio] = trackBoxes
    const written = readTrackBoxEntryBytes(segment, video)!

    expect(walkBoxes(segment).complete).toBe(true)
    expect(treeOf(segment)).toEqual([
      { type: 'ftyp' },
      {
        children: [
          { type: 'mvhd', versionAndFlags: 0 },
          trakTree({ type: 'vmhd', versionAndFlags: 1 }),
          trakTree({ type: 'smhd', versionAndFlags: 0 }),
          {
            children: [
              { type: 'trex', versionAndFlags: 0 },
              { type: 'trex', versionAndFlags: 0 },
            ],
            type: 'mvex',
          },
        ],
        type: 'moov',
      },
    ])

    const ftyp = only(segment, 'ftyp')

    expect(segment.subarray(ftyp.payload, ftyp.end)).toEqual(Buffer.concat([
      Buffer.from('iso5', 'latin1'),
      uint32(512),
      Buffer.from('iso5iso6mp41', 'latin1'),
    ]))
    expect(trackBoxes.map(({ track }) => track)).toEqual([
      { handler: 'vide', id: 1, timescale: 90000 },
      { handler: 'soun', id: 2, timescale: 48000 },
    ])
    expect(readVideoTrackBox(trackBoxes)).toBe(video)
    expect(readTrackBoxEntry(segment, video)).toStrictEqual({
      codec: 'hvc1.1.6.L120.90',
      height: 36,
      type: 'hvc1',
      width: 64,
    })
    expect(readTrackBoxEntry(segment, audio)).toStrictEqual({ channels: 1, codec: 'Opus', type: 'Opus' })
    expect(readTrackBoxEntryBytes(segment, audio)).toEqual(OPUS_ENTRY)
    // The written entry holds the stream's fields and boxes, its hvcC's parameter set arrays marked complete where the stream's are not, and every other
    // octet as the stream wrote it.
    expect(written.subarray(8, 8 + 78)).toEqual(STREAM_VIDEO_ENTRY.subarray(8, 8 + 78))
    expect(arraysOf(STREAM_VIDEO_ENTRY)).toEqual([
      [32, 1],
      [33, 1],
      [34, 1],
    ])
    expect(arraysOf(written)).toEqual([
      [0x80 | 32, 1],
      [0x80 | 33, 1],
      [0x80 | 34, 1],
    ])
    expect(Array.from(written.subarray(8 + 78)).filter((octet, at) => octet !== STREAM_VIDEO_ENTRY[8 + 78 + at])).toEqual([0x80 | 32, 0x80 | 33, 0x80 | 34])
    expect(written).toHaveLength(STREAM_VIDEO_ENTRY.length)
    expect(readTrackBoxParameterSets(segment, video, { lengthSize: 4, limit: 16384 })?.units).toEqual(HEVC_SETS)
    expect(readSampleDefaults(segment, moov)).toEqual(new Map([
      [
        1,
        { duration: 0, flags: 0, size: 0 },
      ],
      [
        2,
        { duration: 0, flags: 0, size: 0 },
      ],
    ]))

    const pictureAlone = writeInitializationSegment({ video: STREAM.video! })
    const aloneMoov = only(pictureAlone, 'moov')

    expect(readTrackBoxes(pictureAlone, aloneMoov).map(({ track }) => track)).toEqual([
      { handler: 'vide', id: 1, timescale: 90000 },
    ])
    expect(treeOf(pictureAlone)[1].children!.map(({ type }) => type)).toEqual(['mvhd', 'trak', 'mvex'])
    expect(readSampleDefaults(pictureAlone, aloneMoov).size).toBe(1)

    // The parameter sets handed in out of their types' order, an SEI among them.
    const handed = writeInitializationSegment({
      parameterSets: tierFrameData([
        SEI,
        HEVC_SETS[1],
        HEVC_SETS[0],
        HEVC_SETS[2],
      ]),
      video: BARE.video!,
    })
    const [handedVideo] = readTrackBoxes(handed, only(handed, 'moov'))

    expect(BARE.video?.parameterSets).toHaveLength(0)
    expect(readTrackBoxParameterSets(handed, handedVideo, { lengthSize: 4, limit: 16384 })?.units).toEqual([...HEVC_SETS, SEI])
    expect(arraysOf(readTrackBoxEntryBytes(handed, handedVideo)!)).toEqual([
      [0x80 | 32, 1],
      [0x80 | 33, 1],
      [0x80 | 34, 1],
      [39, 1],
    ])
    expect(() => writeInitializationSegment({ video: BARE.video! })).toThrow(new RangeError('The stream\'s video track carries no parameter sets in its '
      + 'sample entry and none were given, and an hvc1 sample entry cannot be decoded without them.'))
  })

  it('writes a movie of one keyframe that reads back as one picture track holding that keyframe alone, sync, at decode time 0 with the duration given, '
    + 'under the description\'s parameter sets', () => {
    const keyframe = tierFrameData(HEVC[0])
    const movie = writeKeyframeMovie({ duration: 3000, keyframe, video: STREAM.video! })
    const { samples, tracks } = readMovie(movie)

    expect(tracks.audio).toBeUndefined()
    expect(tracks.video).toMatchObject({ height: 36, timescale: 90000, width: 64 })
    expect(tracks.video!.parameterSets).toEqual(STREAM.video!.parameterSets)
    expect(samples).toEqual([
      {
        compositionOffset: 0,
        data: keyframe,
        decodeTime: 0n,
        duration: 3000,
        sync: true,
        track: tracks.video,
      },
    ])
    expect(movie.subarray(0, writeKeyframeInitializationSegment({ keyframe, video: STREAM.video! }).length))
      .toEqual(writeInitializationSegment({ video: STREAM.video! }))
  })

  it('writes a keyframe\'s initialization segment and movie under the keyframe\'s own parameter sets for a picture whose description holds none, and '
    + 'throws the initialization segment\'s RangeError where neither holds them', () => {
    const keyframe = tierFrameData(HEVC[0])
    const { samples, tracks } = readMovie(writeKeyframeMovie({ duration: 1500, keyframe, video: BARE.video! }))

    expect(BARE.video!.parameterSets).toHaveLength(0)
    expect(tracks.video!.parameterSets).toEqual(tierFrameData(HEVC_SETS))
    expect(samples.map(({ data, duration }) => [data, duration])).toEqual([
      [keyframe, 1500],
    ])
    expect(writeKeyframeInitializationSegment({ audio: STREAM.audio, keyframe, video: BARE.video! }))
      .toEqual(writeInitializationSegment({
        audio: STREAM.audio,
        parameterSets: tierFrameData(HEVC_SETS),
        video: BARE.video!,
      }))

    // A frame after the keyframe carries no parameter set, which means a picture whose description holds none has none at all.
    const bare = tierFrameData(HEVC[1])
    const refusal = new RangeError('The stream\'s video track carries no parameter sets in its sample entry and none were given, and an hvc1 sample entry '
      + 'cannot be decoded without them.')

    expect(() => writeKeyframeInitializationSegment({ keyframe: bare, video: BARE.video! })).toThrow(refusal)
    expect(() => writeKeyframeMovie({ duration: 1500, keyframe: bare, video: BARE.video! })).toThrow(refusal)
  })

  it('writes the header fields ffmpeg writes: the sound track header\'s alternate group 1 and full volume, the picture\'s width and height in 16.16 fixed '
    + 'point, and a movie timescale of 48000 with a sound track and 1000 without', () => {
    // A child box of a box, and a track header's fields from its version and flags on: the alternate group, the volume, the width and the height.
    const childOf = (data: Buffer, parent: Mp4Box, type: string): Mp4Box => walkBoxes(data, parent.payload, parent.end).boxes.find(child => child.type === type)!
    const headerOf = (data: Buffer, trak: Mp4Box): number[] => {
      const { payload } = childOf(data, trak, 'tkhd')

      return [
        data.readUInt16BE(payload + 34),
        data.readUInt16BE(payload + 36),
        data.readUInt32BE(payload + 76),
        data.readUInt32BE(payload + 80),
      ]
    }
    // A movie header's timescale, from its version and flags on.
    const movieTimescaleOf = (data: Buffer): number => data.readUInt32BE(childOf(data, only(data, 'moov'), 'mvhd').payload + 12)
    const segment = writeInitializationSegment({ audio: STREAM.audio, video: STREAM.video! })
    const pictureAlone = writeInitializationSegment({ video: STREAM.video! })
    const traks = walkBoxes(segment, only(segment, 'moov').payload, only(segment, 'moov').end).boxes.filter(({ type }) => type === 'trak')

    expect(traks.map(trak => headerOf(segment, trak))).toEqual([
      [0, 0, 64 * 0x10000, 36 * 0x10000],
      [1, 0x0100, 0, 0],
    ])
    expect(headerOf(pictureAlone, childOf(pictureAlone, only(pictureAlone, 'moov'), 'trak'))).toEqual([0, 0, 64 * 0x10000, 36 * 0x10000])
    expect(movieTimescaleOf(segment)).toBe(48000)
    expect(movieTimescaleOf(pictureAlone)).toBe(1000)
  })

  it('writes a segment whose every sample reads back through the box readers with its octets, decode time past 2^32, duration, size, sync flag and signed '
    + 'composition offset, no traf for a track with no samples, and an initialization segment and a segment the producer reference time writer passes '
    + 'and a served recording places', () => {
    const video: SegmentRun = {
      decodeTime: 2n ** 32n + 3000n,
      samples: [
        {
          compositionOffset: 6000,
          data: tierFrameData(HEVC[0].slice(3)),
          duration: 3000,
          sync: true,
        },
        {
          compositionOffset: -3003,
          data: tierFrameData(HEVC[1]),
          duration: 3003,
          sync: false,
        },
        {
          compositionOffset: 0,
          data: tierFrameData(HEVC[2]),
          duration: 3000,
          sync: false,
        },
      ],
    }
    const audio: SegmentRun = {
      decodeTime: 96000n,
      samples: [
        {
          compositionOffset: 0,
          data: Buffer.from([0xFC, 1]),
          duration: 960,
          sync: false,
        },
        {
          compositionOffset: 0,
          data: Buffer.from([0xFC, 2, 3]),
          duration: 960,
          sync: false,
        },
      ],
    }
    const segment = writeSegment({ audio, sequenceNumber: 7, video })
    const moof = only(segment, 'moof')
    const mdat = only(segment, 'mdat')

    expect(walkBoxes(segment)).toMatchObject({ complete: true })
    expect(walkBoxes(segment).boxes.map(({ type }) => type)).toEqual(['moof', 'mdat'])
    expect(walkBoxes(segment, moof.payload, moof.end).boxes.map(({ type }) => type)).toEqual(['mfhd', 'traf', 'traf'])
    expect(segment.readUInt32BE(moof.payload + 12)).toBe(7)
    expect(mdat.end - mdat.payload).toBe([
      ...video.samples,
      ...audio.samples,
    ].reduce((total, { data }) => total + data.length, 0))
    expect(readTrackFragments(segment, moof)).toEqual([
      { baseMediaDecodeTime: 2n ** 32n + 3000n, duration: 9003n, trackId: 1 },
      { baseMediaDecodeTime: 96000n, duration: 1920n, trackId: 2 },
    ])
    expect(samplesOf(segment, 1)).toEqual([
      {
        compositionOffset: 6000,
        data: video.samples[0].data,
        decodeTime: 2n ** 32n + 3000n,
        duration: 3000,
        size: video.samples[0].data.length,
        sync: true,
      },
      {
        compositionOffset: -3003,
        data: video.samples[1].data,
        decodeTime: 2n ** 32n + 6000n,
        duration: 3003,
        size: video.samples[1].data.length,
        sync: false,
      },
      {
        compositionOffset: 0,
        data: video.samples[2].data,
        decodeTime: 2n ** 32n + 9003n,
        duration: 3000,
        size: video.samples[2].data.length,
        sync: false,
      },
    ])
    expect(samplesOf(segment, 2)).toEqual([
      {
        compositionOffset: 0,
        data: audio.samples[0].data,
        decodeTime: 96000n,
        duration: 960,
        size: 2,
        sync: true,
      },
      {
        compositionOffset: 0,
        data: audio.samples[1].data,
        decodeTime: 96960n,
        duration: 960,
        size: 3,
        sync: true,
      },
    ])

    for (const silent of [
      writeSegment({
        audio: { decodeTime: 0n, samples: [] },
        sequenceNumber: 8,
        video,
      }),
      writeSegment({ sequenceNumber: 9, video }),
    ]) {
      expect(readTrackFragments(silent, only(silent, 'moof')).map(({ trackId }) => trackId)).toEqual([1])
      expect(samplesOf(silent, 1).map(({ data }) => data)).toEqual(video.samples.map(({ data }) => data))
    }

    const writer = new ProducerReferenceTimeWriter()
    const recordings = new ServedRecordings({
      reporter: detachedReporter(),
      sensors: ['a1b2c3d4-0000-4000-8000-00000000000a'],
    })
    const recording = recordings.begin('a1b2c3d4-0000-4000-8000-00000000000a')
    const initialization = writer.writePacket(writeInitializationSegment({ audio: STREAM.audio, video: STREAM.video! }), 0)
    const fragment = writer.writePacket(segment, 1000)

    recording.add(initialization)
    recording.add(fragment)

    expect(initialization.initialization?.video).toEqual({ handler: 'vide', id: 1, timescale: 90000 })
    expect(fragment.fragments).toHaveLength(1)
    expect(fragment.fragments[0].runs.map(({ duration }) => duration)).toEqual([9003n, 1920n])
    expect(recording.closed).toBe(false)
    expect(recording.length).toBe(1)
    expect(recording.fragment(0)?.timescaleDuration).toBe(9003n)
    recordings[Symbol.dispose]()
  })

  it('writes a producer reference time box of 32 octets, version 1 with flags 24, that reads back as its track, NTP time and media time, each 64-bit '
    + 'value past 2^63 written modulo 2^64', () => {
    const bytes = writeProducerReferenceTime(2, 2n ** 64n + 2n ** 63n + 5n, 2n ** 64n + 2n ** 63n + 960n)
    const walk = walkBoxes(bytes)

    expect(bytes).toHaveLength(32)
    expect(walk).toMatchObject({ complete: true })
    expect(walk.boxes.map(({ type }) => type)).toEqual(['prft'])
    expect(bytes.readUInt32BE(8)).toBe(0x01000018)
    expect(readProducerReferenceTime(bytes, walk.boxes[0])).toEqual({
      mediaTime: 2n ** 63n + 960n,
      ntpTime: 2n ** 63n + 5n,
      trackId: 2,
      version: 1,
    })
  })
})
