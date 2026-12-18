import type { MockInstance } from 'vitest'

import type { CameraControllerOptions, PrepareStreamCallback, StreamRequestCallback } from '../controller/index.js'
import type { HAPConnection } from '../util/eventedhttp.js'
import type { CameraStreamingOptions, PrepareStreamRequest, PrepareStreamResponse, StreamingRequest } from './RTPStreamManagement.js'

import { Buffer } from 'node:buffer'
import { format } from 'node:util'

import createDebug from 'debug'
import tweetnacl from 'tweetnacl'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  buildEmitterConnection,
  buildMockConnection,
  buildSetupEndpointsTlv,
  createCameraControllerOptions,
  MockDelegate,
  mockRecordingOptions,
  mockStreamingOptions,
  SETUP_ENDPOINTS_DISABLED_SUITE,
  SETUP_ENDPOINTS_HUB_ANSWER,
  SETUP_ENDPOINTS_HUB_REQUEST,
  SETUP_ENDPOINTS_NARROW_PORTS,
} from '../../test-utils/cameraFixtures.js'
import { HAPHTTPClient } from '../../test-utils/HAPHTTPClient.js'
import { hubWrite, unreadableWriteSentence } from '../../test-utils/hubWrite.js'
import { PairVerifyClient } from '../../test-utils/PairVerifyClient.js'
import { settle } from '../../test-utils/settle.js'
import { withEmptyEntry } from '../../test-utils/tlvFixtures.js'
import { Accessory, AccessoryEventTypes, Categories, CharacteristicWarningType, MDNSAdvertiser } from '../Accessory.js'
import {
  AudioStreamingCodecType,
  AudioStreamingSamplerate,
} from '../camera/index.js'
import { Characteristic, CharacteristicEventTypes } from '../Characteristic.js'
import { CameraController } from '../controller/index.js'
import { HAPHTTPCode, HAPStatus } from '../HAPServer.js'
import { AccessoryInfo, PermissionTypes } from '../model/AccessoryInfo.js'
import { IdentifierCache } from '../model/IdentifierCache.js'
import { awaitEventOnce } from '../util/promise-utils.js'
import * as tlv from '../util/tlv.js'
import * as uuid from '../util/uuid.js'
import { decodeSetupEndpointsResponse, encodeSetupEndpointsRequest, SetupEndpointsStatus } from './capabilities/setupEndpoints.js'
import RTPProxy from './RTPProxy.js'
import { RTPStreamManagement, SRTPCryptoSuites, StreamRequestTypes } from './RTPStreamManagement.js'

import '../definitions/index.js'

// The keys and salts of the hub request and of the hub answer, each run of bytes counting up from its first.
const HUB_REQUEST_KEYS = {
  videoKey: Buffer.from('0102030405060708090a0b0c0d0e0f10', 'hex'),
  videoSalt: Buffer.from('1112131415161718191a1b1c1d1e', 'hex'),
  audioKey: Buffer.from('2122232425262728292a2b2c2d2e2f30', 'hex'),
  audioSalt: Buffer.from('3132333435363738393a3b3c3d3e', 'hex'),
}
const HUB_ANSWER_KEYS = {
  videoKey: Buffer.from('a1a2a3a4a5a6a7a8a9aaabacadaeafb0', 'hex'),
  videoSalt: Buffer.from('b1b2b3b4b5b6b7b8b9babbbcbdbe', 'hex'),
  audioKey: Buffer.from('c1c2c3c4c5c6c7c8c9cacbcccdcecfd0', 'hex'),
  audioSalt: Buffer.from('d1d2d3d4d5d6d7d8d9dadbdcddde', 'hex'),
}

// The session the hub request names.
const HUB_SESSION = 'a1b2c3d4-0000-4000-8000-0000000000b1'

// The prepared stream the hub answer encodes: its ports, SSRCs, keys and salts.
const HUB_PREPARE_RESPONSE: PrepareStreamResponse = {
  video: {
    port: 51010,
    ssrc: 0x0A0B0C0D,
    srtp_key: HUB_ANSWER_KEYS.videoKey,
    srtp_salt: HUB_ANSWER_KEYS.videoSalt,
  },
  audio: {
    port: 51012,
    ssrc: 0x0E0F1011,
    srtp_key: HUB_ANSWER_KEYS.audioKey,
    srtp_salt: HUB_ANSWER_KEYS.audioSalt,
  },
}

// The delegate answers each preparation with the hub answer's ports, SSRCs, keys and salts.
function answerWithHubAnswer(): MockInstance {
  return vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(((_request: unknown, callback: PrepareStreamCallback) => {
    callback(undefined, HUB_PREPARE_RESPONSE)
  }) as () => void)
}

function buildControllerOptions(streamingOptions: CameraStreamingOptions): CameraControllerOptions {
  return createCameraControllerOptions(mockRecordingOptions, streamingOptions)
}

function prepareOk(_request: unknown, callback: PrepareStreamCallback) {
  callback(undefined, {
    video: {
      port: 5000,
      ssrc: 1,
      srtp_key: Buffer.alloc(16),
      srtp_salt: Buffer.alloc(14),
    },
    audio: {
      port: 5001,
      ssrc: 2,
      srtp_key: Buffer.alloc(16),
      srtp_salt: Buffer.alloc(14),
    },
  })
}

function buildClosableConnection() {
  const listeners: Record<string, ((...a: unknown[]) => void)[]> = {}
  const c = {
    localAddress: '127.0.0.1',
    getLocalAddress: vi.fn().mockReturnValue('127.0.0.1'),
    setMaxListeners: vi.fn(),
    getMaxListeners: vi.fn().mockReturnValue(10),
    on: vi.fn((e: string, l: (...a: unknown[]) => void) => {
      (listeners[e] ??= []).push(l)
    }),
    removeListener: vi.fn((e: string, l: (...a: unknown[]) => void) => {
      listeners[e] = (listeners[e] ?? []).filter(x => x !== l)
    }),
    close: () => {
      for (const l of [
        ...(listeners.closed ?? []),
      ]) {
        l()
      }
    },
  }
  return c as unknown as HAPConnection & { close: () => void }
}

function startTlv(sessionId: string, command = 0x01): string {
  // only session control matters for END; START with garbage parameters fails synchronously, so we use END/START via delegate
  return selectedConfiguration(sessionId, command)
}

// The session the rows below set up, which buildSetupEndpointsTlv names where a row names none.
const SESSION = '11111111-1111-1111-1111-111111111111'

// The commands of a Selected RTP Stream Configuration write's session control.
const END_SESSION = 0x00
const START_SESSION = 0x01
const RECONFIGURE_SESSION = 0x04

// A TLV entry whose declared length runs past the bytes it holds, which no decode reads.
const CUT_SHORT = Buffer.from([0x01, 0x05, 0x00])

/* The selected video and audio parameters of a start, and the selected video parameters of a reconfigure. The video is H.264: its codec type, its codec
 * parameters (profile, level and packetization mode), its attributes (width, height and frame rate) and its RTP parameters (payload type, SSRC, maximum
 * bitrate and RTCP interval). The audio is Opus: its codec type, its codec parameters (channels, bitrate mode, sample rate and packet time), its RTP
 * parameters (payload type, SSRC, maximum bitrate, RTCP interval and comfort noise payload type) and its comfort noise flag.
 */
const VIDEO_ATTRIBUTES = tlv.encode(0x01, tlv.writeUInt16(1280), 0x02, tlv.writeUInt16(720), 0x03, 30)
const START_VIDEO_PARAMETERS = tlv.encode(
  0x01, 0x00,
  0x02, tlv.encode(0x01, 0x00, 0x02, 0x00, 0x03, 0x00),
  0x03, VIDEO_ATTRIBUTES,
  0x04, tlv.encode(0x01, 99, 0x02, tlv.writeUInt32(1), 0x03, tlv.writeUInt16(300), 0x04, tlv.writeFloat32LE(0.5)),
)
const START_AUDIO_PARAMETERS = tlv.encode(
  0x01, 0x03,
  0x02, tlv.encode(0x01, 1, 0x02, 0x00, 0x03, 0x01, 0x04, 20),
  0x03, tlv.encode(0x01, 110, 0x02, tlv.writeUInt32(2), 0x03, tlv.writeUInt16(24), 0x04, tlv.writeFloat32LE(0.5), 0x06, 13),
  0x04, 0x00,
)
const RECONFIGURE_VIDEO_PARAMETERS = tlv.encode(
  0x03, VIDEO_ATTRIBUTES,
  0x04, tlv.encode(0x03, tlv.writeUInt16(300), 0x04, tlv.writeFloat32LE(0.5)),
)

// A Selected RTP Stream Configuration value: its session control, naming the session and the command, then each parameters entry by its type.
function selectedConfiguration(sessionId: string, command: number, parameters: Record<number, Buffer> = {}): string {
  return Buffer.concat([
    tlv.encode(0x01, tlv.encode(0x01, uuid.write(sessionId), 0x02, command)),
    ...Object.entries(parameters).map(([type, value]) => tlv.encode(Number(type), value)),
  ]).toString('base64')
}

// Records each stream request the delegate hears as its type and session, answering it at once.
function recordStreamRequests(): string[] {
  const requests: string[] = []
  vi.spyOn(MockDelegate.prototype, 'handleStreamRequest').mockImplementation(((request: StreamingRequest, callback: StreamRequestCallback) => {
    requests.push(`${request.type}:${request.sessionID}`)
    callback()
  }) as () => void)

  return requests
}

describe('RTPStreamManagement', () => {
  describe('streaming options shared by all streams', () => {
    it('should leave the lists of the plugin alone', () => {
      const options: CameraStreamingOptions = {
        ...mockStreamingOptions,
        supportedCryptoSuites: [],
        audio: {
          codecs: [],
        },
      }

      const controller = new CameraController(buildControllerOptions(options))
      controller.constructServices()

      expect(options.audio?.codecs).toEqual([])
      expect(options.supportedCryptoSuites).toEqual([])
      // without a codec there is no audio, and that holds for every stream, not only for the first
      expect(controller.streamManagements.map(management => management.videoOnly)).toEqual([true, true])
      controller.handleFactoryReset()
    })

    it('should not merge legacy codec entries inside the options of the plugin', () => {
      const codecs = [
        { type: AudioStreamingCodecType.OPUS, samplerate: AudioStreamingSamplerate.KHZ_16 },
        { type: AudioStreamingCodecType.OPUS, samplerate: AudioStreamingSamplerate.KHZ_24 },
      ]
      const options: CameraStreamingOptions = {
        ...mockStreamingOptions,
        audio: { codecs },
      }

      const controller = new CameraController(buildControllerOptions(options))
      controller.constructServices()

      expect(codecs).toEqual([
        { type: AudioStreamingCodecType.OPUS, samplerate: AudioStreamingSamplerate.KHZ_16 },
        { type: AudioStreamingCodecType.OPUS, samplerate: AudioStreamingSamplerate.KHZ_24 },
      ])
      controller.handleFactoryReset()
    })
  })

  describe('_handleStartStream malformed TLV', () => {
    let controller: CameraController

    beforeEach(() => {
      controller = new CameraController(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions))
      controller.constructServices()
      controller.configureServices()
    })

    afterEach(() => {
      controller.handleFactoryReset()
    })

    it('empty video configuration should call callback with INVALID_VALUE_IN_REQUEST', () => {
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      const callback = vi.fn();

      // Empty video and audio parameters decode to empty records, and every indexed buffer access (e.g.
      // `videoParameters[VideoCodecParametersTypes.PROFILE_ID][0]`) would throw outside the parse's try.

      (rtp as any)._handleStartStream(Buffer.alloc(0), Buffer.alloc(0), callback)

      expect(callback).toHaveBeenCalledTimes(1)
      expect(callback.mock.calls[0][0]).toMatchObject({ hapStatus: HAPStatus.INVALID_VALUE_IN_REQUEST, name: 'UnreadableWriteError' })
    })

    it('video configuration missing CODEC_PARAMETERS should not throw', () => {
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      const callback = vi.fn()

      // SelectedVideoParametersTypes.CODEC_TYPE = 0x01 is given, and CODEC_PARAMETERS, ATTRIBUTES and RTP_PARAMETERS are left out, which means the
      // inner `tlv.decode(undefined)` would throw outside the parse's try.
      const videoParameters = tlv.encode(0x01, 0x00)

      expect(() => {
        (rtp as any)._handleStartStream(videoParameters, Buffer.alloc(0), callback)
      }).not.toThrow()

      expect(callback).toHaveBeenCalledTimes(1)
      expect(callback.mock.calls[0][0]).toMatchObject({ hapStatus: HAPStatus.INVALID_VALUE_IN_REQUEST, name: 'UnreadableWriteError' })
    })

    it('should answer a selected stream configuration write cut short, written as a hub does, as an invalid value with one warning of the library\'s', async () => {
      const accessory = new Accessory('Camera', uuid.generate('rtp stream management spec'))
      const camera = new CameraController(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions))
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      accessory.configureController(camera)

      const characteristic = camera.streamManagements[0].getService().getCharacteristic(Characteristic.SelectedRTPStreamConfiguration)

      try {
        expect(await hubWrite(accessory, characteristic, Buffer.from(startTlv(SESSION), 'base64').subarray(0, -1).toString('base64')))
          .toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
        expect(warn.mock.calls).toEqual([
          [
            unreadableWriteSentence('Camera', characteristic.displayName),
          ],
        ])
      } finally {
        warn.mockRestore()
        accessory.removeController(camera)
      }
    })

    it('should answer a reconfigure of the running session whose video parameters cannot be read, written as a hub does, as an invalid value with one '
      + 'warning of the library\'s', async () => {
      const accessory = new Accessory('Camera', uuid.generate('rtp stream management reconfigure'))
      const camera = new CameraController(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions))
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(prepareOk as () => void)
      recordStreamRequests()
      accessory.configureController(camera)

      const service = camera.streamManagements[0].getService()
      const characteristic = service.getCharacteristic(Characteristic.SelectedRTPStreamConfiguration)

      try {
        expect(await hubWrite(accessory, service.getCharacteristic(Characteristic.SetupEndpoints), buildSetupEndpointsTlv())).toBe(HAPStatus.SUCCESS)
        expect(await hubWrite(accessory, characteristic, selectedConfiguration(SESSION, START_SESSION, {
          0x02: START_VIDEO_PARAMETERS,
          0x03: START_AUDIO_PARAMETERS,
        }))).toBe(HAPStatus.SUCCESS)
        expect(await hubWrite(accessory, characteristic, selectedConfiguration(SESSION, RECONFIGURE_SESSION, { 0x02: CUT_SHORT })))
          .toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
        expect(warn.mock.calls).toEqual([
          [
            unreadableWriteSentence('Camera', characteristic.displayName),
          ],
        ])
      } finally {
        warn.mockRestore()
        vi.restoreAllMocks()
        accessory.removeController(camera)
      }
    })

    // Each one-octet entry a start's reads take is named here with the types that lead to it in the value. The delegate hears no request at a command the
    // write cannot read, and only the stop of the session at a start the library could not read, which ends the session as any refused start does.
    it.each(Object.entries({
      'Command': [0x01, 0x02],
      'Profile ID': [0x02, 0x02, 0x01],
      'Level': [0x02, 0x02, 0x02],
      'Packetization Mode': [0x02, 0x02, 0x03],
      'Codec Type': [0x03, 0x01],
      'Channel': [0x03, 0x02, 0x01],
      'Bit Rate': [0x03, 0x02, 0x02],
      'Sample Rate': [0x03, 0x02, 0x03],
    }))('should refuse a start whose %s entry is empty, written as a hub does on a session whose endpoints are set up, as an invalid value with one '
      + 'warning of the library\'s, no start reaching the delegate and a read answering as it did before', async (entry, path) => {
      const accessory = new Accessory('Camera', uuid.generate('rtp stream management empty entry'))
      const camera = new CameraController(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions))
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const start = Buffer.from(selectedConfiguration(SESSION, START_SESSION, {
        0x02: START_VIDEO_PARAMETERS,
        0x03: START_AUDIO_PARAMETERS,
      }), 'base64')

      vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(prepareOk as () => void)
      accessory.configureController(camera)

      const service = camera.streamManagements[0].getService()
      const characteristic = service.getCharacteristic(Characteristic.SelectedRTPStreamConfiguration)

      try {
        expect(await hubWrite(accessory, service.getCharacteristic(Characteristic.SetupEndpoints), buildSetupEndpointsTlv())).toBe(HAPStatus.SUCCESS)

        const requests = recordStreamRequests()
        const before = await characteristic.handleGetRequest()

        expect(await hubWrite(accessory, characteristic, withEmptyEntry(start, path).toString('base64'))).toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
        expect([
          requests,
          await characteristic.handleGetRequest(),
          warn.mock.calls,
        ]).toEqual([
          (entry === 'Command')
            ? []
            : [`stop:${SESSION}`],
          before,
          [
            [
              unreadableWriteSentence('Camera', characteristic.displayName),
            ],
          ],
        ])
      } finally {
        warn.mockRestore()
        vi.restoreAllMocks()
        accessory.removeController(camera)
      }
    })
  })

  describe('debug output', () => {
    it('should not contain the SRTP keys of a stream', () => {
      const controller = new CameraController(buildControllerOptions(mockStreamingOptions))
      controller.constructServices()
      controller.configureServices()
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(() => undefined)
      // Each stream's key and salt is a run of bytes no other field of the request holds, so finding one in the output can only mean it was printed.
      const request = encodeSetupEndpointsRequest({
        sessionIdentifier: '11111111-1111-1111-1111-111111111111',
        controllerAddress: {
          addressVersion: 'ipv4',
          address: '127.0.0.1',
          videoRTPPort: 5000,
          audioRTPPort: 5001,
        },
        videoSRTPParameters: {
          cryptoSuite: SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80,
          masterKey: HUB_REQUEST_KEYS.videoKey,
          masterSalt: HUB_REQUEST_KEYS.videoSalt,
        },
        audioSRTPParameters: {
          cryptoSuite: SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80,
          masterKey: HUB_REQUEST_KEYS.audioKey,
          masterSalt: HUB_REQUEST_KEYS.audioSalt,
        },
      })

      const namespaces = createDebug.disable()
      createDebug.enable('HAP-NodeJS:Camera:RTPStreamManagement')
      const lines: string[] = []
      const log = vi.spyOn(createDebug, 'log').mockImplementation((...args: unknown[]) => {
        lines.push(format(...args))
      })
      try {
        // @ts-expect-error: private method access
        rtp.handleSetupEndpoints(request, vi.fn(), buildMockConnection())

        const output = lines.join('\n')
        expect(output).toContain('11111111-1111-1111-1111-111111111111') // the line with the session was written
        // Every form a debug line could print a secret in: hex, the spaced hex of a buffer's inspection, base64, the raw bytes and the decimal bytes.
        for (const secret of Object.values(HUB_REQUEST_KEYS)) {
          for (const form of [
            secret.toString('hex'),
            [...secret].map(byte => byte.toString(16).padStart(2, '0')).join(' '),
            secret.toString('base64'),
            secret.toString('latin1'),
            [...secret].join(','),
          ]) {
            expect(output).not.toContain(form)
          }
        }
        expect(output).not.toContain('<Buffer')
      } finally {
        log.mockRestore()
        createDebug.enable(namespaces)
        vi.restoreAllMocks()
        controller.handleFactoryReset()
      }
    })
  })

  describe('debug output of the accessory', () => {
    it('should not contain the SetupEndpoints value of a write, which holds the SRTP keys', async () => {
      const accessory = new Accessory('Cam', uuid.generate('srtp keys in the accessory debug log'))
      const controller = new CameraController(buildControllerOptions(mockStreamingOptions))
      accessory.configureController(controller)
      accessory._identifierCache = new IdentifierCache('AA:BB:CC:DD:EE:FF')
      accessory._assignIDs(accessory._identifierCache)
      const setup = controller.streamManagements[0].getService().getCharacteristic(Characteristic.SetupEndpoints)
      vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(() => undefined)

      const value = buildSetupEndpointsTlv()
      const namespaces = createDebug.disable()
      createDebug.enable('HAP-NodeJS:*')
      const lines: string[] = []
      const log = vi.spyOn(createDebug, 'log').mockImplementation((...args: unknown[]) => {
        lines.push(format(...args))
      })
      try {
        // @ts-expect-error: private method access
        accessory.handleSetCharacteristics(buildMockConnection(), {
          characteristics: [
            { aid: 1, iid: setup.iid!, value },
          ],
        }, vi.fn())
        await new Promise(resolve => setTimeout(resolve, 10))

        const output = lines.join('\n')
        expect(output).toContain('Processing characteristic set') // the lines were written
        expect(output).not.toContain(value)
      } finally {
        log.mockRestore()
        createDebug.enable(namespaces)
        vi.restoreAllMocks()
        controller.handleFactoryReset()
      }
    })
  })

  describe('a failed reconfigure', () => {
    it('should tell the delegate to stop the stream of the session it gives up', () => {
      const controller = new CameraController(buildControllerOptions(mockStreamingOptions))
      controller.constructServices()
      controller.configureServices()
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      const sessionId = '11111111-1111-1111-1111-111111111111'
      rtp.sessionIdentifier = sessionId // a stream is running

      const requests: string[] = []
      const handleStreamRequest = (request: { type: string }, callback: (error?: Error) => void) => {
        requests.push(request.type)
        callback(request.type === 'reconfigure'
          ? new Error('could not change the resolution')
          : undefined)
      }
      vi.spyOn(MockDelegate.prototype, 'handleStreamRequest').mockImplementation(handleStreamRequest as () => void)

      const maxBitRate = Buffer.alloc(2)
      maxBitRate.writeUInt16LE(300)
      const reconfigure = tlv.encode(
        0x01, tlv.encode(0x01, uuid.write(sessionId), 0x02, 0x04), // session control: RECONFIGURE_SESSION
        0x02, tlv.encode(
          0x03, tlv.encode(0x01, tlv.writeUInt16(1280), 0x02, tlv.writeUInt16(720), 0x03, 30), // attributes
          0x04, tlv.encode(0x03, maxBitRate, 0x04, tlv.writeFloat32LE(0.5)), // rtp parameters
        ),
      ).toString('base64')
      const callback = vi.fn()

      try {
        // @ts-expect-error: private method access
        rtp._handleSelectedStreamConfigurationWrite(reconfigure, callback)

        expect(callback).toHaveBeenCalledTimes(1)
        expect(callback.mock.calls[0][0]).toBeInstanceOf(Error)
        expect(requests).toEqual(['reconfigure', 'stop'])
        expect(rtp.sessionIdentifier).toBeUndefined()
      } finally {
        vi.restoreAllMocks()
        controller.handleFactoryReset()
      }
    })
  })

  describe('handleSetupEndpoints proxy rejection', () => {
    let controller: CameraController
    let setupSpy: MockInstance

    beforeEach(() => {
      const proxyOptions: CameraStreamingOptions = {
        ...mockStreamingOptions,
        proxy: true,
      }
      controller = new CameraController(createCameraControllerOptions(mockRecordingOptions, proxyOptions))
      controller.constructServices()
      controller.configureServices()
    })

    afterEach(() => {
      setupSpy?.mockRestore()
      controller.handleFactoryReset()
    })

    it('should free the stream and answer when the local address can not be found', () => {
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      const connection = buildMockConnection()
      vi.mocked(connection.getLocalAddress).mockImplementation(() => {
        throw new Error('Could not find ipv4 address for interface en0')
      })
      const callback = vi.fn()

      expect(() => {
        // @ts-expect-error: private method access
        rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), callback, connection)
      }).not.toThrow()

      expect(callback).toHaveBeenCalledTimes(1)
      expect(callback.mock.calls[0][0]).toBeInstanceOf(Error)
      expect(rtp.streamStatus).toBe(0) // StreamingStatus.AVAILABLE
      expect(rtp.sessionIdentifier).toBeUndefined()
    })

    it('should fail gracefully when RTPProxy.setup rejects', async () => {
      setupSpy = vi.spyOn(RTPProxy.prototype, 'setup')
        .mockImplementation(() => Promise.reject(new Error('socket creation failed')))

      const rtp = controller.streamManagements[0] as RTPStreamManagement
      const error = await new Promise<Error | undefined>((resolve) => {
        // @ts-expect-error: private method access
        rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), (err) => {
          resolve(err as Error | undefined)
        }, buildMockConnection())
      })

      expect(error).toBeInstanceOf(Error)
      expect(error!.message).toBe('socket creation failed')
    })

    it('answers a read with an ERROR status when proxy setup rejects', async () => {
      setupSpy = vi.spyOn(RTPProxy.prototype, 'setup')
        .mockImplementation(() => Promise.reject(new Error('bind failed')))

      const rtp = controller.streamManagements[0] as RTPStreamManagement
      const setupEndpoints = rtp.service.getCharacteristic(Characteristic.SetupEndpoints)
      const connection = buildMockConnection()

      await expect(setupEndpoints.handleSetRequest(buildSetupEndpointsTlv(), connection)).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)

      const response = await setupEndpoints.handleGetRequest(connection) as string
      const decoded = tlv.decode(Buffer.from(response, 'base64'))
      // SetupEndpointsResponseTypes.STATUS = 0x02; SetupEndpointsStatus.ERROR = 0x02
      expect(decoded[0x02].readUInt8(0)).toBe(0x02)
    })
  })

  describe('handleSetupEndpoints with a session which ends while the proxy sockets are bound', () => {
    let controller: CameraController

    beforeEach(() => {
      controller = new CameraController(buildControllerOptions({
        ...mockStreamingOptions,
        proxy: true,
      }))
      controller.constructServices()
      controller.configureServices()
    })

    afterEach(() => {
      vi.restoreAllMocks()
      controller.handleFactoryReset()
    })

    it('should not ask the delegate to prepare the ended session, also when the next session started', async () => {
      const bound: (() => void)[] = []
      vi.spyOn(RTPProxy.prototype, 'setup').mockImplementation(() => new Promise<void>(resolve => bound.push(resolve)))
      vi.spyOn(RTPProxy.prototype, 'incomingRTPPort').mockReturnValue(10000)
      vi.spyOn(RTPProxy.prototype, 'incomingRTCPPort').mockReturnValue(10001)
      const prepareStream = vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(() => undefined)
      const handleStreamRequest = vi.spyOn(MockDelegate.prototype, 'handleStreamRequest').mockImplementation(() => undefined)

      const rtp = controller.streamManagements[0] as RTPStreamManagement
      const first = vi.fn()
      const second = vi.fn()
      const firstConnection = buildClosableConnection()

      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), first, firstConnection)
      firstConnection.close() // the HAP connection closes while the sockets are bound, and the delegate hears STOP
      expect(handleStreamRequest).toHaveBeenCalledExactlyOnceWith({
        sessionID: '11111111-1111-1111-1111-111111111111',
        type: StreamRequestTypes.STOP,
      }, expect.any(Function))
      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(true, '22222222-2222-2222-2222-222222222222'), second, buildMockConnection())

      expect(bound).toHaveLength(4) // video and audio of both sessions
      // the sockets of the ended session are ready last
      for (const resolve of bound.reverse()) {
        resolve()
      }
      await new Promise(resolve => setImmediate(resolve))

      expect(first).toHaveBeenCalledExactlyOnceWith(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(prepareStream).toHaveBeenCalledTimes(1)
      expect((prepareStream.mock.calls[0] as unknown[])[0]).toMatchObject({
        sessionID: '22222222-2222-2222-2222-222222222222',
        video: { proxy_rtp: 10000, proxy_rtcp: 10001 },
        audio: { proxy_rtp: 10000, proxy_rtcp: 10001 },
      })
      expect(second).not.toHaveBeenCalled() // still waits for the delegate
      expect(handleStreamRequest).toHaveBeenCalledTimes(1)
    })
  })

  describe('handleSetupEndpoints malformed TLV', () => {
    let controller: CameraController

    beforeEach(() => {
      controller = new CameraController(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions))
      controller.constructServices()
      controller.configureServices()
    })

    afterEach(() => {
      controller.handleFactoryReset()
    })

    it('should reject a request without ports and not keep the stream busy', async () => {
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      const callback = vi.fn()

      expect(() => {
        // @ts-expect-error: private method access
        rtp.handleSetupEndpoints(buildSetupEndpointsTlv(false), callback, buildMockConnection())
      }).not.toThrow()

      expect(callback).toHaveBeenCalledTimes(1)
      expect(callback.mock.calls[0][0]).toMatchObject({ hapStatus: HAPStatus.INVALID_VALUE_IN_REQUEST, name: 'UnreadableWriteError' })
      expect(rtp.streamStatus).toBe(0) // StreamingStatus.AVAILABLE
      expect(rtp.sessionIdentifier).toBeUndefined()

      // the next valid request must not be answered with BUSY
      const setupEndpoints = rtp.service.getCharacteristic(Characteristic.SetupEndpoints)
      const connection = buildMockConnection()
      await expect(setupEndpoints.handleSetRequest(buildSetupEndpointsTlv(), connection)).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      const decoded = tlv.decode(Buffer.from(await setupEndpoints.handleGetRequest(connection) as string, 'base64'))
      // SetupEndpointsResponseTypes.STATUS = 0x02; SetupEndpointsStatus.BUSY = 0x01
      expect(decoded[0x02].readUInt8(0)).not.toBe(0x01)
    })
  })

  describe('handleSetupEndpoints while another session holds the stream', () => {
    let controller: CameraController

    beforeEach(() => {
      controller = new CameraController(buildControllerOptions(mockStreamingOptions))
      controller.constructServices()
      controller.configureServices()
    })

    afterEach(() => {
      vi.restoreAllMocks()
      controller.handleFactoryReset()
    })

    it('should answer busy to the connection which asked and keep the response of the active session', async () => {
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(((_request: unknown, callback: PrepareStreamCallback) => callback(undefined, {
        video: {
          port: 5000,
          ssrc: 1,
          srtp_key: Buffer.alloc(16),
          srtp_salt: Buffer.alloc(14),
        },
        audio: {
          port: 5001,
          ssrc: 2,
          srtp_key: Buffer.alloc(16),
          srtp_salt: Buffer.alloc(14),
        },
      })) as () => void)
      const characteristic = rtp.getService().getCharacteristic(Characteristic.SetupEndpoints)
      const read = async (connection: HAPConnection) => tlv.decode(Buffer.from(await characteristic.handleGetRequest(connection) as string, 'base64'))
      const sessionA = '11111111-1111-1111-1111-111111111111'
      const sessionB = '22222222-2222-2222-2222-222222222222'
      const connectionA = buildMockConnection()
      const connectionB = buildMockConnection()

      await characteristic.handleSetRequest(buildSetupEndpointsTlv(true, sessionA), connectionA)
      const responseA = await read(connectionA)
      // SetupEndpointsResponseTypes: SESSION_ID = 0x01, STATUS = 0x02; SetupEndpointsStatus: SUCCESS = 0x00, BUSY = 0x01
      expect(uuid.unparse(responseA[0x01])).toBe(sessionA)
      expect(responseA[0x02].readUInt8(0)).toBe(0x00)

      await expect(characteristic.handleSetRequest(buildSetupEndpointsTlv(true, sessionB), connectionB)).resolves.toBeUndefined()

      // the controller which asked reads the answer for its own request, like before
      const responseB = await read(connectionB)
      expect(uuid.unparse(responseB[0x01])).toBe(sessionB)
      expect(responseB[0x02].readUInt8(0)).toBe(0x01)
      expect(Object.keys(responseB)).toEqual(['1', '2'])

      // the session which holds the stream still has its response
      expect(await read(connectionA)).toEqual(responseA)
      expect(await read(connectionB)).toEqual(responseB)

      // once the stream is free again, everybody reads the default response, like before
      // @ts-expect-error: private method access
      rtp.handleSessionClosed()
      const idle = await read(buildMockConnection())
      expect(await read(connectionB)).toEqual(idle)
      expect(await read(connectionA)).toEqual(idle)
    })
  })

  describe('handleSetupEndpoints invalid PrepareStreamResponse', () => {
    let controller: CameraController

    beforeEach(() => {
      controller = new CameraController(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions))
      controller.constructServices()
      controller.configureServices()
    })

    afterEach(() => {
      vi.restoreAllMocks()
      controller.handleFactoryReset()
    })

    it('should answer a setup with an error when the delegate gives neither an error nor a response', async () => {
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(((_request: unknown, callback: PrepareStreamCallback) => {
        callback()
      }) as () => void)

      const result = await new Promise(resolve => (rtp as any).handleSetupEndpoints(buildSetupEndpointsTlv(), (error: unknown) => resolve(error), buildMockConnection()))
      expect(result).toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(rtp.sessionIdentifier).toBeUndefined()
    })

    it.each([
      [
        'an error',
        (callback: PrepareStreamCallback) => callback(new Error('camera offline')),
        1,
      ],
      [
        'a response',
        (callback: PrepareStreamCallback) => callback(undefined, {
          video: {
            port: 5000,
            ssrc: 1,
            srtp_key: Buffer.alloc(16),
            srtp_salt: Buffer.alloc(14),
          },
          audio: {
            port: 5001,
            ssrc: 2,
            srtp_key: Buffer.alloc(16),
            srtp_salt: Buffer.alloc(14),
          },
        }),
        2,
      ],
    ])('should ignore %s for a session which ended while it was prepared', async (_name, answer, stops) => {
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      const prepareCallbacks: PrepareStreamCallback[] = []
      const prepareStream = (_request: unknown, callback: PrepareStreamCallback) => {
        prepareCallbacks.push(callback)
      }
      vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(prepareStream as () => void)
      const handleStreamRequest = vi.spyOn(MockDelegate.prototype, 'handleStreamRequest').mockImplementation(() => undefined)
      const characteristic = rtp.getService().getCharacteristic(Characteristic.SetupEndpoints)
      const answers = async (connections: HAPConnection[]) => Promise.all(connections.map(async connection => characteristic.handleGetRequest(connection)))
      const sessionA = '11111111-1111-1111-1111-111111111111'
      const sessionB = '22222222-2222-2222-2222-222222222222'
      const connectionA = buildClosableConnection()
      const connectionB = buildMockConnection()
      const callbackA = vi.fn()
      const callbackB = vi.fn()

      // each write goes through the characteristic, which holds the answer its connection reads
      characteristic.handleSetRequest(buildSetupEndpointsTlv(true, sessionA), connectionA).then(() => callbackA(), callbackA)
      await vi.waitFor(() => expect(prepareCallbacks).toHaveLength(1))
      connectionA.close() // the HAP connection closes while the delegate is still preparing, and the delegate hears STOP
      expect(handleStreamRequest).toHaveBeenCalledExactlyOnceWith({ sessionID: sessionA, type: StreamRequestTypes.STOP }, expect.any(Function))
      characteristic.handleSetRequest(buildSetupEndpointsTlv(true, sessionB), connectionB).then(() => callbackB(), callbackB)
      await vi.waitFor(() => expect(prepareCallbacks).toHaveLength(2))
      const answersBefore = await answers([connectionA, connectionB])

      answer(prepareCallbacks[0]) // the late answer for the first session

      await vi.waitFor(() => expect(callbackA).toHaveBeenCalledExactlyOnceWith(HAPStatus.SERVICE_COMMUNICATION_FAILURE))
      await settle()
      // A late success leaves the delegate streaming for the ended session, which it is told to stop once more. A late error hears nothing more.
      expect(handleStreamRequest.mock.calls.map(call => (call as unknown[])[0]))
        .toEqual(Array.from({ length: stops }, () => ({ sessionID: sessionA, type: StreamRequestTypes.STOP })))
      expect(callbackB).not.toHaveBeenCalled()
      expect(rtp.sessionIdentifier).toEqual(sessionB)
      expect(rtp.streamStatus).toBe(1) // StreamingStatus.IN_USE
      expect(await answers([connectionA, connectionB])).toEqual(answersBefore)
    })

    it('should answer with an error when a delayed response is missing the audio info', async () => {
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      const prepareStream = (_request: unknown, callback: PrepareStreamCallback) => {
        // like most plugins, call back after some asynchronous work
        setTimeout(() => callback(undefined, {
          video: {
            port: 5000,
            ssrc: 1,
            srtp_key: Buffer.alloc(16),
            srtp_salt: Buffer.alloc(14),
          },
        }), 1)
      }
      vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(prepareStream as () => void)

      const setupEndpoints = rtp.service.getCharacteristic(Characteristic.SetupEndpoints)
      const connection = buildMockConnection()
      const errors: Error[] = []
      const onUncaught = (error: Error) => errors.push(error)
      process.on('uncaughtException', onUncaught)

      // The write must settle: a callback the management never calls fails the row rather than its timeout.
      let timer: ReturnType<typeof setTimeout> | undefined
      const neverAnswered = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('SetupEndpoints callback was never called')), 500)
      })

      try {
        await expect(Promise.race([
          setupEndpoints.handleSetRequest(buildSetupEndpointsTlv(), connection),
          neverAnswered,
        ]))
          .rejects
          .toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      } finally {
        clearTimeout(timer)
        process.off('uncaughtException', onUncaught)
      }

      expect(errors).toEqual([])
      expect(rtp.streamStatus).toBe(0) // StreamingStatus.AVAILABLE
      const decoded = tlv.decode(Buffer.from(await setupEndpoints.handleGetRequest(connection) as string, 'base64'))
      // SetupEndpointsResponseTypes.STATUS = 0x02; SetupEndpointsStatus.ERROR = 0x02
      expect(decoded[0x02].readUInt8(0)).toBe(0x02)
    })
  })

  describe('handleSetupEndpoints over the setup endpoints codec', () => {
    const ACCESSORY_ADDRESS = '192.0.2.130'

    let controller: CameraController
    let rtp: RTPStreamManagement
    let prepareStream: MockInstance

    beforeEach(() => {
      controller = new CameraController(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions))
      controller.constructServices()
      controller.configureServices()
      rtp = controller.streamManagements[0]
      prepareStream = answerWithHubAnswer()
    })

    afterEach(() => {
      vi.restoreAllMocks()
      controller.handleFactoryReset()
    })

    // A connection whose local address is the accessory address the answer names.
    function hubConnection(): HAPConnection {
      return {
        ...buildMockConnection(),
        localAddress: ACCESSORY_ADDRESS,
        getLocalAddress: vi.fn().mockReturnValue(ACCESSORY_ADDRESS),
      } as unknown as HAPConnection
    }

    async function writeSetupEndpoints(value: string, connection: HAPConnection = hubConnection()): Promise<void> {
      await rtp.service.getCharacteristic(Characteristic.SetupEndpoints).handleSetRequest(value, connection)
    }

    async function readSetupEndpoints(connection: HAPConnection): Promise<unknown> {
      return rtp.service.getCharacteristic(Characteristic.SetupEndpoints).handleGetRequest(connection)
    }

    it('answers a hub request with the hub answer and prepares its stream', async () => {
      const connection = hubConnection()
      await writeSetupEndpoints(SETUP_ENDPOINTS_HUB_REQUEST, connection)

      await expect(readSetupEndpoints(connection)).resolves.toBe(SETUP_ENDPOINTS_HUB_ANSWER)
      expect(prepareStream).toHaveBeenCalledTimes(1)
      expect(prepareStream.mock.calls[0][0]).toEqual({
        sessionID: HUB_SESSION,
        sourceAddress: ACCESSORY_ADDRESS,
        targetAddress: '192.0.2.19',
        addressVersion: 'ipv4',
        video: {
          port: 50010,
          srtpCryptoSuite: SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80,
          srtp_key: HUB_REQUEST_KEYS.videoKey,
          srtp_salt: HUB_REQUEST_KEYS.videoSalt,
        },
        audio: {
          port: 50012,
          srtpCryptoSuite: SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80,
          srtp_key: HUB_REQUEST_KEYS.audioKey,
          srtp_salt: HUB_REQUEST_KEYS.audioSalt,
        },
      } satisfies PrepareStreamRequest)
    })

    it('answers a second request while busy and an error once the session ends', async () => {
      const first = hubConnection()
      const second = hubConnection()
      const neverWrote = hubConnection()
      await writeSetupEndpoints(buildSetupEndpointsTlv(), first)
      await writeSetupEndpoints(buildSetupEndpointsTlv(), second)

      expect(decodeSetupEndpointsResponse(await readSetupEndpoints(first) as string)).toMatchObject({
        status: SetupEndpointsStatus.SUCCESS,
        sessionIdentifier: '11111111-1111-1111-1111-111111111111',
      })
      await expect(readSetupEndpoints(second)).resolves.toBe('ARARERERERERERERERERERERAgEB')

      rtp.forceStop()

      await expect(readSetupEndpoints(first)).resolves.toBe('AgEC')
      await expect(readSetupEndpoints(second)).resolves.toBe('AgEC')
      await expect(readSetupEndpoints(neverWrote)).resolves.toBe('AgEC')
    })

    it('releases a held answer at a factory reset, its writer then reading an error, and another at destroy, which leaves no listener of its own', async () => {
      vi.spyOn(MockDelegate.prototype, 'handleStreamRequest').mockImplementation(() => undefined)
      const reset = hubConnection()
      const destroyed = hubConnection()

      await writeSetupEndpoints(SETUP_ENDPOINTS_HUB_REQUEST, reset)
      await expect(readSetupEndpoints(reset)).resolves.toBe(SETUP_ENDPOINTS_HUB_ANSWER)

      rtp.handleFactoryReset()

      await expect(readSetupEndpoints(reset)).resolves.toBe('AgEC')

      // The reset ended the session with one STOP. The next writer prepares anew and holds a success answer.
      await writeSetupEndpoints(buildSetupEndpointsTlv(), destroyed)
      expect(decodeSetupEndpointsResponse(await readSetupEndpoints(destroyed) as string)).toMatchObject({
        status: SetupEndpointsStatus.SUCCESS,
        sessionIdentifier: '11111111-1111-1111-1111-111111111111',
      })

      rtp.destroy()

      // The destroy released the held answer and then every listener the management added, which means a read reaches the characteristic's own value, and
      // each characteristic keeps only its service's own change listener.
      await expect(readSetupEndpoints(destroyed)).resolves.toBe('')
      for (const characteristic of rtp.service.characteristics) {
        expect([CharacteristicEventTypes.GET, CharacteristicEventTypes.SET, CharacteristicEventTypes.CHANGE].map(event => characteristic.listenerCount(event)))
          .toEqual([0, 0, 1])
      }
    })

    it('holds no answer from a prepare that settles after the stream turns off: its writer is refused then and reads an error once it is back on', async () => {
      const handleStreamRequest = vi.spyOn(MockDelegate.prototype, 'handleStreamRequest').mockImplementation(() => undefined)
      const connection = hubConnection()
      const prepared = new Promise<PrepareStreamCallback>((resolve) => {
        prepareStream.mockImplementationOnce((_request: unknown, callback: PrepareStreamCallback) => resolve(callback))
      })
      const written = rtp.service.getCharacteristic(Characteristic.SetupEndpoints).handleSetRequest(SETUP_ENDPOINTS_HUB_REQUEST, connection)
      const answer = await prepared

      rtp.service.updateCharacteristic(Characteristic.Active, false)
      answer(undefined, HUB_PREPARE_RESPONSE)

      expect(handleStreamRequest).not.toHaveBeenCalled()
      await expect(written).resolves.toBeUndefined()
      await expect(readSetupEndpoints(connection)).rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
      // The session ends with one STOP, sent once the prepare callback has returned, and its close listener stays the connection's only one, because the
      // late answer holds nothing.
      expect(rtp.streamStatus).toBe(0)
      expect(handleStreamRequest).toHaveBeenCalledTimes(1)
      expect(handleStreamRequest).toHaveBeenCalledWith({ sessionID: HUB_SESSION, type: StreamRequestTypes.STOP }, expect.any(Function))
      expect(connection.on).toHaveBeenCalledTimes(1)

      rtp.service.updateCharacteristic(Characteristic.Active, true)

      await expect(readSetupEndpoints(connection)).resolves.toBe('AgEC')

      const second = hubConnection()
      await writeSetupEndpoints(SETUP_ENDPOINTS_HUB_REQUEST, second)

      await expect(readSetupEndpoints(second)).resolves.toBe(SETUP_ENDPOINTS_HUB_ANSWER)
    })

    it('tells the delegate stop once for a live session at a force-stop and never for a stream without one', async () => {
      const handleStreamRequest = vi.spyOn(MockDelegate.prototype, 'handleStreamRequest').mockImplementation(() => undefined)

      rtp.forceStop()

      expect(handleStreamRequest).not.toHaveBeenCalled()

      await writeSetupEndpoints(SETUP_ENDPOINTS_HUB_REQUEST)
      rtp.forceStop()
      rtp.forceStop()

      expect(handleStreamRequest).toHaveBeenCalledTimes(1)
      expect(handleStreamRequest).toHaveBeenCalledWith({ sessionID: HUB_SESSION, type: StreamRequestTypes.STOP }, expect.any(Function))
      expect(rtp.streamStatus).toBe(0)
    })

    it('tells the delegate stop once for a live session at a factory reset', async () => {
      const handleStreamRequest = vi.spyOn(MockDelegate.prototype, 'handleStreamRequest').mockImplementation(() => undefined)
      await writeSetupEndpoints(SETUP_ENDPOINTS_HUB_REQUEST)

      rtp.handleFactoryReset()
      rtp.handleFactoryReset()

      expect(handleStreamRequest).toHaveBeenCalledTimes(1)
      expect(handleStreamRequest).toHaveBeenCalledWith({ sessionID: HUB_SESSION, type: StreamRequestTypes.STOP }, expect.any(Function))
      expect(rtp.streamStatus).toBe(0)
    })

    it('prepares a stream from one-byte ports and an ipv6 address', async () => {
      await writeSetupEndpoints(SETUP_ENDPOINTS_NARROW_PORTS)

      expect(prepareStream).toHaveBeenCalledTimes(1)
      expect(prepareStream.mock.calls[0][0]).toMatchObject({
        targetAddress: 'fe80::1',
        addressVersion: 'ipv6',
        video: { port: 80 },
        audio: { port: 81 },
      })
    })

    it('prepares a stream under the disabled suite with zero-length keys and salts', async () => {
      await writeSetupEndpoints(SETUP_ENDPOINTS_DISABLED_SUITE)

      const { audio, video } = prepareStream.mock.calls[0][0] as PrepareStreamRequest
      for (const source of [video, audio]) {
        expect(source.srtp_key).toEqual(Buffer.alloc(0))
        expect(source.srtp_salt).toEqual(Buffer.alloc(0))
      }
    })

    it('logs the length of each key and salt and never their bytes', async () => {
      const previousNamespaces = createDebug.disable()
      const originalLog = createDebug.log
      const messages: string[] = []

      createDebug.enable('HAP-NodeJS:Camera:RTPStreamManagement')
      createDebug.log = (...args: unknown[]) => {
        messages.push(format(...args))
      }

      try {
        await writeSetupEndpoints(SETUP_ENDPOINTS_HUB_REQUEST)
      } finally {
        createDebug.log = originalLog
        createDebug.enable(previousNamespaces)
      }

      const output = messages.join('\n')
      expect(output).not.toContain('<Buffer')
      for (const secret of Object.values(HUB_REQUEST_KEYS)) {
        expect(output).not.toContain(secret.toString('hex'))
        expect(output).not.toContain(secret.toString('base64'))
      }
      expect(output).toMatch(/Video Master Key Length: +16\b/)
      expect(output).toMatch(/Video Master Salt Length: +14\b/)
      expect(output).toMatch(/Audio Master Key Length: +16\b/)
      expect(output).toMatch(/Audio Master Salt Length: +14\b/)
    })
  })

  describe('supported RTP configuration', () => {
    // The value a management advertises for a streaming configuration's suites, the video options shared and the suites the row's own.
    function advertised(srtp: { srtp: boolean } | { supportedCryptoSuites: SRTPCryptoSuites[] }): string {
      return new RTPStreamManagement(0, { video: mockStreamingOptions.video, ...srtp } as CameraStreamingOptions, new MockDelegate()).supportedRTPConfiguration
    }

    it('advertises AgEA for srtp, AgEC without it and for an empty suite list, and both suites delimited', () => {
      expect(advertised({ srtp: true })).toBe('AgEA')
      expect(advertised({ srtp: false })).toBe('AgEC')
      expect(advertised({ supportedCryptoSuites: [] })).toBe('AgEC')
      expect(advertised({
        supportedCryptoSuites: [SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80, SRTPCryptoSuites.NONE],
      })).toBe('AgEAAAACAQI=')
    })
  })

  describe('setup endpoints over paired connections', () => {
    const serverUsername = 'CA:FE:00:00:00:01'
    const clientUsername = 'CA:FE:00:00:00:02'

    let accessory: Accessory
    let accessoryInfo: AccessoryInfo
    let camera: CameraController
    let clients: HAPHTTPClient[]
    let clientInfo: { username: string, privateKey: Buffer, publicKey: Buffer }

    beforeEach(async () => {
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

      // The published accessory loads the paired record above in place of a stored one, as the published switch service of the Accessory spec does.
      vi.spyOn(AccessoryInfo, 'load').mockReturnValue(accessoryInfo)
      answerWithHubAnswer()

      accessory = new Accessory('Camera', uuid.generate('setup endpoints over paired connections'))
      camera = new CameraController(createCameraControllerOptions(mockRecordingOptions, mockStreamingOptions))
      accessory.configureController(camera)
      clients = []
    })

    afterEach(async () => {
      for (const client of clients) {
        client.destroy()
      }
      await accessory.destroy()
      vi.restoreAllMocks()
    })

    // Publishes the camera and answers the port its server listens on.
    async function publishCamera(): Promise<number> {
      const listening: Promise<[port: number, hostname: string]> = awaitEventOnce(accessory, AccessoryEventTypes.LISTENING)
      await accessory.publish({
        username: serverUsername,
        pincode: accessoryInfo.pincode,
        category: Categories.IP_CAMERA,
        advertiser: MDNSAdvertiser.BONJOUR,
        port: 0,
      })

      return (await listening)[0]
    }

    // A connection that pair-verifies with the published accessory, as a hub's does, and keeps its encrypted session.
    async function pairedClient(port: number): Promise<HAPHTTPClient> {
      const client = new HAPHTTPClient('127.0.0.1', port)
      await client.connect()
      clients.push(client)
      client.enableEncryption(await new PairVerifyClient(client).sendPairVerify({
        username: serverUsername,
        publicKey: Buffer.from(accessoryInfo.signPk),
      }, clientInfo))

      return client
    }

    it('answers the writer\'s read with its own answer and another paired connection\'s read with an error', async () => {
      const port = await publishCamera()
      const writer = await pairedClient(port)
      const other = await pairedClient(port)
      const id = {
        aid: accessory.aid!,
        iid: camera.streamManagements[0].service.getCharacteristic(Characteristic.SetupEndpoints).iid!,
      }

      await writer.sendCharacteristicWrite({
        characteristics: [
          { ...id, value: SETUP_ENDPOINTS_HUB_REQUEST },
        ],
      })

      // A read's value, or the empty string for a read the accessory refused, which no row expects.
      const read = async (client: HAPHTTPClient): Promise<string> => {
        const [data] = (await client.sendCharacteristicRead([id])).body.characteristics

        return 'value' in data
          ? data.value as string
          : ''
      }

      expect(decodeSetupEndpointsResponse(await read(writer))).toMatchObject({
        status: SetupEndpointsStatus.SUCCESS,
        sessionIdentifier: HUB_SESSION,
      })
      expect(await read(other)).toBe('AgEC')
    })

    it('answers a read of Setup Endpoints and Selected RTP Stream Configuration with 207 and -70412 while the camera is off', async () => {
      const client = await pairedClient(await publishCamera())
      const { service } = camera.streamManagements[0]
      const ids = [Characteristic.SetupEndpoints, Characteristic.SelectedRTPStreamConfiguration].map(type => ({
        aid: accessory.aid!,
        iid: service.getCharacteristic(type).iid!,
      }))

      camera.recordingManagement!.operatingModeService.updateCharacteristic(Characteristic.HomeKitCameraActive, false)

      const { statusCode, body } = await client.sendCharacteristicRead(ids)

      expect(statusCode).toBe(HAPHTTPCode.MULTI_STATUS)
      expect(body.characteristics).toHaveLength(ids.length)
      expect(body.characteristics).toEqual(expect.arrayContaining(ids.map(id => ({ ...id, status: HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE }))))
    })
  })

  describe('a late error answer of a session which already ended', () => {
    it('should leave the next session alone when the stop of an ended session fails late', async () => {
      const controller = new CameraController(buildControllerOptions(mockStreamingOptions))
      controller.constructServices()
      controller.configureServices()
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(prepareOk as () => void)
      const pending: ((e?: Error) => void)[] = []
      const requests: string[] = []
      vi.spyOn(MockDelegate.prototype, 'handleStreamRequest').mockImplementation(((req: { type: string, sessionID: string }, cb: (e?: Error) => void) => {
        requests.push(`${req.type}:${req.sessionID.slice(0, 4)}`)
        pending.push(cb)
      }) as () => void)
      const A = '11111111-1111-1111-1111-111111111111'
      const B = '22222222-2222-2222-2222-222222222222'
      const connA = buildClosableConnection()
      const connB = buildClosableConnection()
      try {
        await new Promise<void>(r => (rtp as any).handleSetupEndpoints(buildSetupEndpointsTlv(true, A), () => r(), connA))
        const endCb = vi.fn();
        (rtp as any)._handleSelectedStreamConfigurationWrite(startTlv(A, 0x00), endCb) // END_SESSION
        expect(rtp.sessionIdentifier).toBeUndefined()
        await new Promise<void>(r => (rtp as any).handleSetupEndpoints(buildSetupEndpointsTlv(true, B), () => r(), connB))
        expect(rtp.sessionIdentifier, 'after B setup').toBe(B)
        pending[0](new Error('ffmpeg kill failed')) // the delegate answers A's stop late, with an error
        expect(endCb).toHaveBeenCalledTimes(1)
        expect(requests).toEqual(['stop:1111'])
        expect(rtp.sessionIdentifier, 'final').toBe(B)
      } finally {
        vi.restoreAllMocks()
        controller.handleFactoryReset()
      }
    })

    it('should leave the next session alone when the start of an ended session fails late', async () => {
      const controller = new CameraController(buildControllerOptions(mockStreamingOptions))
      controller.constructServices()
      controller.configureServices()
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(prepareOk as () => void)
      const pending: ((e?: Error) => void)[] = []
      const requests: string[] = []
      vi.spyOn(MockDelegate.prototype, 'handleStreamRequest').mockImplementation(((req: { type: string, sessionID: string }, cb: (e?: Error) => void) => {
        requests.push(`${req.type}:${req.sessionID.slice(0, 4)}`)
        pending.push(cb)
      }) as () => void)
      const A = '11111111-1111-1111-1111-111111111111'
      const B = '22222222-2222-2222-2222-222222222222'
      const connA = buildClosableConnection()
      const connB = buildClosableConnection()
      try {
        await new Promise<void>(r => (rtp as any).handleSetupEndpoints(buildSetupEndpointsTlv(true, A), () => r(), connA))
        // START reaches the delegate: call the private start with a stub to bypass the parameter parsing
        const startCb = vi.fn()
        const streamCallbackHolder: { cb?: (e?: Error) => void } = {}
        vi.spyOn(rtp as any, '_handleStartStream').mockImplementation(((_v: unknown, _a: unknown, cb: (e?: Error) => void) => {
          (MockDelegate.prototype.handleStreamRequest as any)({ type: 'start', sessionID: A }, cb)
          streamCallbackHolder.cb = cb
        }) as () => void)
        const startValue = tlv.encode(0x01, tlv.encode(0x01, uuid.write(A), 0x02, 0x01), 0x02, Buffer.alloc(0), 0x03, Buffer.alloc(0)).toString('base64');
        (rtp as any)._handleSelectedStreamConfigurationWrite(startValue, startCb)
        connA.close() // controller goes away: stop:1111
        await new Promise<void>(r => (rtp as any).handleSetupEndpoints(buildSetupEndpointsTlv(true, B), () => r(), connB))
        expect(rtp.sessionIdentifier, 'after B setup').toBe(B)
        pending[0](new Error('ffmpeg failed to start')) // late start error for A
        expect(requests).toEqual(['start:1111', 'stop:1111'])
        expect(rtp.sessionIdentifier, 'final').toBe(B)
      } finally {
        vi.restoreAllMocks()
        controller.handleFactoryReset()
      }
    })
  })

  describe('a change listener that throws under the stream\'s own update', () => {
    it('reports a Selected RTP Stream Configuration listener\'s throw at a connection\'s close as its warning, and ends the session', async () => {
      const controller = new CameraController(buildControllerOptions(mockStreamingOptions))

      controller.constructServices()
      controller.configureServices()

      const rtp = controller.streamManagements[0] as RTPStreamManagement
      const selected = rtp.service.getCharacteristic(Characteristic.SelectedRTPStreamConfiguration)
      const connection = buildClosableConnection()
      const requests = recordStreamRequests()
      const warnings: string[] = []

      vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(prepareOk as () => void)

      try {
        // @ts-expect-error: private method access
        await new Promise<void>(resolve => rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), () => resolve(), connection))
        selected.once(CharacteristicEventTypes.CHANGE, () => {
          throw new Error('The listener failed.')
        })
        selected.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, (_type, message) => warnings.push(message))

        expect(() => connection.close()).not.toThrow()
        expect(warnings).toEqual(['Unhandled error thrown inside change listener for characteristic: The listener failed.'])
        // A Streaming Status of AVAILABLE, its one entry's status 0.
        expect(rtp.service.getCharacteristic(Characteristic.StreamingStatus).value).toBe(tlv.encode(0x01, 0x00).toString('base64'))
        expect(requests).toEqual([`stop:${SESSION}`])
      } finally {
        vi.restoreAllMocks()
        controller.handleFactoryReset()
      }
    })
  })

  describe('handleSetupEndpoints in proxy mode for a camera without audio', () => {
    it('should answer the setup instead of failing on the missing audio response', async () => {
      const options: CameraStreamingOptions = {
        ...mockStreamingOptions,
        proxy: true,
        audio: { codecs: [] },
      }
      const controller = new CameraController(buildControllerOptions(options))
      controller.constructServices()
      controller.configureServices()
      const rtp = controller.streamManagements[0] as RTPStreamManagement
      expect(rtp.videoOnly).toBe(true)
      vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(((_request: unknown, callback: PrepareStreamCallback) => callback(undefined, {
        video: {
          proxy_pt: 99,
          proxy_server_address: '127.0.0.1',
          proxy_server_rtp: 6000,
          proxy_server_rtcp: 6001,
        },
      })) as () => void)
      try {
        const result = await new Promise(resolve => (rtp as any).handleSetupEndpoints(buildSetupEndpointsTlv(), (error: unknown) => resolve(error), buildMockConnection()))
        expect(result).toBeUndefined()
        expect(rtp.sessionIdentifier).toBe('11111111-1111-1111-1111-111111111111')
      } finally {
        vi.restoreAllMocks()
        controller.handleFactoryReset()
        for (const management of controller.streamManagements) {
          management.forceStop()
        }
      }
    })
  })

  describe('the cut of a prepare the delegate has not answered', () => {
    let controller: CameraController
    let rtp: RTPStreamManagement
    let requests: string[]

    // Builds the camera whose first stream the row drives, under the streaming options the row names.
    function build(options: CameraStreamingOptions = mockStreamingOptions): void {
      controller = new CameraController(buildControllerOptions(options))
      controller.constructServices()
      controller.configureServices()
      rtp = controller.streamManagements[0]
    }

    beforeEach(() => {
      vi.useFakeTimers()
      build()
      requests = recordStreamRequests()
    })

    afterEach(() => {
      vi.restoreAllMocks()
      controller.handleFactoryReset()
      vi.useRealTimers()
    })

    // Collects each prepare callback the delegate is handed, answering none.
    function holdPreparations(): PrepareStreamCallback[] {
      const callbacks: PrepareStreamCallback[] = []
      vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(((_request: unknown, callback: PrepareStreamCallback) => {
        callbacks.push(callback)
      }) as () => void)

      return callbacks
    }

    it('should end a session whose prepare never answers once the write has timed out, leaving the write unanswered and nothing standing', async () => {
      holdPreparations()
      const connection = buildEmitterConnection()
      const listeners = connection.listenerCount('closed')
      const allowance = connection.getMaxListeners()
      const callback = vi.fn()

      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), callback, connection)
      await vi.advanceTimersByTimeAsync(8999)

      expect(callback).not.toHaveBeenCalled()
      expect(requests).toEqual([])
      expect(rtp.streamStatus).toBe(1) // StreamingStatus.IN_USE

      await vi.advanceTimersByTimeAsync(1)

      expect(callback).not.toHaveBeenCalled()
      expect(requests).toEqual([`stop:${SESSION}`])
      expect(rtp.streamStatus).toBe(0) // StreamingStatus.AVAILABLE
      expect(connection.listenerCount('closed')).toBe(listeners)
      expect(connection.getMaxListeners()).toBe(allowance)
      expect(vi.getTimerCount()).toBe(0)
    })

    it('should clear the cut of a prepare answered with success after the call, and stop nothing', async () => {
      vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(((request: unknown, callback: PrepareStreamCallback) => {
        setTimeout(prepareOk, 1000, request, callback)
      }) as () => void)
      const callback = vi.fn()

      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), callback, buildMockConnection())
      await vi.advanceTimersByTimeAsync(1000)

      expect(callback).toHaveBeenCalledTimes(1)
      expect(callback.mock.calls[0][0]).toBeUndefined()
      expect(vi.getTimerCount()).toBe(0)

      await vi.advanceTimersByTimeAsync(8000)

      expect(requests).toEqual([])
      expect(rtp.sessionIdentifier).toBe(SESSION)
    })

    it('should clear the cut of a prepare answered with success inside the call, and stop nothing', async () => {
      vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(prepareOk as () => void)
      const callback = vi.fn()

      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), callback, buildMockConnection())
      await vi.advanceTimersByTimeAsync(0)

      expect(callback).toHaveBeenCalledTimes(1)
      expect(callback.mock.calls[0][0]).toBeUndefined()
      expect(vi.getTimerCount()).toBe(0)

      await vi.advanceTimersByTimeAsync(9000)

      expect(requests).toEqual([])
      expect(rtp.sessionIdentifier).toBe(SESSION)
    })

    it.each([
      [
        'the close of its HAP connection',
        (_rtp: RTPStreamManagement, connection: ReturnType<typeof buildClosableConnection>) => connection.close(),
      ],
      [
        'END_SESSION',
        // @ts-expect-error: private method access
        (management: RTPStreamManagement) => management._handleSelectedStreamConfigurationWrite(startTlv(SESSION, END_SESSION), vi.fn()),
      ],
      [
        'a force-stop',
        (management: RTPStreamManagement) => management.forceStop(),
      ],
      [
        'a factory reset',
        (management: RTPStreamManagement) => management.handleFactoryReset(),
      ],
      [
        'its destroy',
        (management: RTPStreamManagement) => management.destroy(),
      ],
    ])('should clear the cut of a pending prepare whose session ends at %s, which stops it once', async (_name, end) => {
      holdPreparations()
      const connection = buildClosableConnection()

      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), vi.fn(), connection)
      await vi.advanceTimersByTimeAsync(1000)
      end(rtp, connection)

      expect(requests).toEqual([`stop:${SESSION}`])
      expect(vi.getTimerCount()).toBe(0)

      await vi.advanceTimersByTimeAsync(8000)

      expect(requests).toEqual([`stop:${SESSION}`])
    })

    it('should leave the cut of the next session armed when the ended session\'s prepare answers late', async () => {
      const callbacks = holdPreparations()
      const sessionB = '22222222-2222-2222-2222-222222222222'
      const connectionA = buildClosableConnection()

      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), vi.fn(), connectionA)
      await vi.advanceTimersByTimeAsync(1000)
      connectionA.close()
      await vi.advanceTimersByTimeAsync(1000)
      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(true, sessionB), vi.fn(), buildClosableConnection())
      await vi.advanceTimersByTimeAsync(1000)
      prepareOk(undefined, callbacks[0])
      await vi.advanceTimersByTimeAsync(7999)

      // The first session heard its STOP at the close and a second one after its late success, and the second session has heard nothing.
      expect(requests).toEqual([`stop:${SESSION}`, `stop:${SESSION}`])

      await vi.advanceTimersByTimeAsync(1)

      expect(requests).toEqual([`stop:${SESSION}`, `stop:${SESSION}`, `stop:${sessionB}`])
    })

    it('should arm no cut for a session that ended while its proxy sockets were bound, also when the next session started', async () => {
      controller.handleFactoryReset()
      build({ ...mockStreamingOptions, proxy: true })
      const bound: (() => void)[] = []
      vi.spyOn(RTPProxy.prototype, 'setup').mockImplementation(() => new Promise<void>(resolve => bound.push(resolve)))
      vi.spyOn(RTPProxy.prototype, 'incomingRTPPort').mockReturnValue(10000)
      vi.spyOn(RTPProxy.prototype, 'incomingRTCPPort').mockReturnValue(10001)
      const prepareStream = vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(() => undefined)
      const sessionB = '22222222-2222-2222-2222-222222222222'
      const connectionA = buildClosableConnection()

      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), vi.fn(), connectionA)
      connectionA.close()
      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(true, sessionB), vi.fn(), buildClosableConnection())
      // The sockets of the ended session are ready last.
      for (const resolve of bound.reverse()) {
        resolve()
      }
      await vi.advanceTimersByTimeAsync(0)

      expect(prepareStream).toHaveBeenCalledTimes(1)
      expect((prepareStream.mock.calls[0] as unknown[])[0]).toMatchObject({ sessionID: sessionB })

      rtp.forceStop()

      expect(requests).toEqual([`stop:${SESSION}`, `stop:${sessionB}`])
      expect(vi.getTimerCount()).toBe(0)
    })

    it('should keep the cut of a pending session when a setup finds the stream busy', async () => {
      holdPreparations()
      const busy = vi.fn()

      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), vi.fn(), buildClosableConnection())
      await vi.advanceTimersByTimeAsync(1000)
      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(true, '22222222-2222-2222-2222-222222222222'), busy, buildClosableConnection())

      expect(decodeSetupEndpointsResponse(busy.mock.calls[0][1] as string)).toMatchObject({ status: SetupEndpointsStatus.BUSY })

      await vi.advanceTimersByTimeAsync(8000)

      expect(requests).toEqual([`stop:${SESSION}`])
    })

    it('should answer a prepare that succeeds after the cut with a communication failure, and tell the delegate STOP once its callback returned', async () => {
      const callbacks = holdPreparations()
      const callback = vi.fn()

      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), callback, buildMockConnection())
      await vi.advanceTimersByTimeAsync(9000)

      expect(requests).toEqual([`stop:${SESSION}`])
      expect(() => prepareOk(undefined, callbacks[0])).not.toThrow()
      expect(callback).toHaveBeenCalledExactlyOnceWith(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(requests).toEqual([`stop:${SESSION}`])

      await Promise.resolve()

      expect(requests).toEqual([`stop:${SESSION}`, `stop:${SESSION}`])
    })
  })

  describe('a prepare the delegate never answers, written through the accessory', () => {
    it('should leave the write to the accessory, which answers it as timed out with its warning, and end the session once it has', async () => {
      vi.useFakeTimers()
      const accessory = new Accessory('Cam', uuid.generate('a prepare the delegate never answers'))
      const controller = new CameraController(buildControllerOptions(mockStreamingOptions))
      accessory.configureController(controller)
      accessory._identifierCache = new IdentifierCache('AA:BB:CC:DD:EE:FF')
      accessory._assignIDs(accessory._identifierCache)
      const rtp = controller.streamManagements[0]
      const setup = rtp.getService().getCharacteristic(Characteristic.SetupEndpoints)
      vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(() => undefined)
      const requests = recordStreamRequests()
      const warnings: CharacteristicWarningType[] = []
      accessory.on(AccessoryEventTypes.CHARACTERISTIC_WARNING, warning => warnings.push(warning.type))
      const callback = vi.fn()

      try {
        // @ts-expect-error: private method access
        accessory.handleSetCharacteristics(buildMockConnection(), {
          characteristics: [
            {
              aid: 1,
              iid: setup.iid!,
              value: buildSetupEndpointsTlv(),
            },
          ],
        }, callback)
        await vi.advanceTimersByTimeAsync(8999)

        expect(callback).not.toHaveBeenCalled()
        expect(requests).toEqual([])
        expect(rtp.streamStatus).toBe(1) // StreamingStatus.IN_USE

        await vi.advanceTimersByTimeAsync(1)

        expect(callback).toHaveBeenCalledExactlyOnceWith(undefined, {
          characteristics: [
            { aid: 1, iid: setup.iid, status: HAPStatus.OPERATION_TIMED_OUT },
          ],
        })
        expect(warnings.filter(type => type === CharacteristicWarningType.TIMEOUT_WRITE)).toHaveLength(1)
        expect(requests).toEqual([`stop:${SESSION}`])
        expect(rtp.streamStatus).toBe(0) // StreamingStatus.AVAILABLE
      } finally {
        vi.restoreAllMocks()
        controller.handleFactoryReset()
        vi.useRealTimers()
      }
    })
  })

  describe('a delegate that fails a stream preparation', () => {
    const FAILURE = new Error('The camera is offline.')

    let controller: CameraController
    let rtp: RTPStreamManagement
    let requests: string[]
    let error: MockInstance
    let lines: string[]
    let namespaces: string

    beforeEach(() => {
      vi.useFakeTimers()
      controller = new CameraController(buildControllerOptions(mockStreamingOptions))
      controller.constructServices()
      controller.configureServices()
      rtp = controller.streamManagements[0]
      requests = recordStreamRequests()
      error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      namespaces = createDebug.disable()
      createDebug.enable('HAP-NodeJS:Camera:RTPStreamManagement')
      lines = []
      vi.spyOn(createDebug, 'log').mockImplementation((...args: unknown[]) => {
        lines.push(format(...args))
      })
    })

    afterEach(() => {
      vi.restoreAllMocks()
      createDebug.enable(namespaces)
      controller.handleFactoryReset()
      vi.useRealTimers()
    })

    it.each([
      [
        'throws',
        (): void => {
          throw FAILURE
        },
      ],
      [
        'returns a promise that rejects',
        async (): Promise<void> => {
          throw FAILURE
        },
      ],
    ])('should answer the write with the failure of a delegate that %s before it answers, freeing the stream with no STOP', async (_name, prepareStream) => {
      vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(prepareStream as () => void)
      const callback = vi.fn()

      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), callback, buildMockConnection())
      await vi.advanceTimersByTimeAsync(0)

      expect(callback).toHaveBeenCalledExactlyOnceWith(FAILURE)
      expect(error.mock.calls).toEqual([
        [
          expect.stringContaining('CameraStreamingDelegate failed to prepare a stream: Error: The camera is offline.'),
        ],
      ])
      expect(lines.filter(line => line.includes('RTP proxy setup failed'))).toEqual([])
      expect(rtp.streamStatus).toBe(0) // StreamingStatus.AVAILABLE
      expect(rtp.sessionIdentifier).toBeUndefined()
      expect(requests).toEqual([])
      expect(vi.getTimerCount()).toBe(0)
    })

    it.each([
      [
        'throws',
        (request: unknown, callback: PrepareStreamCallback): void => {
          prepareOk(request, callback)
          throw FAILURE
        },
      ],
      [
        'returns a promise that rejects',
        async (request: unknown, callback: PrepareStreamCallback): Promise<void> => {
          prepareOk(request, callback)
          throw FAILURE
        },
      ],
    ])('should keep the answer and the session of a delegate that answers with success and then %s, logging the failure', async (_name, prepareStream) => {
      vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation(prepareStream as () => void)
      const callback = vi.fn()

      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), callback, buildMockConnection())
      await vi.advanceTimersByTimeAsync(0)

      expect(callback).toHaveBeenCalledTimes(1)
      expect(callback.mock.calls[0][0]).toBeUndefined()
      expect(error.mock.calls).toEqual([
        [
          expect.stringContaining('CameraStreamingDelegate failed to prepare a stream: Error: The camera is offline.'),
        ],
      ])
      expect(rtp.sessionIdentifier).toBe(SESSION)
      expect(rtp.streamStatus).toBe(1) // StreamingStatus.IN_USE
      expect(requests).toEqual([])
      expect(vi.getTimerCount()).toBe(0)
    })

    it('should answer the write once and leave the next session standing when a prepare rejects after its HAP connection closed and the next session '
      + 'started', async () => {
      const rejections: ((error: Error) => void)[] = []
      vi.spyOn(MockDelegate.prototype, 'prepareStream').mockImplementation((() => new Promise<void>((_resolve, reject) => {
        rejections.push(reject)
      })) as () => void)
      const sessionB = '22222222-2222-2222-2222-222222222222'
      const connectionA = buildClosableConnection()
      const callbackA = vi.fn()

      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(), callbackA, connectionA)
      await vi.advanceTimersByTimeAsync(1000)
      connectionA.close()
      // @ts-expect-error: private method access
      rtp.handleSetupEndpoints(buildSetupEndpointsTlv(true, sessionB), vi.fn(), buildClosableConnection())
      await vi.advanceTimersByTimeAsync(1000)
      rejections[0](FAILURE)
      await vi.advanceTimersByTimeAsync(0)

      expect(callbackA).toHaveBeenCalledTimes(1)
      expect(requests).toEqual([`stop:${SESSION}`])
      expect(rtp.sessionIdentifier).toBe(sessionB)
      expect(rtp.streamStatus).toBe(1)
    })
  })

  describe('a delegate that fails a stream request', () => {
    let controller: CameraController
    let rtp: RTPStreamManagement
    let error: MockInstance

    beforeEach(() => {
      controller = new CameraController(buildControllerOptions(mockStreamingOptions))
      controller.constructServices()
      controller.configureServices()
      rtp = controller.streamManagements[0]
      rtp.sessionIdentifier = SESSION // a stream is running
      error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    })

    afterEach(() => {
      vi.restoreAllMocks()
      controller.handleFactoryReset()
    })

    // Scripts the delegate's handleStreamRequest by request type, recording each type it hears: a STOP is answered at once, and every other request runs
    // the row's own handler.
    function script(handle: (callback: StreamRequestCallback) => unknown): string[] {
      const requests: string[] = []
      vi.spyOn(MockDelegate.prototype, 'handleStreamRequest').mockImplementation(((request: StreamingRequest, callback: StreamRequestCallback) => {
        requests.push(request.type)

        return request.type === StreamRequestTypes.STOP
          ? callback()
          : handle(callback)
      }) as () => void)

      return requests
    }

    const throwing = (): void => {
      throw new Error('The camera could not stream.')
    }
    const rejecting = async (): Promise<void> => {
      throw new Error('The camera could not stream.')
    }

    it.each([
      ['throws', throwing],
      ['returns a promise that rejects before it calls back', rejecting],
    ])('should answer a start whose delegate %s with a communication failure, and stop the session', async (_name, handle) => {
      const requests = script(handle)
      const callback = vi.fn()

      // @ts-expect-error: private method access
      rtp._handleSelectedStreamConfigurationWrite(selectedConfiguration(SESSION, START_SESSION, {
        0x02: START_VIDEO_PARAMETERS,
        0x03: START_AUDIO_PARAMETERS,
      }), callback)
      await settle()

      expect(callback).toHaveBeenCalledTimes(1)
      expect(callback.mock.calls[0][0]).toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(error.mock.calls).toEqual([
        [
          expect.stringContaining('CameraStreamingDelegate failed to handle a start stream request: Error: The camera could not stream.'),
        ],
      ])
      expect(requests).toEqual(['start', 'stop'])
      expect(rtp.sessionIdentifier).toBeUndefined()
    })

    it('should keep the answer of a delegate that answers a start and then throws, logging the failure', async () => {
      const requests = script((callback) => {
        callback()
        throwing()
      })
      const callback = vi.fn()

      // @ts-expect-error: private method access
      rtp._handleSelectedStreamConfigurationWrite(selectedConfiguration(SESSION, START_SESSION, {
        0x02: START_VIDEO_PARAMETERS,
        0x03: START_AUDIO_PARAMETERS,
      }), callback)
      await settle()

      expect(callback).toHaveBeenCalledTimes(1)
      expect(callback.mock.calls[0][0]).toBeUndefined()
      expect(error.mock.calls).toEqual([
        [
          expect.stringContaining('CameraStreamingDelegate failed to handle a start stream request: Error: The camera could not stream.'),
        ],
      ])
      expect(requests).toEqual(['start'])
      expect(rtp.sessionIdentifier).toBe(SESSION)
    })

    it('should throw at a delegate that calls a start\'s callback a second time, the write answered once', async () => {
      const callbacks: StreamRequestCallback[] = []
      const requests = script((callback) => {
        callbacks.push(callback)
      })
      const callback = vi.fn()

      // @ts-expect-error: private method access
      rtp._handleSelectedStreamConfigurationWrite(selectedConfiguration(SESSION, START_SESSION, {
        0x02: START_VIDEO_PARAMETERS,
        0x03: START_AUDIO_PARAMETERS,
      }), callback)
      await settle()
      callbacks[0]()

      expect(() => callbacks[0]()).toThrow('This callback function has already been called by someone else; it can only be called one time.')
      expect(callback).toHaveBeenCalledTimes(1)
      expect(callback.mock.calls[0][0]).toBeUndefined()
      expect(error.mock.calls).toEqual([])
      expect(requests).toEqual(['start'])
      expect(rtp.sessionIdentifier).toBe(SESSION)
    })

    it.each([
      ['throws', throwing],
      ['returns a promise that rejects before it calls back', rejecting],
    ])('should answer a reconfigure whose delegate %s with a communication failure and no characteristic warning, and stop the session', async (_name, handle) => {
      const requests = script(handle)
      const characteristic = rtp.service.getCharacteristic(Characteristic.SelectedRTPStreamConfiguration)
      const warnings = vi.fn()
      characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, warnings)

      await expect(characteristic.handleSetRequest(selectedConfiguration(SESSION, RECONFIGURE_SESSION, { 0x02: RECONFIGURE_VIDEO_PARAMETERS })))
        .rejects
        .toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      await settle()

      expect(warnings).not.toHaveBeenCalled()
      expect(error.mock.calls).toEqual([
        [
          expect.stringContaining('CameraStreamingDelegate failed to handle a reconfigure stream request: Error: The camera could not stream.'),
        ],
      ])
      expect(requests).toEqual(['reconfigure', 'stop'])
      expect(rtp.sessionIdentifier).toBeUndefined()
    })

    it.each([
      [
        'a value whose TLV is cut short',
        CUT_SHORT.toString('base64'),
        [],
      ],
      [
        'a reconfigure whose parameters are cut short',
        selectedConfiguration(SESSION, RECONFIGURE_SESSION, { 0x02: CUT_SHORT }),
        ['stop'],
      ],
      [
        'a start whose selected video parameters are missing',
        selectedConfiguration(SESSION, START_SESSION, { 0x03: START_AUDIO_PARAMETERS }),
        ['stop'],
      ],
      [
        'a start whose selected video parameters are cut short',
        selectedConfiguration(SESSION, START_SESSION, {
          0x02: CUT_SHORT,
          0x03: START_AUDIO_PARAMETERS,
        }),
        ['stop'],
      ],
    ])('should answer %s as an invalid request with no characteristic warning', async (_name, value, stops) => {
      const requests = script(throwing)
      const characteristic = rtp.service.getCharacteristic(Characteristic.SelectedRTPStreamConfiguration)
      const warnings = vi.fn()
      characteristic.on(CharacteristicEventTypes.CHARACTERISTIC_WARNING, warnings)

      await expect(characteristic.handleSetRequest(value)).rejects.toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)

      expect(warnings).not.toHaveBeenCalled()
      expect(requests).toEqual(stops)
      expect(error.mock.calls).toEqual([])
    })
  })
})
