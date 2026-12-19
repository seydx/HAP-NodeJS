# Upgrading a Camera Plugin to HAP-NodeJS 2.4

HAP-NodeJS 2.4 adds the camera features Apple introduced with iOS 27, which Apple calls HKSV3 internally: live video in tiers, views from away over WebRTC, and recordings the camera uploads itself. What those are, and how a home hub behaves around them, is written up in [HomeKit Cameras in iOS 27](HKSV3Protocol.md). This guide is the other half: what changed in the library, and what a plugin author does about it.

Two terms come up throughout. A camera in the **modern form** is a camera set up for iOS 27 and later, with those features. A camera in the **legacy form** is a camera set up the way it always has been. A plugin chooses the form for each camera.

## The Short Version

Moving a camera to the modern form means writing less code, not more. The library now does most of the work a camera plugin used to carry.

**What you provide:**

- **A description of the camera**: the video sizes and bitrates it offers.
- **A video stream for each of those**: fragmented MP4, with HEVC video and Opus audio, handed to the library as it arrives. `ffmpeg` writes it with two options, and a third states when each picture was taken.
- **A snapshot function** that answers a JPEG.
- **Motion**, reported with one call.
- **Optionally, somewhere to send a visitor's voice**, if the camera has a speaker.

**What you no longer write:**

- **Stream negotiation.** No `prepareStream`, no ports, no SRTP keys, no session for each viewer. The library runs every session, at home and from away.
- **A process for each viewer.** Each of the camera's streams runs once, however many people are watching it.
- **Recording.** No recording delegate, no prebuffer of your own, no fragments to cut. The library keeps the recent video, or for a tier that can't keep its stream open starts the stream when a hub asks, hands a hub what it asks for, and encrypts and uploads each clip.
- **Mute, session limits and requests for a fresh picture.** The library handles each.
- **Shutdown code.** You register what you start, and the library releases it when it's no longer needed.

Most of a camera plugin's streaming and recording code goes away. What's left is the part only you can do: getting video out of your camera.

And nothing forces the move. A camera in the legacy form keeps working as it does today.

A running camera in either form takes new options without a restart, as [Changing A Camera While It Runs](#changing-a-camera-while-it-runs) shows.

## Who Needs To Do What

- **Your plugin has no camera.** Check the Node.js version below. Two other items in [What Changed For Every Plugin](#what-changed-for-every-plugin) can reach you, and both are rare: a `Characteristic` subclass that declares a name the class now uses, and a `DataStreamServer` used after it's destroyed.
- **Your plugin has a camera and you want it to keep working as it does.** Read [What Changed For Every Plugin](#what-changed-for-every-plugin). It's a short list, and most plugins will find nothing in it that touches them.
- **You want the iOS 27 features.** Read the whole guide. A camera takes the modern form by stating a new block of options, and that camera then streams and records through the library.

## What Changed For Every Plugin

### Requirements

- **Node.js `^22.20.0 || ^24 || ^26`.** The floor was `^22.12.0`. Node 22.12 through 22.19 are now outside the supported range.
- **A new dependency, `werift`.** It's the WebRTC stack behind views from away. It installs with the library for everyone and is loaded only when a camera in the new form is built. A plugin without one never loads it.

### Changes You Can Meet At Compile Time

No name the library exported in 2.3.1 was removed or renamed. A few declared shapes changed, and TypeScript will tell you if one of them reaches your code.

- **`CameraControllerOptions` is now a union** of two forms, `CameraControllerLegacyOptions` and `CameraControllerCapabilitiesOptions`. Building a controller from an object literal compiles as before. What stops compiling is an interface that `extends` it, a class that `implements` it, and a read of a member through a value typed as the union, such as `options.streamingOptions.video`. Type such a value as `CameraControllerLegacyOptions` and it compiles again.
- **`RTPStreamManagement.setupEndpointsResponse` is gone.** The answer to Setup Endpoints is now served to the connection that asked and is never stored.
- **`RecordingManagement.options` is optional**, and so are five fields of `RecordingManagementState`: `recordingActive`, `recordingAudioActive`, `eventSnapshotsActive`, `homeKitCameraActive` and `periodicSnapshotsActive`. A read of one into a plain `boolean`, or of `recordingManagement.options.prebufferLength`, needs a check first.
- **`CameraRecordingDelegate.handleRecordingStreamRequest` returns `AsyncIterable<RecordingPacket>`**, where it returned `AsyncGenerator<RecordingPacket>`. A delegate you implement is unaffected. Code that calls `.next()` or `.return()` on the result is.
- **`CameraControllerEvents` has more members.** A `switch` that proves it covers every event needs the new ones.
- **`CameraController` has new members**: `recordingAllowed`, `streamingAllowed`, `latestKeyframe`, `updateMotionDetected`, `updateSourceState` and `handleAccessoryContext`. A subclass that declares one of those names, `motionSensorRequired`, or a name the class now keeps privately, such as `snapshot` or `streaming`, stops compiling.
- **`CharacteristicProps` gains `transient` and `sensitive`, and `Characteristic` gains `releaseTransientAnswers`.** A subclass that declares that name stops compiling.

### Changes To A Camera At Run Time

These apply to a camera set up exactly as it was in 2.3.1.

- **A controller with no `delegate` or no `streamingOptions` throws when it's constructed**, and so does a `recording` given without its `options`. In 2.3.1 and earlier these were assigned unchecked. TypeScript already refused them. This reaches JavaScript callers alone.
- **`microphone-change` and `speaker-change` no longer go through `emit`.** Listeners added with `on` hear them as before, each called in turn and guarded: one that throws doesn't stop the next. A subclass that overrides `emit`, or a test that spies on it, no longer sees these two events.
- **A recording delegate can hear `updateRecordingActive` at more moments**: when the camera finishes restoring its saved state with a value that differs from the stored one, before the first recording if it hasn't been told yet, and when the value changes by something other than a write. The configuration is still handed over before it.
- **Setup Endpoints keeps no value.** `characteristic.value` reads nothing for it, and a serialized accessory stores `null` there. A hub's write and read are served as before.
- **A snapshot handler whose promise rejects fails its snapshot at once.** In 2.3.1 and earlier the rejection went unhandled and the request waited out its 25 seconds. The warning at 8 seconds and the failure at 25 are unchanged.

A camera in the legacy form can be replaced while it runs too, as [Changing A Camera While It Runs](#changing-a-camera-while-it-runs) shows.

One more applies wherever a HomeKit Data Stream is used, a remote with Siri as much as a camera:

- **A destroyed `DataStreamServer` stays destroyed.** A later `prepareSession` is answered with the error `The data stream server was destroyed.`, which is also the error now given to a session that was waiting when the server was destroyed.

## The Two Forms Of A Camera

A camera is now set up in one of two forms, and the options you hand `CameraController` decide which.

- **The legacy form** is the camera you already have: a streaming delegate that negotiates SRTP, and for HomeKit Secure Video a recording delegate that hands a hub fragments. Nothing about it is deprecated.
- **The modern form** is a camera that states a `cameraCapabilities` block. It offers its video in tiers, answers views from away over WebRTC, and uploads its own recordings. It's for a home on iOS 27 or later.

A camera is one or the other, never both. The two forms publish different services, and a controller picks its stream by what it finds. A camera that published both would be shown through whichever stream services carry the lower instance IDs, which is rarely the one you'd choose. The types refuse a mix, and so does the constructor.

Two things decide whether a camera can take the modern form:

- **It hands you HEVC video and Opus audio.** The modern form advertises nothing else. A camera that can only produce H.264 stays in the legacy form.
- **Its home is on iOS 27 or later.** The services behind the modern form are an iOS 27 feature.

## Moving A Camera To The Modern Form

### What Replaces What

| In the legacy form                                                          | In the modern form                                                                                                                                                                                                                                                         |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `delegate.prepareStream` and `handleStreamRequest`                          | `cameraCapabilities.streaming.delegate.tierDemandStarted`. The library owns the sessions, ports, keys and SRTP.                                                                                                                                                            |
| `delegate.handleSnapshotRequest(request, callback)`                         | `cameraCapabilities.snapshot(request, signal)`, which answers a promise.                                                                                                                                                                                                   |
| `streamingOptions`, with its resolutions, codecs and crypto suites          | `cameraCapabilities.videoSensors`, each with its `tiers` and `audio`.                                                                                                                                                                                                      |
| `cameraStreamCount`                                                         | `streaming.maxSessions`, 5 by default, and `webrtc.maxSessions`, 6 by default.                                                                                                                                                                                             |
| `recording.options` and `recording.delegate`                                | `cameraCapabilities.recording`, with `prebuffer` saying whether the recorded tiers are buffered and `shouldRecord`, or `false` to record nothing. Each tier's `use` says whether it's recorded, on every sensor. HAP-NodeJS builds every recording and uploads every clip. |
| `sensors.motion`, optional                                                  | `sensors.motion`, required of a camera that records unless it's a doorbell, since a hub starts a recording at motion.                                                                                                                                                      |
| Muting your own streams on `microphone-change` and `speaker-change`         | Nothing. The library applies mute itself.                                                                                                                                                                                                                                  |
| `controller.streamManagements` and `controller.recordingManagement.options` | Empty and `undefined`. A modern camera has no legacy stream or recording options to read.                                                                                                                                                                                  |

### State The Camera

A camera describes each of its video sensors once: its size, its tiers and its sound. Everything else the library fills in.

The new types, `TierStream` and `MultiTierStreamingDelegate` among them, come from `@homebridge/hap-nodejs` with `import type`. Homebridge doesn't re-export them. Values, such as `CameraSensorIntent`, are reached through `api.hap` as always.

```ts
const camera = new hap.CameraController({
  cameraCapabilities: {
    snapshot: async (request, signal): Promise<Buffer> => await device.snapshot(request, { signal }),
    streaming: { delegate },
    videoSensors: [{
      audio: { bitrate: 24 },
      dimensions: { height: 2160, width: 3840 },
      intent: hap.CameraSensorIntent.MAIN,
      tiers: [
        { bitrate: 4500, frameRate: 30, height: 2160, id: 1, quality: hap.CameraVideoQuality.HIGH, width: 3840 },
        { bitrate: 1700, frameRate: 30, height: 1080, id: 2, quality: hap.CameraVideoQuality.MEDIUM, width: 1920 },
        { bitrate: 180, frameRate: 15, height: 360, id: 3, quality: hap.CameraVideoQuality.LOW, width: 640 },
      ],
      uuid: hap.uuid.generate(device.mac),
    }],
  },
  sensors: { motion: true },
})
```

- **A sensor's `uuid`** must be a UUID and must stay the same across restarts. Derive it from something that identifies the device.
- **A tier** is one encoding of the sensor's picture: `id`, `width`, `height`, `frameRate`, `bitrate` in kbps and `quality`. Apple's guide asks for three, and its highest bitrates are 5000 kbps for 4K, 3000 for 2K, 1800 for 1080p, 800 for 720p and 190 for 360p and 240p. An Apple Watch viewing from away showed nothing where a camera's lowest tier stated 310 kbps, played the same stream stated at 180, and played lowest tiers stating 225 kbps or less: the stated number decided it, not the stream's bitrate. `peakBitrate` defaults to its size's maximum, or to the tier's `bitrate` when the tier is above it or its size isn't listed. Apple states that the gap between a tier's maximum and average bitrates should be 10% or less of the peak. A tier stated well under its size's maximum keeps a wider gap at that default, and a `peakBitrate` of your own closes it.
- **Each tier states its `use`**: `'view'` offers it to viewers and never records it, `'record'` records it and offers it to no viewer, and `'both'` does
  both. A tier that states none follows the camera: `'both'` on every sensor of a camera that records, and `'view'` where `recording` is `false`. A
  camera that states no use records every tier of every sensor and offers every tier to viewers. A sensor whose every tier states `'view'` is viewed and
  never recorded, as [A Camera Of More Than One Sensor](#a-camera-of-more-than-one-sensor) explains. A camera that records needs a tier to record on at
  least one sensor: the constructor refuses a camera whose every tier on every sensor states `'view'`, and a camera that records nothing states
  `recording: false`.
- **The recorded tiers** of a sensor are its tiers whose use is `'both'` or `'record'`, in the sensor's order, and a sensor with one is recorded. A hub's
  recording of that sensor is pulled from one of them alone, the **served tier**: the best tier the camera buffers, or the best tier it records where it
  buffers none, the best being the one with the most pixels and, between two of one size, the higher bitrate, whether or not a viewer is offered it.
  Nothing another recorded tier does declines, delays or ends a recording.
- **A sensor records no two tiers of one quality.** The constructor refuses a camera with a recorded sensor that would. For a sensor with two tiers of one
  quality, give the use `'view'` to a tier the camera need not record, or drop one.
- **A tier can be recorded and offered to no viewer**, such as a 4K tier recorded beside the tiers your viewers watch. A tier whose use is `'record'` is in
  no stream tier list, no Camera Capabilities entry and no view from away, and a view at home that names it is refused. It is recorded, served and uploaded
  as any recorded tier, and it takes no `keepRunning`: a `prebuffer` keeps it running. Where the camera buffers another tier, such a tier recorded on demand
  is a level of the clip and never the served tier. Where the sensor's `audio.source` is `'shared'` and it's the served tier, every view's sound comes from
  it, which runs it for each view while nothing else holds it, a view from away opening without waiting for its start, and a recording served from it on
  demand opens at once only while a view holds it for its sound. A plugin that can put sound in every tier's stream leaves `source` at `'tier'`. Give such a
  tier the quality High where no other recorded tier is High, since the Home app wasn't seen to choose a Highest level among several. No hub's recording
  from such a tier has been tested, as a hub's motion analysis of a low-quality tier hasn't.
- **A tier runs on demand or all the time, and the choice is yours.** By default the library asks for a tier's stream when its first viewer arrives and ends it when the last one leaves, and the stream runs only while someone is watching. Mark a tier `keepRunning: true` and the library keeps it running whenever streaming is allowed. A view of it then opens at once, from pictures the library already holds, at the cost of a stream that never stops. A tier a camera records buffered runs whenever recording is allowed, marked or not, and a tier it records on demand runs from a hub's open.
- **Start with tiers on demand.** Leave `keepRunning` off at first. See how quickly views open at home and from away, and only then decide whether any tier is worth keeping on all the time. A tier that never stops puts load on the camera or its controller and on the network around the clock, and on your processor too if you encode it yourself. Most cameras don't need that for every tier. Recording is the other thing that keeps a tier running: a camera that states a `prebuffer` keeps each tier it buffers running, as [Recording](#recording) explains.
- **The order of `videoSensors` matters.** On iOS 27.3 a controller shows every sensor and lets the viewer change between them. A
  hub's snapshot that names no sensor is of the first, and its recording that names none is of the first sensor the camera records.
- **The library copies your sensors and tiers.** Changing them afterwards changes nothing. Your delegate and your functions are kept as they are.

A mistake in the block throws a `TypeError` from the constructor, whose sentence names the sensor and, for most mistakes, the member or tier at fault. A sensor's `intent` and a tier's `quality` must each be a member of its set: a value outside it, or one a JavaScript caller leaves out, is refused the same way. Falling below one of Apple's minimums, such as fewer than three tiers, is only a debug event unless you set `strict: true`, which turns the first one into a throw.

### The New Sets Are Constant Objects

`CameraSensorIntent`, `CameraVideoQuality` and `CameraZoneApplicationMethod` aren't enums. Each is a plain object of names and numbers, with a type of the same name. You use one as you'd use an enum, `hap.CameraVideoQuality.HIGH` as a value and `CameraVideoQuality` as a type, and four things differ:

- **No name from a number.** `hap.CameraVideoQuality[2]` is `undefined`, where an enum answers `'HIGH'`. TypeScript refuses the lookup. Plain JavaScript reads `undefined` and says nothing.
- **Walking the set gives one direction.** `Object.values` lists the numbers alone and `Object.keys` the names alone, where a numeric enum lists both in each.
- **A computed number needs a member or a cast.** `const quality: CameraVideoQuality = n` compiles against an enum and is refused here.
- **Two sets with the same numbers aren't told apart.** Another set's member with the same number is accepted where one of these is expected. Between two enums the compiler refuses that.

One rarer case: a member used as a type is written `typeof hap.CameraSensorIntent.MAIN`.

This is the form every set of named constants takes from 2.4 on. A constant object is plain JavaScript, with nothing generated for it at build time, and its type is exactly the set of its values. The enums the library has already released stay enums through 2.x, because changing their kind would break the plugins that use them. The project intends to move them to this form in the next major version.

### Feed Each Tier

`tierDemandStarted` is called when a tier gains its first consumer, and the stream's `reason` says who asked: `'view'` when a viewer did, `'recording'` when a hub's recording did for a tier the camera records on demand, and `'keepRunning'` when nobody did and the library keeps the stream running. You start the tier's video, from an encoder or straight from the camera, and write its bytes to the stream you're handed.

```ts
const delegate: MultiTierStreamingDelegate = {
  tierDemandStarted: (stream: TierStream): void => {
    const encoder = stream.use(spawn('ffmpeg', argsFor(stream.tier)))

    encoder.on('error', (error: Error) => stream.fail(error.message))
    encoder.on('exit', (code, signal) => stream.fail(`The encoder ended with ${signal ?? `code ${code}`}.`))
    encoder.stdout.on('data', (chunk: Buffer) => stream.write(chunk))
  },
}
```

- **The stream is fragmented MP4**: an initialization segment, then fragments in the `default_base_moof` layout. The picture is the first video track, HEVC under `hvc1` or `hev1`. The sound is the first Opus track. From ffmpeg that's `-movflags empty_moov+default_base_moof` with `-frag_duration`. Fragments without `default_base_moof` fail the tier.
- **State when your pictures were taken, if your source knows.** A `prft` box in front of a fragment states when its first picture was taken, and a stream that states its times carries one in front of every fragment. From ffmpeg that's `-write_prft wallclock`. Don't use `-write_prft pts`: it states the stream's own times as a date in 1970, and every recording is dated there. State your times on every recorded tier or on none. The library keeps one clock for each run of your stream and dates every picture and sound on it. The first time your stream states sets the clock and the stream's own times carry it on. A later stated time that reads earlier corrects it at once, and one that reads later moves it by no more than 2 milliseconds for each second of video. A stream whose stated times agree with its own times is dated exactly as stated, and a fragment that states no time in a stream that has stated one is dated on that clock. A stream that carries no box keeps its clock the same way, by when each picture arrives, which is right for a live source. Keeping your stated times true is yours. The library reads a stated time against the computer's clock for one thing only: to tell an on-demand recording's lead-up from live video, as [Recording](#recording) explains. A stream stated behind the computer's clock holds its live video back from the viewers of an on-demand recording's start for up to 10 seconds, and then until its next keyframe.
- **Short fragments mean a short delay.** The library sends a fragment once its last byte arrives, which makes the fragment's length the delay a viewer sees. One frame per fragment is the shortest.
- **Register what you start.** `stream.use(value)` takes anything with `[Symbol.dispose]` or `[Symbol.asyncDispose]`, a child process among them, and `stream.defer(fn)` takes a function. The library releases every registration once, when the tier loses its last consumer, and whenever the camera goes out of service. You write no shutdown code.
- **A start may be asynchronous.** It's handed an abort `signal` as its second argument. Return a promise and hand that signal to what you await. A start that hasn't settled in 30 seconds is withdrawn. A rejection refuses the demand.
- **`stream.discontinuity()`** marks a restart of your source, at a reconnect. **`stream.fail(reason)`** ends the tier's stream and raises one problem.
  Every view and recording on the tier stays, and HAP-NodeJS asks you for the tier again.
- **Report an encoder that dies.** Fail the tier when your encoder exits, as the example does. An exit you report ends the tier's stream at once. The library also catches an encoder that stops writing without exiting: a stream that hands over no picture for 10 seconds, or no first picture within 30 seconds of your start settling, fails the tier as `stream.fail` does, whoever is on it. Sound alone doesn't count. The library raises one problem for that silence. A failure reported after the library has ended the stream does nothing, which makes the exit its own shutdown causes harmless. A signal that stops your process can reach your encoder too, and its exit can then come before the library has ended the stream: once your own stop has begun, don't fail the tier for an exit, as the example does.
- **A view outlasts its tier's stream.** A view at home or from away stays open when its tier's stream fails, when you refuse its start, and when a start
  doesn't settle in 30 seconds. HAP-NodeJS asks you for the tier again a second after the loss, and then at waits that double up to 30 seconds while the
  tier keeps failing before it hands over a keyframe. It asks once each time, however many views and recordings wait on the tier. The tier's next stream
  comes back in the same view, with no new session. A view at home's Start is answered Success as soon as the view joins its tier, whatever your start
  then does.
- **`stream.tier.sound`** says whether this tier's stream must carry sound. Read it at each start.
- **Stay within the tier's bitrates.** A heavier stream is accepted, never refused, but a view of it can start rough. Under `strict: true` a stream past
  twice its tier's peak raises a `stream-fault` problem as a view opens on it. The check reads a view's opening alone, which a tier whose use is
  `'record'` never has.

### ffmpeg Recipes

If ffmpeg produces a tier's stream, its arguments are three parts put together: what happens to the video, what happens to the sound, and an output part that never changes. Every part below was run with the ffmpeg that `ffmpeg-for-homebridge` ships, and its output read by the library's own stream reader.

**The output part** is the same for every tier:

```sh
-f mp4 -movflags empty_moov+default_base_moof -frag_duration 33333 -write_prft wallclock pipe:1
```

- **`-frag_duration` is the length of one frame in microseconds**: 33333 at 30 frames per second, 66666 at 15.
- **`-write_prft wallclock` states when each fragment is written**, which for a live camera is when its pictures were taken. Recordings are dated from it, as [Feed Each Tier](#feed-each-tier) explains. For older video a camera hands over as lead-up it's the wrong time: [Recording](#recording) says what to state instead.
- **Don't use `frag_every_frame` on a tier that carries sound.** ffmpeg then writes pairs of sound samples at one time, the first with no length, and the library fails the tier. `-frag_duration` gives the same one-frame delay without that.

**The video part** is one of two:

- **The camera gives HEVC.** Copy it: `-map 0:v:0 -c:v copy`. Nothing is encoded, and the keyframes are the camera's own. ffmpeg can't move them.
- **The camera gives anything else.** Encode it to HEVC:

```sh
-map 0:v:0 -c:v libx265 -preset ultrafast -tune zerolatency -forced-idr 1 -x265-params keyint=30:min-keyint=30:scenecut=0:log-level=error -b:v 768k -maxrate 800k -bufsize 800k
```

- **Set `keyint` and `min-keyint` to the tier's frame rate** for a keyframe every second, and the three rates from the tier's `bitrate` and `peakBitrate`.
- **For a smaller tier, scale after the `-map`**: `-vf fps=15,scale=640:360`.

**The sound part** is one of three:

- **No sound**: `-an`.
- **The camera gives Opus.** Copy it: `-map 0:a:0 -c:a copy`.
- **The camera gives anything else.** Encode it to Opus: `-map 0:a:0 -c:a libopus -application lowdelay -frame_duration 20 -ar 48000 -ac 1 -b:a 24000`. AAC copied through isn't read as sound. The library reads Opus alone.

Three whole commands, with `<your input>` standing for however you read your camera.

A camera that gives HEVC and Opus, both copied:

```sh
ffmpeg <your input> \
  -map 0:v:0 -c:v copy \
  -map 0:a:0 -c:a copy \
  -f mp4 -movflags empty_moov+default_base_moof -frag_duration 33333 -write_prft wallclock pipe:1
```

A camera that gives H.264 and AAC, encoded for a 1280 by 720 tier at 30 frames per second:

```sh
ffmpeg <your input> \
  -map 0:v:0 -c:v libx265 -preset ultrafast -tune zerolatency -forced-idr 1 \
  -x265-params keyint=30:min-keyint=30:scenecut=0:log-level=error -b:v 768k -maxrate 800k -bufsize 800k \
  -map 0:a:0 -c:a libopus -application lowdelay -frame_duration 20 -ar 48000 -ac 1 -b:a 24000 \
  -f mp4 -movflags empty_moov+default_base_moof -frag_duration 33333 -write_prft wallclock pipe:1
```

The same camera's 640 by 360 tier at 15 frames per second:

```sh
ffmpeg <your input> \
  -map 0:v:0 -vf fps=15,scale=640:360 -c:v libx265 -preset ultrafast -tune zerolatency -forced-idr 1 \
  -x265-params keyint=15:min-keyint=15:scenecut=0:log-level=error -b:v 180k -maxrate 190k -bufsize 190k \
  -map 0:a:0 -c:a libopus -application lowdelay -frame_duration 20 -ar 48000 -ac 1 -b:a 24000 \
  -f mp4 -movflags empty_moov+default_base_moof -frag_duration 66666 -write_prft wallclock pipe:1
```

- **Keyframes come from the encoder, or from the camera.** The encoded recipes ask for one every second. With copied video, set the interval on the camera itself.
- **A fragment can hold no picture, or two.** A source that counts time in milliseconds doesn't line up with `-frag_duration` exactly, and a tier with sound has fragments that hold sound alone. The library reads all of these.

### Sound And Talkback

- **Sound is Opus**, one channel in 20 millisecond packets unless you state otherwise. With `audio.source` left at `'tier'`, every tier's stream carries its own Opus track, but a tier whose use is `'record'` and that isn't the served tier needs none: nothing reads its sound. With `'shared'`, one tier carries the sound for the whole sensor, which saves encoding it several times.
- **The Microphone is always published.** The Speaker is published exactly when your delegate has a `talkbackStarted` method. Give a camera that method only if it has a speaker.
- **`talkbackStarted(talker)`** is called once for each talker in a view, and answers a sink with a `write(packet)` method. Each packet is a plain RTP packet carrying Opus. From away a packet can hold 40 milliseconds where one at home holds 20, and packets can arrive in clumps: read each packet's length from the packet and pace by its timestamp. Answer `undefined` to decline that talker. The call must answer at once: a promise is treated as a decline.

```ts
if (device.hasSpeaker) {
  delegate.talkbackStarted = (talker: Talker): TalkbackSink => talker.use(new TalkbackDecoder(talker.sensorUUID))
}
```

- **A browser talks through the same call.** A web page that shows a view from away on an accessory published in insecure mode can send its user's voice, which reaches `talkbackStarted` as one talker for the whole view: the call comes at the view's first packet that says voice, and the talker lasts until the view ends.

- **Mute is the library's job.** A muted Microphone sends no live sound and a muted Speaker gets no talkback, without any code of yours.

### Snapshots

`snapshot(request, signal)` answers a promise of a JPEG at the size asked. The library refuses a snapshot itself, without calling you, while the user has the camera switched off or the camera is out of service, and for a size no picture has. It tells you of each one through the `snapshot-refused` event, with its `cause` and the request's `reason`. The `signal` aborts at 25 seconds, when whoever asked has gone, and when the camera is removed.

The request's `sensorUUID` is the sensor the hub asked for, and the first sensor where the hub names none or one the camera doesn't list. It carries
`keyframe` when a running tier of that sensor has one that isn't a recording's lead-up: an MP4 holding a single HEVC picture, with its `age`. Decoding it
is often faster than asking the camera for a picture.

### Recording

In the modern form you build no recording and no clip. The library holds each tier the camera records, hands a hub what it asks for from the served tier, and uploads the clip when the hub says to keep it, with every recorded tier in it. Each tier's `use` says whether it's recorded, and `prebuffer` with each tier's `recordOnDemand` says only how their streams are supplied.

- **`prebuffer`** says whether the camera buffers the tiers it records. `true` buffers them at 5000 milliseconds, and a whole number from 1 to 30000 buffers
  them at that many. Left out, `false` or 0, the camera records every tier on demand. A `recording` left out, or given as `{}`, records every tier on demand.
- **A recorded tier that states `recordOnDemand: true` is recorded on demand** whatever the `prebuffer`. `recordOnDemand: false`, or leaving it out, has the
  tier follow the camera. A recorded tier is buffered where the camera states a prebuffer and the tier isn't recorded on demand, and is on demand otherwise.
  A camera that states a prebuffer and records every tier on demand records on demand. A tier whose use is `'view'` takes no `recordOnDemand`.
- **The default costs a stream for every tier of every sensor.** A buffered tier's stream runs while the user allows recording, on each sensor the camera
  records. A tier on demand has its stream started at each recording of its sensor, and where the served tier is on demand that start falls inside the time
  a hub waits for the recording's first picture. To record less, give the use `'view'` to a tier the camera need not record, or to every tier of a sensor
  it need not record.
- **`recording: false`** records nothing. The camera publishes none of the recording services, Camera Recording Management, Camera Operating Mode, Data Stream
  Transport Management, Camera Buffer Management, Camera Key Management and Camera Client Certificate Management, and everything else as a camera that records
  does: Camera Capabilities, Camera Global Operating Mode, each sensor's stream services and its motion zones where you give them, the sensors, the Microphone
  and, where your delegate takes talkback, the Speaker. It holds only the tiers marked `keepRunning`, views every tier whose use is `'both'`, uses a tier whose
  use is `'record'` for nothing, telling of it with a `tier-unused` debug event, and needs no motion sensor. At its start it clears the upload credentials a hub
  gave it, as a camera in the legacy form does. In testing, a camera without the recording services paired, its views at home played, and the Home app showed it
  with no recording settings. A view from away did not open: no home hub asked the camera for one, and the Home app showed No Response.
- **Make a change of `recording` between `false` and recording at the camera's next start**, not through
  [Changing A Camera While It Runs](#changing-a-camera-while-it-runs). The library removes or adds the recording services and tells HomeKit the
  configuration changed. A camera that records again starts with recording off until a hub turns it on. In testing, the hubs took up recording services
  added to a paired camera, but the Home app may not show its recording options until the camera is removed and added again.
- **A buffered tier** is kept running while the user allows recording and holds its recent video, and each recording reaches back the prebuffer before the event.
- **A tier on demand** is for a camera that can't keep a stream open, such as a battery or a cloud camera. The library asks for its stream when a hub opens a
  recording, the served tier's first where it's one of them and then the others in the order the sensor lists them, and keeps each while a recording is open
  or motion is detected. A tier that's already running, for a viewer or under `keepRunning`, needs no start: where it's the served tier the recording opens on
  it at once, and otherwise it joins from a keyframe it holds or its next one.
- **The served tier is the one a recording is pulled from**: the best tier the camera buffers, or the best tier where every tier it records is on demand. A camera
  that buffers a tier always serves from one, and each of its recordings opens at once on the buffered video. Where every tier is on demand, each recording opens at
  the served tier's first decodable keyframe and carries the lead-up your stream brings, if it brings any.
- **The buffered tier decides what a hub sees.** A hub analyzes the tier it pulls, and the clip's sound comes from that tier's stream. Buffer the tier you want for
  both. A hub's motion analysis of a low-quality tier hasn't been tested.
- **A camera that keeps its own recent video can hand it over as lead-up.** Write lead-up only when `stream.reason` reads `'recording'`. State when each
  fragment's pictures were taken in its `prft` box, which ffmpeg's `-write_prft wallclock` doesn't do for older video, because it states the moment each
  fragment is written. Every fragment of the lead-up states its time, and a sound in a fragment that states no time is kept from viewers until the first
  live picture if it's handed over within 10 seconds of the stream's first bytes. A recording takes no sound from a fragment before the one that brings
  the stream's first keyframe, nor any sound timed before that keyframe. Write the lead-up and the live video as one stream whose decode
  times rise from one into the other with no step past a second. Hand the whole lead-up over within 10 seconds of the stream's first bytes. A recording
  that opens on a tier that's already running takes no lead-up. When the library asks for your stream again inside an open recording, hand over only
  video newer than what you already wrote, because lead-up handed over a second time is recorded a second time and shows in the clip as a repeat.
  Lead-up written at any other start is shown to that start's viewers.
- **A camera whose served tier is on demand has about 11 seconds from a hub's open to that tier's first picture**, as [HomeKit Cameras in iOS 27](HKSV3Protocol.md)
  explains. A start that can't bring its first picture in that time should fail rather than stay pending, because the library asks for the stream again a second after
  a failed start, and holds a start that hasn't settled for 30 seconds without asking for anything new. The library gives up a recording still waiting for its first
  keyframe 30 seconds after the hub's request, and a hub gives up sooner.
- **Each recording is dated by when its video was taken**, on its stream's clock: the times your stream states, or without them the earliest its pictures arrived against their place in the stream. Its clip stands there in the Home app's timeline with its lead-up, a buffered served tier's prebuffer or the lead-up a stream on demand brings, however long the upload takes.
- **`shouldRecord(start)`** lets you decline a recording, or end one. It's asked once for each open a hub makes, and answers `true`, `false` or an
  `AbortSignal` on the spot. It's asked before any tier on demand has its stream started, and a declined recording wakes none of them. A signal records
  the recording until it aborts, and one that has aborted already declines it as `false` does. A signal that has aborted declines every later open it
  answers, with no problem raised: answer the signal of your own event to end the recording and decline the hub's next open with one answer, or a new
  signal at each open, `shouldRecord: () => (current = new AbortController()).signal`, to end one recording and still record the next.
- **Ending a recording departs from HAP**, which has the accessory keep recording for as long as the hub's data stream session is active. A hub keeps the
  whole recording, its last seconds included, and finalizes the clip about 15 seconds after the end. It doesn't take the end as the end of its event: in
  testing it asked for another recording about 20 seconds after the end while motion stayed raised, once, which a signal that has aborted declines, and
  asked for none where motion was cleared with the end. New motion after an end waits on the hub too. In testing a hub asked for its next recording about
  20 seconds after an end, wherever in those seconds the new motion began, and nothing HAP-NodeJS did after the last fragment brought it forward.
  HAP-NodeJS closes the ended recording's stream itself 12 seconds after the end where the hub hasn't, and that wait isn't what holds the next recording
  back. That recording reaches back only as far as its lead-up, which leaves the start of the new motion unrecorded. End a recording when your event is
  over, not between two parts of it. A tier on demand stays held for as long as motion reads raised. Clear motion with the end:

  ```ts
  // Each recording a hub opens during your event records until the event is over, and one it opens after is declined.
  const recording = { prebuffer: true, shouldRecord: (): AbortSignal => event.signal }

  // Your event is over: the open recording ends, and you clear the motion that raised it.
  event.abort()
  camera.updateMotionDetected(false)
  ```

- **Record Audio turned off takes effect at once.** Turned off during a recording, it ends that recording's sound in every segment written from then on, even where it's turned on again. Turned on, it takes effect at the next recording. A recording on demand still waiting for its first picture takes the setting as it reads then.
- **Every recorded tier's stream is uploaded.** Each has to be what Apple's guide accepts: HEVC at up to 3840 by 2160 and 24 or 30 frames per second, with Opus
  audio. The guide asks for recorded sound captured at 16 or 24 kHz. Opus counts time at 48 kHz whatever rate the sound was captured at, and that's what the
  library advertises. Keep each stream within the guide's bitrates. Apple's service refuses a segment that's too large, and in testing the cap was 10 MB. The
  library cuts segments at keyframes to stay under that, and can only do it if the stream has keyframes often enough.
- **Each recorded tier is a video track of the clip**, named by its tier's quality: Highest, High, Medium and Low become `highest`, `high`, `mid` and `low`. The
  served tier's track is listed first, then each other recorded tier's, a **level**, from Highest to Low, then the sound, which comes from the served tier's
  stream. A camera that records its Medium tier alone uploads `mid` alone. The tracks upload side by side, each sending its own objects in order. The clip's
  playlist states each video track's size and codec, and its average and peak bitrates as the tier states them, with the sound's bitrate added where the clip
  has sound.
- **A level begins at its first keyframe taken at or after the served tier's first picture**, by the time each was taken. Its keyframes don't need to line up
  with the served tier's: a level cuts its own segments as the served tier cuts its own, each ending at its first keyframe 4 seconds or more after the one
  it opened on, or sooner where it would grow too long or too large. A level's track holds its picture alone.
- **A clip carries each level that's running when its upload starts.** A level that hasn't begun by then joins a later clip, and a recording never waits for a
  level. A tier on demand, started at a hub's open, is in that recording's first clip where its stream brings a keyframe before the hub asks for the clip,
  which in testing a hub did 3.2 and 4.1 seconds after its open. A clip whose best track begins after a lower one plays, though the move up to the best
  track isn't always smooth.
- **A level can end early.** Its stream failing or restarting, a new description of its stream, a restart of the served tier's stream, the level falling more
  than 30 seconds of video behind the served tier, or the library losing its place in that tier's buffer each end the level for the rest of that clip: its
  playlist lists what it sent, and any gap, and the other tracks go on. A level that a failure, a restart, a new description or falling behind ended begins
  again at its stream's next keyframe, for one that fell behind its next within 30 seconds of the served tier, and a clip that starts after that carries it.
  One whose place in its buffer was lost, or whose own reading failed, stays ended for the rest of the recording.
- **A clip can lose a segment and go on.** The library keeps a camera's recorded video for its clips up to a ceiling of 100 MB, and past it lets the oldest
  go and raises `store-full`. A segment it let go before it was sent, the served tier's, a level's or the sound's, is listed in its track's playlist as a gap,
  and the clip goes on. A segment already on its way when the video is let go is sent whole.
- **Nothing a level does declines, delays or ends a recording.** A level's trouble is told by the problem its cause raises, naming its tier: `tier-failed`,
  `tier-stalled` or `stream-failed` for its stream, `buffer-trimmed` for its buffer, and `library-failure` for a fault of the library's own reading. Each level
  that ends while its recording goes on also writes a `level-ended` debug event under `HAP-NodeJS:Camera:BufferRecorder`, naming its tier and its cause. A
  level's segment the library lets go before any clip can carry it writes `level-fragment-dropped` under `HAP-NodeJS:Camera:ServedRecording`. A level a clip
  ends before its run's last segment writes `clip-level-ended` under `HAP-NodeJS:Camera:CMAFRecording`, a level's segment a clip leaves out where it
  starts or resumes writes `clip-level-fragment-passed` there, and a recorded tier whose level wasn't running when a clip's tracks were made writes
  `clip-level-absent` there, each naming its tier.
- **`stream.tier.use`** reads `'both'` on a tier the camera records and offers, `'record'` on a tier it records alone and `'view'` on every other, and
  `stream.tier.recordOnDemand` reads true on a tier it records on demand.
- **`recording-started` and `recording-ended`** tell you of each recording, each carrying the recording's `sensorUUID` and `tierIds`, the ids of the tiers it
  records in the order the sensor lists them. `shouldRecord` is handed the same start. `recording-ended` carries how it ended, `'aborted'` where your
  signal ended it, and, where a hub closed it, the hub's reason. Every listener hears a recording's start before its end: an end made inside a
  `recording-started` listener, a stop among them, is told once that event has reached every listener. Removing the controller there is the exception, its
  end told at once, before the controller drops its listeners.
- **A hub's close with the reason TIMEOUT** of a recording still open also raises a `recording-timed-out` problem of its own, naming the served tier.

#### A Camera Of More Than One Sensor

A camera that lists more than one video sensor records each one that has a tier to record, each under a recording of its own.

- **Every sensor is recorded by default.** On iOS 27.3 a hub opens a recording of each sensor at every motion, milliseconds apart, whichever sensor saw it.
  Each is served from that sensor's own tiers, and each one a hub keeps is uploaded as a clip of its own, which names its sensor. In testing, a hub kept
  both clips of one event, and the Home app played the event with both lenses.
- **To leave a sensor out, give each of its tiers the use `'view'`.** The sensor is viewed and never recorded, and the Home app shows "No Recording" on that
  lens. Here the second sensor is viewed alone:

  ```ts
  const camera = new hap.CameraController({
    cameraCapabilities: {
      recording: { prebuffer: true },
      snapshot,
      streaming: { delegate },
      videoSensors: [
        {
          audio: { bitrate: 24 },
          dimensions: { height: 2160, width: 3840 },
          intent: hap.CameraSensorIntent.MAIN,
          tiers: mainTiers,
          uuid: hap.uuid.generate(device.mac),
        },
        {
          audio: { bitrate: 24 },
          dimensions: { height: 1080, width: 1920 },
          intent: hap.CameraSensorIntent.PACKAGE,
          tiers: [
            { bitrate: 1700, frameRate: 30, height: 1080, id: 1, quality: hap.CameraVideoQuality.HIGH, use: 'view', width: 1920 },
            { bitrate: 768, frameRate: 30, height: 720, id: 2, quality: hap.CameraVideoQuality.MEDIUM, use: 'view', width: 1280 },
            { bitrate: 180, frameRate: 15, height: 360, id: 3, quality: hap.CameraVideoQuality.LOW, use: 'view', width: 640 },
          ],
          uuid: hap.uuid.generate(`${device.mac}:package`),
        },
      ],
    },
    sensors: { motion: true },
  })
  ```

- **One lens can be buffered and another recorded on demand.** `prebuffer` is the camera's, and `recordOnDemand: true` on every recorded tier of a sensor
  records that sensor on demand while the camera buffers the others.
- **A buffered tier's stream runs on every sensor the camera records**, for as long as the user allows recording, and not at motion alone. A camera of two
  recorded sensors buffering one tier of each runs two streams all the time recording is allowed.
- **Two tiers of one quality are refused within each recorded sensor.** A second sensor holding two tiers of one quality is refused once it's recorded. Give
  one of them the use `'view'`, or leave the sensor out.
- **A shared sound is its own sensor's.** Where a recorded sensor's `audio.source` is `'shared'`, put its sound in the stream whose `stream.tier.sound`
  reads true, its own served tier, and each sensor's clip carries its own sensor's sound.
- **`shouldRecord` is asked at each sensor's open**, milliseconds apart, each start naming its sensor. One signal answered for several opens ends each of
  them when it aborts. To end one sensor's recording and leave another's running, keep a signal of your own for each `sensorUUID`, which a start states in
  lowercase:

  ```ts
  // Each sensor's event, by its UUID in lowercase: aborting one ends that sensor's recording alone.
  // An aborted signal also declines that sensor's later recordings, until a new AbortController takes its place.
  const events = new Map(sensorUUIDs.map(sensorUUID => [sensorUUID, new AbortController()]))
  const recording = { prebuffer: true, shouldRecord: ({ sensorUUID }: CameraRecordingStart): AbortSignal | boolean => events.get(sensorUUID)?.signal ?? true }
  ```

- **A recording is told apart by its `sensorUUID` and its `streamId` together.** `recording-started` and `recording-ended` are told for each sensor's
  recording, and two recordings open at once can carry one stream ID.

### Motion

- **Report motion with `camera.updateMotionDetected(detected, sensorUUIDs)`.** The second argument says which sensors saw it, and may be left out.
- **The user's Motion Enabled setting is honored for you.** While it's off, motion you report is held back: it's never stored and never sent to a hub. Clearing motion always goes through, and the library clears any standing motion itself when the setting turns off.
- **Motion zones are opt-in.** Give a sensor a `motionZones(zones, reason, signal)` function and the library publishes that sensor's zones service. You're handed the zones a user draws, and handed them again when the camera restores its saved state and when it's reset. Apply them to your own detection: Apple states that motion is reported only inside the zones, and the library reports whatever motion you hand it.
- **The camera owns the sensor links on its recording service.** At every start the library links the motion and occupancy sensors you state in `sensors` and unlinks any other motion or occupancy sensor from the recording service, one you linked by hand among them. A sensor of your own stays on your accessory once unlinked. If a motion sensor should start recordings, state it in `sensors`.

### Tell The Library When The Camera Goes Away

`camera.updateSourceState(state)` tells the library what your source is doing.

- **`'away'`**: the camera is unreachable. Every view and recording ends, and requests are refused without calling you.
- **`'recovering'`**: you're reconnecting. Every running tier is held for up to 30 seconds from your call, whoever is on it, and the tiers the library holds, the recorded tiers while they're held and each `keepRunning` tier, report no stall meanwhile. The tier's next picture ends the wait, and a tier that hands over none by then fails.
- **`'available'`**: the camera is back.

### Hear From The Library

- **Events** on the controller: `operating-mode-change`, `streaming-enabled-change`, `recording-started`, `recording-ended`, `live-view-started`, `live-view-ended`, `live-view-loss`, `live-view-bitrate-request`, `live-view-tier-change` and `snapshot-refused`, beside the two mute events. `operating-mode-change` carries each of the user's camera settings as it changes, with the field, its value and why it changed, and it's the event to read the camera's whole state at, typed `OperatingModeState`. `live-view-ended` carries what the view sent, from away also on each tier, and, at home, what its viewer reported back, its losses among them. `live-view-loss` tells of each rise in those losses at home as it's reported, `live-view-bitrate-request` of each new highest bitrate a viewer at home asks for, and `live-view-tier-change` of each move of a view from away to another tier. A view from away reports no losses: the home hub relays it, and its reports count no packet received. A listener that throws is reported and doesn't stop the next.
- **The status light is yours.** Camera Operating Mode Indicator is the user's switch for the camera's status light. The library keeps it and reports it on `operating-mode-change` as `operatingModeIndicator`, and lights nothing itself: drive your camera's light from it.
- **Night Vision, Third Party Camera Active and Manually Disabled are yours to add.** Add each your camera has to its Camera Global Operating Mode service, which `accessory.getService(hap.Service.CameraGlobalOperatingMode)` answers once the controller is configured, and the library binds it as you add it and reports it on `operating-mode-change` as `nightVision`, `thirdPartyCameraActive` or `manuallyDisabled`. Manually Disabled can go on the Camera Capabilities service as well. While it's set, nothing streams or records, and a hub can switch it with a timed write.
- **Add first, then set.** Give one of these characteristics its value after you add it to a service. As you add it, the library gives it the value the camera already holds for that setting, a saved one or the one another service shows, and where it holds one, a value you set before the add is lost. A value you set after the add is kept and shown on every service that carries the setting.
- **Problems.** `hap.onCameraProblem(accessoryUUID, listener)` hands you every problem a camera raises, each with a `kind`, a `level` and a `sentence`: a failed tier, a stalled stream, a failed upload, and a failure in your own code among them. It answers a disposable. A `stream-failed`, `recording-declined` or `recording-timed-out` problem also carries a `cause` you can branch on once you've narrowed it by `kind`, while the `sentence` stays words for a person to read. While nothing is subscribed, the library prints each problem itself. Subscribe, and you decide how they're logged. Subscribe before you configure the controller, or you'll miss a problem raised while the camera restores its saved state.
- **Debug output** is under names that begin `HAP-NodeJS:Camera:`, plus `HAP-NodeJS:RecordingProvisioning` and `HAP-NodeJS:HKSV`, read from `DEBUG` when the library loads.

One caution. `HAP-NodeJS:Camera:WebRTC:werift` turns on the WebRTC stack's own output, which carries network addresses and session keys. It's off unless you name it exactly, and it shouldn't be pasted into a public issue.

The accessory's own debug lines print `<redacted>` for the camera's key material, including Setup Endpoints, and print other TLV8 values by size.

## Changing A Camera While It Runs

A camera's options are read when you construct it, and nothing reads them again while it runs. When the device behind it changes its video sizes, or gains a
speaker or a motion sensor, build the camera again with the code that built it at startup, and hand the accessory both:

```ts
const replacement = this.buildCamera()

this.accessory.replaceController(this.camera, replacement)
this.camera = replacement
this.api.updatePlatformAccessories([this.accessory])
```

The replacement takes the running camera's place as a restart would give it, without the restart, for a camera in either form.

- **Build the replacement first, completely.** If its constructor throws, the running camera is untouched.
- **Attach its listeners before the call, and state its source away if the device can't be reached.** The replacement hears the user's saved settings during the
  call, and the streams the library keeps running start during it.
- **After the call, let go of the old camera and have Homebridge save the accessory.** The old camera's listeners are gone, and nothing you call on it reaches HomeKit.
- **What can change**: the tiers, with each tier's `use`, `recordOnDemand` and `keepRunning`, the `prebuffer`, the sound, the motion and occupancy sensors, the
  Speaker, your functions and your delegate, and for a camera in the legacy form its streaming and recording options. A camera can become a doorbell, and a
  doorbell a camera.
- **What stays**: the pairing, every service the camera still has, with the user's automations on it, the user's camera settings, the motion zones, and what a
  hub gave the camera to upload its clips. A camera in the modern form keeps its mutes, the Speaker's for as long as it has a Speaker.
- **What ends**: every open view, the open recording, which a camera in the modern form reports as `cancelled`, every clip still uploading, and every running
  stream, which starts again when something needs it. Microphone and Speaker volume return to 100, and a camera in the legacy form is unmuted. In
  testing, a view at home came back by itself after about 30 seconds, and one from away after about 37. Where the new camera adds or removes a service, such as
  the Speaker, a view at home went black and stayed black until it was opened again.
- **Call it when your device's change reaches you**, not from inside a function the library calls, such as `tierDemandStarted` or `shouldRecord`. It throws
  while the library is setting up, removing or resetting a controller on that accessory, or publishing it. Call it on a later turn there, with `setImmediate`.
- **Take your own service away first** where the replacement would add one of the same type: your own motion sensor, say, when the new camera states
  `sensors: { motion: true }` and the running one didn't. Remove yours, or hand it to the replacement. The call throws otherwise, and the running camera keeps
  running.
- **Leave these to a restart**: the camera's form, a video sensor added or removed, and `recording` switched between `false` and recording. The library doesn't
  refuse them. In testing, even at a restart the Home app didn't show the recording options a paired camera gained, and one camera whose form changed went
  without its upload credential until it was started again.
- **Check that the method is there.** An older Homebridge doesn't have `replaceController` on its accessories. Where it's missing, make the change at the next start.

## A Plugin That Serves Both Forms

Most plugins will serve both: the modern form where a camera and the user's home can take it, and the legacy form everywhere else. That's one branch, at the point you construct the controller.

```ts
const controller = wantsModernForm(device)
  ? new hap.CameraController({ cameraCapabilities: capabilitiesFor(device), sensors: { motion: true } })
  : new hap.CameraController(legacyOptionsFor(device))
```

- **Check the library before you take the branch.** Homebridge pins HAP-NodeJS at one version, and your plugin will run on libraries with and without the modern form. Read the version from `api.hap.HAPLibraryVersion()` and take the modern form only at the first version that carries it, 2.4.0 or the beta you're testing against.
- **Fall back if the constructor throws.** Wrap the modern construction, and on a throw build the legacy camera instead. A mistake the constructor catches then never takes a user's cameras away.
- **Say so when the modern form is in use.** Users look for that line to see whether it worked.
- **To change a camera's form, construct it in the other form at the next start.** The library adds and removes the services to match and tells HomeKit the configuration changed. Its other options can change while it runs, through [Changing A Camera While It Runs](#changing-a-camera-while-it-runs).
- **A camera changed from the modern form to the legacy form keeps its Camera Capabilities service until its controllers have read it, listing no video sensors.**
  HAP-NodeJS then removes it, ten seconds after the last time a paired controller read the accessory's database. Every other service of the modern form leaves
  at the change. In testing on iOS 27.3, Apple's devices went on asking for such a camera's video sensor and refused each live view. A hub let go of the sensor
  once the camera stated it had none, and the other devices followed once that service was gone. Where a home's hub couldn't reach the camera in that time, the
  camera needs to be put in the modern form and back once. A Home app that was open before HAP-NodeJS removed the service may need to be quit and opened again.
  A change of form goes through a start, never a removal of the controller and a configure of another. HAP-NodeJS keeps the service for a camera Homebridge
  restores from its cache, and for a camera built anew whose controller is configured on an accessory that's on its server when that server publishes: an
  external accessory, and a camera of an accessory plugin or a static platform. A platform camera registered anew after its bridge published, as every one on a
  child bridge is, needs to be put in the modern form and back once, after which Homebridge restores it from its cache. An external accessory is built anew at
  every start: configure its camera's controller before you publish it, because one configured after its publish never keeps the service.
- **A modern camera run on a library before 2.4 is half-working until the library moves forward again.** Nothing crashes and no setting is reset, but the older library lists the camera's new services with no code behind them: motion can read inactive, snapshots can go unanswered and a live view can fail to start. Going forward to 2.4 again restores it, and a camera that never used the modern form isn't affected.

[homebridge-unifi-protect](https://github.com/hjdhjd/homebridge-unifi-protect) serves both forms this way, and is a working example to read.

## A Checklist

- Node.js is 22.20 or a later 22, or 24, or 26.
- Your plugin compiles against 2.4.
- For each camera you move: it produces HEVC and Opus, it states its sensors and tiers, its delegate feeds fragmented MP4, it has a motion sensor if it records, unless it's a doorbell, and it answers snapshots through the new function.
- Your plugin checks the library's version, falls back to the legacy form on a throw, and logs when the modern form is in use.
- Where a device can change while your plugin runs, your plugin builds the camera again and calls `replaceController` where the accessory has it.
