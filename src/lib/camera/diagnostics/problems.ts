import type { CameraRecordingTierIds } from '../../controller/CameraController.js'

import { subscribe, unsubscribe } from 'node:diagnostics_channel'

import { callDelegate } from '../../util/promise-utils.js'

// The opening of every camera's problems channel, which the accessory's UUID completes.
const PROBLEMS_CHANNEL = 'HAP-NodeJS:Camera:Problems:'

/**
 * A problem of a camera with the camera capabilities block: something a user would want to know about without turning on a debug name, published on its
 * camera's channel, frozen, and handed to every subscriber as one object. Where that channel has no subscriber, the library prints the problem's sentence at
 * its level, opened by the camera's name in brackets.
 *
 * The channel's name, `kind`, `accessoryUUID`, `level`, `sentence` and each kind's own fields are stable, and kinds are only ever added. A plugin may act
 * on a kind and its fields. A sentence's wording is never a promise and may change in any release. A plugin narrows a problem to its kind's fields by
 * `kind`.
 *
 * @group Camera
 */
export type CameraProblem = {
  /**
   * The UUID of the camera's accessory, as the accessory holds it.
   */
  readonly accessoryUUID: string
  /**
   * The console level the library prints the problem at where its channel has no subscriber.
   */
  readonly level: 'error' | 'warning'
  /**
   * What happened, as a whole sentence for a person to read.
   */
  readonly sentence: string
} & ({
  /**
   * A problem of one video tier of a video sensor.
   */
  readonly kind: 'buffer-trimmed' | 'segment-over-cap' | 'stream-fault' | 'tier-failed' | 'tier-resumed' | 'tier-stalled'
  /**
   * The video sensor the problem concerns, in lowercase.
   */
  readonly sensorUUID: string
  /**
   * The video tier the problem concerns: for `segment-over-cap`, the tier whose segment reached the cap.
   */
  readonly tierId: number
} | {
  /**
   * A video tier's stream failed, and each view and each tier the library holds on it asks for the tier again.
   */
  readonly kind: 'stream-failed'
  /**
   * Why the stream failed:
   *
   * - `plugin`: the plugin called the stream's `fail`.
   * - `refused`: the library refused the stream's bytes.
   * - `silent-start`: the stream handed over no first picture within 30 seconds of its start's settling.
   * - `silent-gap`: the stream handed over no picture for 10 seconds.
   * - `silent-reconnect`: the stream handed over no picture within 30 seconds of its source being stated reconnecting.
   */
  readonly cause: 'plugin' | 'refused' | 'silent-gap' | 'silent-reconnect' | 'silent-start'
  /**
   * The video sensor the problem concerns, in lowercase.
   */
  readonly sensorUUID: string
  /**
   * The video tier the problem concerns.
   */
  readonly tierId: number
} | {
  /**
   * A hub's recording declined by a camera whose served tier is buffered, its camera buffer not being ready to serve it.
   */
  readonly kind: 'recording-declined'
  /**
   * Why the camera buffer was not ready:
   *
   * - `buffer-filling`: the camera buffer does not yet hold the prebuffer.
   * - `undecodable-keyframe`: the stream carries a keyframe without its parameter sets.
   */
  readonly cause: 'buffer-filling' | 'undecodable-keyframe'
  /**
   * The video sensor the problem concerns, in lowercase.
   */
  readonly sensorUUID: string
  /**
   * The served tier, the best buffered recorded tier, whose buffer alone decides a recording.
   */
  readonly tierId: number
} | {
  /**
   * A hub's close with the reason TIMEOUT of a recording still open.
   */
  readonly kind: 'recording-timed-out'
  /**
   * What the recording had not sent as the hub gave up, absent where a media segment had left, the library then not knowing why the hub gave up:
   *
   * - `no-picture`: the recording still waited, its stream having handed over no picture since the hub's open.
   * - `no-keyframe`: the recording still waited, its stream having handed over pictures and no keyframe a decoder can read.
   * - `no-segment`: the recording opened at a keyframe and had sent no media segment.
   */
  readonly cause?: 'no-keyframe' | 'no-picture' | 'no-segment'
  /**
   * The video sensor the problem concerns, in lowercase.
   */
  readonly sensorUUID: string
  /**
   * The served tier, the best buffered recorded tier, or the best recorded tier where none is buffered, whose stream the hub pulls.
   */
  readonly tierId: number
} | {
  /**
   * A problem of the recordings the camera serves.
   */
  readonly kind: 'store-full'
  /**
   * The video sensor of the recording that gave up its bytes first, in lowercase.
   */
  readonly sensorUUID: string
} | {
  /**
   * A failure of the plugin's code or of the library's own.
   */
  readonly kind: 'library-failure' | 'plugin-failure'
  /**
   * The value the failing call threw or rejected with, as thrown, for a failure that has one.
   */
  readonly error?: unknown
  /**
   * The video sensor the failure concerns, in lowercase, where it concerns one.
   */
  readonly sensorUUID?: string
  /**
   * The session the failure concerns, where it concerns one.
   */
  readonly sessionIdentifier?: string
  /**
   * The video tier the failure concerns, where it concerns one: for a segment's close that failed, the tier whose segment it is.
   */
  readonly tierId?: number
  /**
   * The video tiers a recording records, for a failure of the plugin's shouldRecord, which is asked of the recording as a whole and names no one tier.
   */
  readonly tierIds?: CameraRecordingTierIds
} | {
  /**
   * A view that ended on a failure or never started.
   */
  readonly kind: 'view-failed'
  /**
   * The video sensor viewed, in lowercase.
   */
  readonly sensorUUID: string
  /**
   * The identifier of the view's session.
   */
  readonly sessionIdentifier: string
} | {
  /**
   * A record the camera keeps that could not be written.
   */
  readonly kind: 'storage-failed'
  /**
   * The value the store threw, as thrown.
   */
  readonly error: unknown
} | {
  /**
   * A problem of a clip's upload.
   */
  readonly kind: 'upload-failed' | 'upload-refused'
} | {
  /**
   * A value handed to the library that it refused or corrected.
   */
  readonly kind: 'value-refused'
  /**
   * The video sensor the value concerns, in lowercase, where it concerns one.
   */
  readonly sensorUUID?: string
})

/**
 * The kind of a {@link CameraProblem}. A tier's outage, from a stall or a failure to its next picture, is told of once however many asks it takes, as is
 * the silence of a tier's stream.
 *
 * - `tier-stalled`: a tier the library holds stopped handing over pictures.
 * - `tier-resumed`: that tier handed over a picture again, ending its outage.
 * - `tier-failed`: that tier's stream failed, a silence among the failures, its start was refused or did not settle in time, or the library's own reading
 *   of that tier's camera buffer threw, and the library asks for it again.
 * - `buffer-trimmed`: the camera buffer of that tier passed a ceiling and dropped its oldest samples, holding less than its prebuffer where the tier has
 *   one.
 * - `segment-over-cap`: the stretch from one keyframe to the next alone reached the cap on an uploaded segment, and the segment left as it stood, naming
 *   the tier whose segment it is.
 * - `store-full`: the camera's served recordings passed their ceiling of 100 MB and released their oldest bytes, whoever needed them, naming the sensor
 *   of the recording that gave up its bytes first.
 * - `recording-declined`: a hub's recording was declined by a camera whose served tier is buffered, that tier's camera buffer not being ready to
 *   serve it, naming that tier, its `cause` naming why: `buffer-filling` while the buffer does not yet hold the prebuffer, or `undecodable-keyframe` for a
 *   stream that carries a keyframe without its parameter sets.
 * - `recording-timed-out`: a hub closed a recording still open with the reason TIMEOUT, which a hub gives when no segment of the recording reached it in
 *   time, naming the served tier, whose stream the hub pulls, its `cause` naming what the recording had not sent: `no-picture` for one still waiting whose
 *   stream handed over no picture, `no-keyframe` for one still waiting whose stream handed over no keyframe a decoder can read, or `no-segment` for one
 *   that opened and sent no media segment, and absent once a media segment had left.
 * - `plugin-failure`: a function of the plugin's threw, rejected, did not settle within its bound, or answered a value the library cannot use, a failure
 *   of its shouldRecord naming the recording's `tierIds`.
 * - `stream-failed`: a tier's stream failed, by the plugin's own `fail`, by the library refusing its bytes or by a silence, whoever holds the tier, and
 *   each view and each tier the library holds on it asks for the tier again, no view ending. A silence is a stream that hands over no first picture
 *   within 30 seconds of its start's settling, or no picture for 10 seconds after one or for 30 seconds from its source being stated reconnecting,
 *   sound counting for nothing, and it is told once until the tier hands over a picture again. Its `cause` names the failure: `plugin`, `refused`, or the
 *   silence, `silent-start`, `silent-gap` or `silent-reconnect`.
 * - `stream-fault`: a tier's stream carries a fault the library sends on as it stands: a keyframe without its parameter sets, under `strict` a rate past
 *   twice the tier's peak, or no Opus track in the stream of the sound tier of a sensor whose audio states its source `'shared'`.
 * - `view-failed`: a view from away ended on a failure, or never started: no answer accepted, a lost connection, a failed DTLS transport, or no
 *   connection in time.
 * - `upload-failed`: a clip's upload failed.
 * - `upload-refused`: no clip is uploaded, because the camera holds no upload credential or no publishing point from a home hub, or no usable Camera
 *   Key, told of at most once an hour.
 * - `storage-failed`: a record the camera keeps could not be written.
 * - `value-refused`: a value handed to the library was refused or corrected: a motion report's sensor names, a motion update with no motion sensor, a
 *   zones write, or saved zones that cannot be restored.
 * - `library-failure`: the library's own code failed.
 *
 * @group Camera
 */
export type CameraProblemKind = CameraProblem['kind']

/**
 * The name of the channel of `node:diagnostics_channel` a camera's problems are published on, for a tool that subscribes to that channel itself.
 *
 * A subscriber on the bare channel is called inside the library's own work as each problem is published: it must not call back into the camera, and a
 * throw from it or the rejection of a promise it returns raises an uncaught exception or an unhandled rejection, which ends a Homebridge bridge. A plugin
 * subscribes through {@link onCameraProblem}, which guards its subscriber and calls it after the library's work.
 *
 * @param accessoryUUID - The UUID of the camera's accessory, as the accessory holds it.
 * @returns The channel's name.
 *
 * @group Camera
 */
export function cameraProblemsChannel(accessoryUUID: string): string {
  return `${PROBLEMS_CHANNEL}${accessoryUUID}`
}

/**
 * Subscribes a plugin's function to the problems of the camera whose accessory has the UUID given, from the subscription on, with nothing replayed. The
 * subscription is by the accessory's UUID. A plugin may make it before the camera's controller exists, and it outlasts a controller made again for that
 * accessory. A plugin subscribes before it configures the camera's controller on its accessory: it hears a problem the camera's restore of its saved
 * state raises, which the library holds until the accessory hands the camera its context.
 *
 * The subscriber is called once the library's call that raised a problem has finished, in the order the problems were raised. It may call back into the
 * camera, and a problem can reach it after a controller event the same call raised. A throw from the subscriber or the rejection of a promise it returns is
 * logged under a sentence of its own, which carries the problem's, and the next subscriber is still called. While any subscriber of a camera stands, the
 * library prints none of that camera's problems.
 *
 * ```ts
 * const problems = hap.onCameraProblem(accessory.UUID, problem => log.warn(problem.sentence))
 * ```
 *
 * @param accessoryUUID - The UUID of the camera's accessory, as the accessory holds it.
 * @param subscriber - The function each problem is handed to.
 * @returns A disposable that ends the subscription at once, a problem raised and not yet handed over among those it drops, and a second disposal does
 * nothing.
 *
 * @group Camera
 */
export function onCameraProblem(accessoryUUID: string, subscriber: (problem: CameraProblem) => void): Disposable {
  const name = cameraProblemsChannel(accessoryUUID)
  let live = true
  const deliver = (message: unknown): void => {
    const problem = message as CameraProblem

    queueMicrotask(() => {
      if (live) {
        callDelegate(() => subscriber(problem), `A subscriber of the problems of the camera ${accessoryUUID} failed on the problem "${problem.sentence}"`)
      }
    })
  }

  subscribe(name, deliver)

  return {
    [Symbol.dispose]: () => {
      live = false
      unsubscribe(name, deliver)
    },
  }
}
