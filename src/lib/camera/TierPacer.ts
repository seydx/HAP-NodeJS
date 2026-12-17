import type { BufferedSample, BufferPlace, TierBuffer } from './buffer/CameraBuffer.js'
import type { StreamTierMedium } from './StreamingOptions.js'

/* The pacing rule's figures. The rule, its floor's window and its rate of fall are those of homebridge-plugin-utils' Mp4FrameFeed, whose rule a viewer's
 * eye passed on a camera's own fragments, and the ceiling is the library's own.
 *
 * The floor is the smallest lateness of the arrivals that came within its window, the one in hand included, and the target stands no higher than the
 * ceiling above it. A longer window keeps the ceiling on the lateness a stream had before a stall through a longer stall, and a shorter one lets the ceiling
 * follow a stream whose every arrival grew later sooner. The target falls slowly while fragments arrive earlier than it: first pictures stay held to a
 * late arrival's lateness through the jitter that recurs after it, giving that delay back gradually. The ceiling is the most delay the pacer adds to a
 * fragment's first picture: how far video arriving faster than it plays may run ahead of its own pace and still be sent at that pace, the whole length of
 * a stretch that arrives at once, as a camera's start brings its first, and the furthest behind its arrivals a stall or such a start leaves a stream, which
 * the fall then gives back.
 */
const FLOOR_WINDOW = 2000
const TARGET_FALL_PER_SECOND = 2
const ADDED_DELAY_CEILING = 1000

/**
 * What a pacer releases to: its tier's demand, which hands each sample it is given to the half of its medium.
 */
export interface PacedDemand {
  /**
   * Whether a consumer of the demand has an opening whose keyframe the buffer still keeps and which has taken no start yet or waits on its session's room,
   * which means the pacer's next turn runs a millisecond on: the opening takes its start in that turn, ahead of the next live picture's release, or the event loop
   * frees the room between. An opening that has its start and waits for the live edge, or that waits for the next keyframe's release, counts for nothing
   * here, and is handed on in the turn of the release it waits for.
   */
  behind(): boolean
  /**
   * Whether a packet or a frame consumer is joined to the demand, behind the live releases or among them, which means a sample released is sent and not let go.
   * The library's own hold of the tier is no consumer.
   */
  consumed(): boolean
  /**
   * Hands one released sample to the half of its medium, which places it on the demand's run and sends it to the consumers joined for its medium.
   * @param sample - The sample.
   * @param now - The moment of the release, in milliseconds of the steady clock.
   */
  release(sample: BufferedSample, now: number): void
  /**
   * Ends the run of times the samples released so far stood on, and the next sample released opens a later one.
   */
  endRun(): void
  /**
   * Hands each consumer in an opening the pictures of its opening the live edge has reached, in a turn of the pacer's after that turn's releases, which
   * move the edge and place the keyframe an opening takes its start from.
   * @param now - The moment of the turn, in milliseconds of the steady clock.
   */
  open(now: number): void
  /**
   * Fails the demand as a failed stream fails it, every hold's route called, with no problem of its own: the pacer releases nothing more once its place
   * is taken off the tier's buffer, and a demand left serving would hold each of its views on its last picture.
   */
  failed(): void
}

// An arrival and its lateness, the arrival less the video time its fragment's first picture falls at, each in milliseconds: an arrival in the floor's
// window, or the target with the arrival it was last set at.
interface Arrival {
  readonly at: number
  readonly lateness: number
}

/* When the samples of one fragment fall due, read once at the fragment's end: its first picture as it leaves, at its start or, when the fragment before it
 * still holds its own first picture past that start, as that picture leaves; every later sample of the fragment at that leaving plus its decode time's
 * distance from the first picture, a sound timed before the picture at the leaving itself; and whatever the fragment has left once the next fragment's
 * start falls due, never before its own first picture. A fragment of sound alone takes the schedule of the last fragment of its run that held a picture,
 * or, before any, a schedule that leaves at its own arrival. Each schedule belongs to the run of the pacer it was made in, and every sample of a run that
 * has ended is due at once.
 */
interface Schedule {
  readonly run: number
  // The moment the fragment's first picture leaves, in milliseconds of the steady clock.
  readonly leaves: number
  // The first picture's decode time in microseconds, which every sample of the fragment is due at its distance from.
  readonly first: number
  // The next fragment's start, past which nothing of this fragment waits, and no moment at all until that fragment has ended.
  until: number
}

/* Adds an arrival to the floor's window and answers the smallest lateness the window holds with it. The window keeps its arrivals in the order they came,
 * each with a lateness below every one after it, and its first holds the smallest: an arrival leaves from the front once the newest is the window's length
 * after it or more, and from the back once a newer one is no later, since the newer one stays in the window longer and the older one can never be the
 * smallest again.
 */
function joinFloor(window: Arrival[], at: number, lateness: number): number {
  for (let oldest = window.at(0); (oldest !== undefined) && ((at - oldest.at) >= FLOOR_WINDOW); oldest = window.at(0)) {
    window.shift()
  }

  for (let newest = window.at(-1); (newest !== undefined) && (newest.lateness >= lateness); newest = window.at(-1)) {
    window.pop()
  }

  const smallest = window.at(0)?.lateness ?? lateness

  window.push({ at, lateness })

  return smallest
}

/**
 * One tier demand's pacer, which sends the tier's samples to every viewer at once on one schedule, read from the stream's own times and its arrivals.
 *
 * It hears the tier's buffer through a place that holds no keyframe, which is why it holds no head and no trim displaces it: it is told each sample the buffer
 * takes, kept or passed over, each fragment's end and each run's end, and keeps none of a recording's lead-up, which no viewer is sent and which opens no
 * run. The place answers the buffer where the pictures it holds back begin, its first picture whose release has not fallen due, which has the buffer keep
 * the pictures its span rule drops from the latest keyframe released on: a viewer that joins while the pacer holds the tier's newest keyframe back opens
 * at once from that released one. It keeps the samples it was told and has not released by reference, never by copy:
 * a run's end, which empties the buffer inside the plugin's call, loses none of them. It releases each to its demand on its one timer, in a turn of
 * its own and never inside a plugin's call of the stream. A sample is released once its due moment passes, sent where a consumer is joined and let go
 * where none is.
 *
 * The rule: a fragment arrives as the buffer is told its end, its last byte, and its lateness is that arrival less its first picture's decode time's
 * distance from its run's first picture. Its start is its arrival plus the target less that lateness, never less than its arrival. The target rises at once
 * to a later arrival and falls slowly while arrivals come earlier, never below the lateness in hand, and stands no higher than the ceiling above the floor,
 * which is why recurring jitter is paced at the latest late arrival's lateness and a stall leaves the stream at most the ceiling behind its floor. A fragment of sound
 * alone enters none of the rule's state. The rule starts afresh at each run's end, an initialization segment's among them, and what an ended run left leaves
 * first, in order, in the pacer's next turn.
 *
 * The schedule is the paced write's, which the rule was measured on, but for choices the pacer makes. What an ended run left leaves in the next turn, where
 * the paced write holds a fragment queued ahead of a new header to its own due time. A new run never waits on an old one. Sound is due by its own decode
 * time, where the paced write sent it with the picture its bytes adjoined: it plays at its own moment whatever a fragment's layout. On a stream whose
 * pictures are out of presentation order, a sound leaves about one composition offset after the picture it plays with, each due by its decode time. A
 * fragment of sound alone leaves the schedule of a fragment still held as it stands and is due by its own decode times, where the measured feed wrote it
 * whole behind the held fragment, which then sent the frames it had left at once. And a fragment whose picture the format check refuses reaches the buffer
 * without it, which means the pacer reads it as a fragment of sound alone and it enters neither the floor nor the target, where the measured feed read every
 * fragment it cut into the floor and the target.
 *
 * With no consumer joined it keeps the rule's state at each fragment's end, lets go each sample whose due moment has passed, read at each fragment's end and
 * at a join, and arms no timer; with one joined it lets nothing go unsent. A consumer in an opening counts as joined, and each turn hands it its opening
 * after the turn's releases: the opening reads where the releases end and each picture of it is handed once the live edge, which a release moves, has
 * reached its timestamp. While the buffer keeps an opening's keyframe, a turn runs a millisecond on for an opening that has taken no start yet, which
 * takes it in that turn, and the next live picture's release reaches its keyframe. While the buffer keeps the keyframe of an opening whose session's room holds it
 * back, a turn runs a millisecond after the one before: the event loop runs the send completions that free the room between. An opening that has its start and waits for
 * the live edge, or that waits for the next keyframe's release, arms no turn of its own: the turns run at the samples' due moments, and the one whose release it waits
 * for hands it on. From its demand's failure on it releases nothing and keeps nothing more, and it gives its place up as its demand leaves its tier. A
 * pacer whose place the buffer takes off, at a throw from one of its own calls, stops and fails its demand, every view on the tier ending through its
 * route.
 */
export class TierPacer implements BufferPlace {
  private readonly buffer: TierBuffer
  private readonly demand: PacedDemand
  // The samples told since the last fragment's end, which wait for that end to be scheduled.
  private readonly arriving: BufferedSample[] = []
  // The samples scheduled and not yet released, in the order the stream delivered them, each beside its fragment's schedule.
  private samples: BufferedSample[] = []
  private schedules: Schedule[] = []
  // The pacer's run, counted from its making, and the run of the latest sample released, whose change ends the demand's run.
  private run = 0
  private releasedRun?: number
  // The rule's state for the run: the floor's window, the target, the decode time of the run's first picture, in microseconds, and the last schedule of a
  // fragment that held a picture.
  private floor: Arrival[] = []
  private target?: Arrival
  private origin?: number
  private last?: Schedule
  // Whether the pictures that open each run are sent at once while they arrive faster than they play, and whether the run in hand is still in them.
  private flushesStartBurst = false
  private startBurst = false
  // The one timer, unref'd, and the moment it is armed for.
  private timer?: ReturnType<typeof setTimeout>
  private armedFor = Number.POSITIVE_INFINITY
  private halted = false

  /**
   * Makes a demand's pacer, which takes its place in the tier's buffer at once.
   * @param buffer - The tier's buffer.
   * @param demand - The demand the pacer releases to.
   */
  constructor(buffer: TierBuffer, demand: PacedDemand) {
    this.buffer = buffer
    this.demand = demand
    buffer.takePlace(this)
  }

  /**
   * Sends the pictures that open each run at once while they arrive faster than they play, as a source's cached pictures do at its start, where the
   * rule would pace them and hold the stream up to the ceiling behind its arrivals. Set before the run's first picture, it applies from that run on.
   */
  flushStartBurst(): void {
    this.flushesStartBurst = true
    this.startBurst ||= this.origin === undefined
  }

  /**
   * Whether the pacer has stopped, at its demand's failure, as its demand left its tier or as its place was taken off, which fails its demand, from which
   * on it releases nothing.
   */
  get stopped(): boolean {
    return this.halted
  }

  // A recording's lead-up is no viewer's, which is why the pacer keeps none of it: it is never scheduled, released, placed, counted or sent, and it moves
  // none of the rule's state.
  taken(sample: BufferedSample): void {
    if (!this.halted && (sample.leadUp !== true)) {
      this.arriving.push(sample)
    }
  }

  /* A fragment's end schedules its samples on the rule, at the moment the buffer is told of it, and then arms the timer while a consumer is joined, or lets
   * go what has fallen due while none is.
   */
  fragmentEnd(): void {
    if (this.halted) {
      return
    }

    const now = performance.now()

    this.schedule(now)

    if (this.demand.consumed()) {
      this.arm(now)
    } else {
      this.release(now)
    }
  }

  /* A run's end makes every sample of the run due at once, those of a fragment the end cut short among them, and starts the rule afresh for the next run.
   * The pacer hears a mark from its demand as the plugin makes it, and a run's end from the buffer, a mark at the stream's next sample, an initialization
   * segment or a jump. A mark reaches it twice where the buffer holds a run: an end with nothing told since the one before only starts the rule afresh.
   */
  ending(): void {
    if (this.halted) {
      return
    }

    if (this.arriving.length > 0) {
      this.enqueue({
        first: Number.POSITIVE_INFINITY,
        leaves: Number.NEGATIVE_INFINITY,
        run: this.run,
        until: Number.POSITIVE_INFINITY,
      })
    }

    this.run++
    this.floor = []
    this.target = undefined
    this.origin = undefined
    this.last = undefined
    this.startBurst = this.flushesStartBurst

    if (this.demand.consumed()) {
      this.arm(performance.now())
    }
  }

  // A place that holds no keyframe is never trimmed, and one whose own call threw hears nothing more, which is why the pacer stops and then fails its
  // demand: a demand whose pacer releases nothing would hold its views frozen, so each one ends through its route, and the next join raises a fresh demand.
  displaced(): void {
    this.halt()
    this.demand.failed()
  }

  // The pictures the pacer holds back begin at its first picture whose release has not fallen due, read from what it waits on at the buffer's question, which
  // is why it keeps nothing of its own for it and a halted pacer, waiting on nothing, holds nothing back.
  heldFrom(): number {
    return this.waitingFrom('video', performance.now())
  }

  /**
   * Releases, in a turn of the caller's own, every sample whose due moment is at or before a moment, each medium in the order the stream delivered it, the
   * samples of an ended run first, and the demand's run ended between a run's last sample and the next run's first. This is the pacer's release entry, which
   * its timer calls with the steady clock's moment; a caller with no timer passes a moment past every due moment to release everything scheduled, and a
   * sample whose fragment has not ended is never due.
   * @param now - The moment, in milliseconds of the steady clock, which each sample released is placed at.
   */
  release(now: number): void {
    if (this.halted) {
      return
    }

    // The samples due are taken off the waiting ones before the first is handed on, which is why a release that reaches the pacer again finds none of them waiting.
    const due: BufferedSample[] = []
    const runs: number[] = []

    this.collect(now, due, runs)

    for (let index = 0; index < due.length; index++) {
      // A release can end its demand, a consumer's failure ending the last session that holds it, which halts the pacer.
      if (this.halted) {
        return
      }

      const run = runs[index]

      if (run !== this.releasedRun) {
        if (this.releasedRun !== undefined) {
          this.demand.endRun()
        }

        this.releasedRun = run
      }

      this.demand.release(due[index], now)
    }
  }

  /**
   * Lets go, while no consumer is joined, each sample whose due moment has passed, as a join reads them before its consumer is added. A consumer that
   * joins takes nothing that fell due before it.
   */
  letGoDue(): void {
    if (!this.halted && !this.demand.consumed()) {
      this.release(performance.now())
    }
  }

  /**
   * The place in the delivery order of the first sample of a medium a release at a moment leaves waiting, each sample of the medium before it having fallen
   * due, which is how a join and an opening read which samples of the buffer have been released.
   * @param medium - The medium.
   * @param now - The moment, in milliseconds of the steady clock.
   * @returns The sample's order, or `Infinity` while every sample of the medium the pacer was told has fallen due.
   */
  waitingFrom(medium: StreamTierMedium, now: number): number {
    const { samples, schedules } = this

    for (let index = 0; index < samples.length; index++) {
      const sample = samples[index]

      if ((sample.track.medium === medium) && (this.dueOf(sample, schedules[index]) > now)) {
        return sample.order
      }
    }

    return this.arriving.find(sample => sample.track.medium === medium)?.order ?? Number.POSITIVE_INFINITY
  }

  /**
   * Arms the timer for the next due moment while a consumer is joined, and cancels it while none is, as a join or a release of a consumer leaves the demand.
   */
  follow(): void {
    if (this.halted) {
      return
    }

    if (this.demand.consumed()) {
      this.arm(performance.now())
    } else {
      this.cancel()
    }
  }

  /**
   * Stops the pacer at its demand's failure: the samples waiting are let go unsent, the timer is cancelled, and nothing more is kept or released.
   */
  halt(): void {
    this.halted = true
    this.cancel()
    this.arriving.length = 0
    this.samples = []
    this.schedules = []
  }

  /**
   * Stops the pacer as its demand leaves its tier and gives its place in the tier's buffer up, before the buffer empties.
   */
  close(): void {
    this.halt()
    this.buffer.givePlaceUp(this)
  }

  /* Reads the rule at a fragment's end and schedules the fragment's samples. A fragment that holds a picture moves the floor and the target and is due at
   * its own start; one of sound alone is due on the last picture's schedule, or at its own arrival before any.
   */
  private schedule(arrival: number): void {
    const picture = this.arriving.find(sample => sample.track.medium === 'video')

    if (picture === undefined) {
      this.enqueue(this.last ?? {
        first: Number.POSITIVE_INFINITY,
        leaves: arrival,
        run: this.run,
        until: Number.POSITIVE_INFINITY,
      })
      return
    }

    this.origin ??= picture.time

    const lateness = arrival - (picture.time - this.origin) / 1000
    const ceiling = joinFloor(this.floor, arrival, lateness) + ADDED_DELAY_CEILING

    // The first picture arriving at its pace or later ends the burst, and the rule runs on from it.
    if ((this.target !== undefined) && (lateness >= this.target.lateness)) {
      this.startBurst = false
    }

    const fallen = (this.target === undefined) || this.startBurst
      ? lateness
      : Math.max(lateness, this.target.lateness - (arrival - this.target.at) * TARGET_FALL_PER_SECOND / 1000)

    this.target = {
      at: arrival,
      lateness: Math.min(fallen, ceiling),
    }

    const start = arrival + Math.max(0, this.target.lateness - lateness)
    const schedule: Schedule = {
      first: picture.time,
      leaves: Math.max(start, this.last?.leaves ?? start),
      run: this.run,
      until: Number.POSITIVE_INFINITY,
    }

    if (this.last !== undefined) {
      this.last.until = start
    }

    this.last = schedule
    this.enqueue(schedule)
  }

  // Moves the samples told since the last fragment's end behind the samples waiting, each beside the schedule given.
  private enqueue(schedule: Schedule): void {
    for (const sample of this.arriving) {
      this.samples.push(sample)
      this.schedules.push(schedule)
    }

    this.arriving.length = 0
  }

  // A sample's due moment on its schedule, at once for a sample of an ended run.
  private dueOf(sample: BufferedSample, { first, leaves, run, until }: Schedule): number {
    if (run !== this.run) {
      return Number.NEGATIVE_INFINITY
    }

    return Math.max(leaves, Math.min(leaves + Math.max(0, sample.time - first) / 1000, until))
  }

  /* Takes every sample due at or before a moment off the waiting samples into the lists given, each beside its run, in the order the stream delivered
   * them, a medium's samples stopping at its first that is not due: each medium leaves in its own order and neither waits on the other.
   */
  private collect(now: number, due: BufferedSample[], runs: number[]): void {
    const { samples, schedules } = this
    let kept = 0
    let pictureWaits = false
    let soundWaits = false

    for (let index = 0; index < samples.length; index++) {
      const sample = samples[index]
      const schedule = schedules[index]
      const picture = sample.track.medium === 'video'
      const waits = picture ? pictureWaits : soundWaits

      if (!waits && (this.dueOf(sample, schedule) <= now)) {
        due.push(sample)
        runs.push(schedule.run)
        continue
      }

      if (picture) {
        pictureWaits = true
      } else {
        soundWaits = true
      }

      samples[kept] = sample
      schedules[kept] = schedule
      kept++
    }

    samples.length = kept
    schedules.length = kept
  }

  /* Arms the one timer for the next moment a sample falls due, each medium's first waiting sample being the earliest of its medium, or a millisecond on
   * while an opening with its keyframe kept has taken no start yet or waits on its session's room, read from the buffer at each arming: a new opening
   * takes its start ahead of the next live picture's release and each turn of an opening held back by its room yields to the event loop, whose completions
   * free the room, while an opening that waits for the live edge or the next keyframe's release is handed on at the turn of that release. It keeps a timer
   * armed for that moment or earlier. The timer runs at the first whole millisecond at or after the moment, and a turn never wakes before what it waits for.
   */
  private arm(now: number): void {
    let next = this.demand.behind()
      ? now + 1
      : Number.POSITIVE_INFINITY
    let pictureRead = false
    let soundRead = false

    for (let index = 0; (index < this.samples.length) && !(pictureRead && soundRead); index++) {
      const sample = this.samples[index]
      const picture = sample.track.medium === 'video'

      if (picture ? pictureRead : soundRead) {
        continue
      }

      if (picture) {
        pictureRead = true
      } else {
        soundRead = true
      }

      next = Math.min(next, this.dueOf(sample, this.schedules[index]))
    }

    if ((next === Number.POSITIVE_INFINITY) || ((this.timer !== undefined) && (this.armedFor <= next))) {
      return
    }

    this.cancel()
    this.armedFor = next
    this.timer = setTimeout(this.turn, Math.max(0, Math.ceil(next - now))).unref()
  }

  private cancel(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    this.armedFor = Number.POSITIVE_INFINITY
  }

  // The timer's turn releases what has fallen due, which moves the live edge, then hands each consumer in an opening what the edge has reached, an opening
  // with no start taking it there, and arms the timer again for what is left.
  private readonly turn = (): void => {
    this.timer = undefined
    this.armedFor = Number.POSITIVE_INFINITY

    const now = performance.now()

    this.release(now)

    if (!this.halted) {
      this.demand.open(now)
    }

    this.follow()
  }
}
