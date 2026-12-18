import type { CameraLiveViewReception, CameraLiveViewStatistics, CameraLiveViewTierSent } from '../../controller/CameraController.js'

import { ntpTime } from '../../util/ntp.js'

/**
 * One report block (RFC 3550 6.4.1) a viewer sent about a video stream of its view, its cumulative loss already sign-extended from 24 bits.
 */
export interface ReceptionReport {
  readonly ssrc: number
  readonly fractionLost: number
  readonly packetsLost: number
  readonly highestSequence: number
  readonly jitter: number
  readonly lsr: number
  readonly dlsr: number
}

/**
 * A rise in the video packets a viewer reports lost, as a view's statistics tell of it.
 */
export interface ViewLoss {
  readonly packetsLost: number
  readonly lost: number
  readonly fractionLost: number
  readonly jitter: number
}

/**
 * A viewer asking for another highest video bitrate, as a view's statistics tell of it, in kbit/s.
 */
export interface ViewBitrateRequest {
  readonly bitrate: number
  readonly sentBitrate?: number
}

/**
 * Who a view's statistics tell of a rise in the packets lost and of a changed bitrate request.
 */
export interface ViewListeners {
  readonly loss?: (loss: ViewLoss) => void
  readonly bitrate?: (request: ViewBitrateRequest) => void
}

/**
 * What a view sent on video, as its statistics read it.
 */
export interface ViewSent {
  readonly packets: number
  readonly octets: number
  readonly frames: number
  /**
   * The steady time of the view's first video packet, absent where none was sent.
   */
  readonly firstSend?: number
  /**
   * What a view from away sent on each video tier.
   */
  readonly tiers?: readonly CameraLiveViewTierSent[]
}

// A report's fraction lost is a fixed-point number with its binary point at its left edge (RFC 3550 6.4.1).
const FRACTION_SCALE = 256
// A report's last sender report time and the delay since it are the middle 32 bits of an NTP time, counted in 1/65536 seconds (RFC 3550 6.4.1).
const SHORT_NTP_SCALE = 65536
// A round trip past this is a stale echo, or the echo of a report another sender wrote.
const ROUND_TRIP_LIMIT = 10_000

const RTCP_KINDS: ReadonlyMap<string, string> = new Map([
  ['200', 'sr'],
  ['201', 'rr'],
  ['202', 'sdes'],
  ['203', 'bye'],
  ['204', 'app'],
  ['205/1', 'nack'],
  ['205/3', 'tmmbr'],
  ['205/4', 'tmmbn'],
  ['205/15', 'twcc'],
  ['206/1', 'pli'],
  ['206/4', 'fir'],
  ['206/15', 'remb'],
  ['207', 'xr'],
])

/**
 * Signs a report block's cumulative number of packets lost, a 24-bit field that duplicated packets can take below zero.
 * @param packetsLost - The field as it was read, unsigned.
 * @returns The field, signed.
 */
export function signedPacketsLost(packetsLost: number): number {
  return (packetsLost << 8) >> 8
}

/**
 * Names an RTCP packet by its packet type and, for feedback, its format.
 * @param type - The packet type.
 * @param format - The five bits after the version and padding, a feedback packet's format.
 * @returns The name the view's statistics count it under.
 */
export function rtcpKind(type: number, format: number): string {
  return RTCP_KINDS.get(`${type}/${format}`) ?? RTCP_KINDS.get(`${type}`) ?? `${type}/${format}`
}

/**
 * What one live view sent and what its viewer reported back, from its start on: at home the viewer's report blocks about the view's video, its latest
 * cumulative loss, the highest jitter and the round trips the blocks that echo a sender report give, the RTCP packets by kind and the highest bitrate asked
 * for, and from away the tiers it moved to, beside its keyframe requests. A block whose extended highest sequence number reads zero is skipped: a viewer
 * reports one packet lost before its first one arrives.
 */
export class ViewStatistics {
  private readonly started = performance.now()
  private readonly moves: number[] = []
  private readonly kinds: Record<string, number> = {}
  private reports = 0
  private packetsLost = 0
  private keyframeRequests = 0
  private jitter = 0
  private roundTrips = 0
  private roundTripSum = 0
  private requestedBitrate = 0
  private soundReports = 0
  private soundLost = 0
  private lastRequest?: { readonly bitrate: number, readonly at: number, readonly octets: number }
  private readonly clockRate: number
  private readonly listeners: ViewListeners

  /**
   * @param clockRate - The clock rate of the view's video, which a report's jitter is counted in.
   * @param listeners - Told of each report that raises the packets lost and of each bitrate request that differs from the last.
   */
  constructor(clockRate: number, listeners: ViewListeners = {}) {
    this.clockRate = clockRate
    this.listeners = listeners
  }

  /**
   * Reads one report block about a video stream of the view.
   * @param report - The block.
   */
  report(report: ReceptionReport): void {
    if (report.highestSequence === 0) {
      return
    }

    const before = this.packetsLost
    const jitter = Math.round(report.jitter / this.clockRate * 1000)

    this.reports++
    this.jitter = Math.max(this.jitter, jitter)
    this.packetsLost = report.packetsLost
    this.readRoundTrip(report)

    if (report.packetsLost > before) {
      this.listeners.loss?.({
        fractionLost: report.fractionLost / FRACTION_SCALE,
        jitter,
        lost: report.packetsLost - before,
        packetsLost: report.packetsLost,
      })
    }
  }

  /**
   * Reads one report block about the view's sound, whose loss the statistics keep apart from the video's and whose round trip they count with it.
   * @param report - The block.
   */
  soundReport(report: ReceptionReport): void {
    if (report.highestSequence === 0) {
      return
    }

    this.soundReports++
    this.soundLost = report.packetsLost
    this.readRoundTrip(report)
  }

  /**
   * Counts one RTCP packet the viewer sent on video.
   * @param type - The packet type.
   * @param format - The five bits after the version and padding.
   */
  rtcp(type: number, format: number): void {
    const kind = rtcpKind(type, format)

    this.kinds[kind] = (this.kinds[kind] ?? 0) + 1
  }

  /**
   * Notes a bitrate the viewer asked for on video, telling of it where it differs from the last one asked, with the bitrate sent since that one.
   * @param bitsPerSecond - The bitrate.
   * @param octetsSent - The payload octets the view's video sent so far.
   */
  bitrateRequested(bitsPerSecond: number, octetsSent: number): void {
    const bitrate = Math.round(bitsPerSecond / 1000)
    const now = performance.now()
    const last = this.lastRequest

    this.requestedBitrate = Math.max(this.requestedBitrate, bitrate)

    if (last?.bitrate === bitrate) {
      return
    }

    this.lastRequest = { at: now, bitrate, octets: octetsSent }
    this.listeners.bitrate?.({
      bitrate,
      // octets over milliseconds: 8 bits an octet make kbit/s
      ...(last && now > last.at && {
        sentBitrate: Math.round((octetsSent - last.octets) * 8 / (now - last.at)),
      }),
    })
  }

  /**
   * Counts one keyframe request on video.
   */
  keyframeRequested(): void {
    this.keyframeRequests++
  }

  /**
   * Notes the video tier a view from away asked a keyframe of.
   * @param tierId - The tier.
   * @returns Whether the tier differs from the last one asked, the first request counting as a move, and the last one asked.
   */
  moved(tierId: number): { readonly moved: boolean, readonly previousTierId?: number } {
    const previousTierId = this.moves.at(-1)

    if (previousTierId === tierId) {
      return { moved: false, previousTierId }
    }

    this.moves.push(tierId)

    return { moved: true, previousTierId }
  }

  /**
   * The view's statistics as they stand.
   * @param sent - What the view sent on video.
   * @param away - Whether the view is from away, whose statistics list its moves and keep no reception.
   * @param soundPackets - The sound packets a view at home sent.
   * @returns The statistics.
   */
  statistics(sent: ViewSent, away: boolean, soundPackets = 0): CameraLiveViewStatistics {
    return {
      seconds: Math.round(performance.now() - this.started) / 1000,
      ...(sent.firstSend !== undefined && {
        firstPicture: Math.max(0, Math.round(sent.firstSend - this.started)),
      }),
      packetsSent: sent.packets,
      octetsSent: sent.octets,
      framesSent: sent.frames,
      keyframeRequests: this.keyframeRequests,
      ...(away
        ? {
            tierIds: [...this.moves],
            ...(sent.tiers && { tiers: sent.tiers }),
          }
        : {
            reception: this.reception(soundPackets),
          }),
    }
  }

  private reception(soundPackets: number): CameraLiveViewReception {
    return {
      packetsLost: this.packetsLost,
      reports: this.reports,
      jitter: this.jitter,
      ...(this.roundTrips > 0 && {
        roundTrip: Math.round(this.roundTripSum / this.roundTrips),
      }),
      ...(this.requestedBitrate > 0 && {
        requestedBitrate: this.requestedBitrate,
      }),
      rtcp: { ...this.kinds },
      ...(this.soundReports > 0 && {
        sound: {
          packetsSent: soundPackets,
          packetsLost: this.soundLost,
          reports: this.soundReports,
        },
      }),
    }
  }

  // A block that echoes no sender report carries a zero LSR. The round trip is the time since that report less the viewer's delay (RFC 3550 6.4.1).
  private readRoundTrip({ dlsr, lsr }: ReceptionReport): void {
    if (lsr === 0) {
      return
    }

    const now = Number((ntpTime(Date.now()) >> 16n) & 0xFFFFFFFFn)
    const roundTrip = ((now - lsr - dlsr) >>> 0) / SHORT_NTP_SCALE * 1000

    if (roundTrip < ROUND_TRIP_LIMIT) {
      this.roundTrips++
      this.roundTripSum += roundTrip
    }
  }
}
