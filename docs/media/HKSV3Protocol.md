# HomeKit Cameras in iOS 27: HKSV3 Recording and the New Live Views

By [HJD](https://github.com/hjdhjd)

## Part 1: The Story

### What This Document Is, And Who It's For

With iOS 27, Apple changed how HomeKit cameras stream and record. Apple also did something unusual and welcome: it published the _HomeKit Secure Video Open Source Compatibility Guide_, which describes the new camera services and the layout of every field in them.

What the guide doesn't tell you is how the pieces behave once a real home hub is on the other end. Which request comes first? What does a hub do when it sees motion? What makes it keep a recording, and what makes it quietly walk away? Those answers decide whether a camera works or doesn't, and this document is my attempt to write them down.

There are two parts:

- **Part 1** is the story. If you want to understand what's going on between your camera, your home hub and iCloud, and you'd rather not read a field table to get there, this part is for you.
- **Part 2** is the specification. It's written for people building a camera, a plugin or a library: every exchange, field, size and status code, each with a short note on how I know it.

Everything here is implemented in [HAP-NodeJS](https://github.com/homebridge/HAP-NodeJS), the library behind [Homebridge](https://homebridge.io). This is not an Apple document, and nothing in it speaks for Apple.

### What Changed With iOS 27

Three things changed, and each one moves work from the home hub to the camera.

- **Live video now comes in tiers.** A camera describes the streams it can offer, from a small one to a large one, in HEVC with Opus audio. Whoever is watching asks for the tier that suits its screen and its connection, instead of the camera guessing.
- **Watching from away now uses WebRTC.** When you open a camera from outside your home, the camera makes its own connection out to a relay Apple runs, and your phone picks up the video there. The camera sends every tier at once and the viewer chooses among them...which is why a view from away can change quality without stopping.
- **The camera uploads its own recordings.** This is the big one. The home hub still watches the video and decides what's worth keeping, but it no longer carries the recording to iCloud. The camera does that itself, encrypted, with credentials the hub hands it.

Apple's guide doesn't give these features a name. Apple's own name for them is **HKSV3**, and it shows on the wire: the keys that protect a recording are addressed with the prefix `hksv3:`.

There's more in the guide than those three things. A camera can describe more than one lens, for instance. On iOS 27.3 the Home app shows each lens of such a camera, one at a time, and a hub asks to record each. I'll leave the rest of that for Part 2.

### The Big Picture

Here's who talks to whom.

```mermaid
flowchart LR
  subgraph Home["Your home network"]
    Camera["Camera"]
    Hub["Home hub<br>(Apple TV or HomePod)"]
    Near["iPhone, iPad or Mac<br>at home"]
  end
  Relay["Apple's relay"]
  Far["iPhone, iPad or Mac<br>away from home"]
  Cloud["iCloud<br>(your recordings)"]

  Hub -- "settings, credentials,<br>recording commands" --> Camera
  Camera -- "video for analysis" --> Hub
  Camera -- "live view (SRTP)" --> Near
  Camera -- "live view (WebRTC),<br>every frame sealed" --> Relay
  Relay --> Far
  Camera -- "encrypted clips (HTTPS)" --> Cloud
```

The home hub is still the brain. It holds the long-lived connection to the camera, it writes the camera's settings, and it decides what gets recorded. What's new is how much the camera now does for itself: it sends live video straight to a viewer at home, it reaches out to Apple's relay for a viewer who's away, and it delivers its own recordings to iCloud.

### How A Recording Gets From A Camera To iCloud

It starts long before anything moves in front of the camera.

**First, the hub gives the camera what it needs to upload.** Within seconds of you turning on recording, a home hub asks the camera to create a key pair and a certificate request. The hub answers with three things: a certificate that proves who the camera is, good for 60 days; a 32-byte secret called the Camera Key; and a web address in iCloud called the publishing point, which is where this camera's recordings go. When the certificate is close to running out, the camera raises its hand and the hub hands it a fresh set of all three.

**Then, something moves.** The camera reports motion, and a hub connects within about 150 milliseconds and asks for video. The camera sends it in short pieces called fragments...four seconds each in my testing...beginning a few seconds _before_ the motion. That way the hub sees what led up to it. Think of it as a DVR that's always holding the last few seconds, just in case.

**The hub watches, and gives a verdict on every fragment.** For each one it tells the camera either "should record" or "should not record". This is the hub doing what Apple's home hubs have always done for HomeKit Secure Video: deciding, by what you've asked it to record, whether there's a person, an animal, a vehicle or a package worth your attention. If every fragment comes back "should not record", that's the end of it, and nothing is kept.

**When the hub sees something worth keeping, it tells the camera to start uploading.** The command names a moment in time, usually the start of the fragment just before the interesting one. From there the camera sends the recording to its publishing point as an ordinary HTTP Live Streaming clip: a playlist, then the video and audio in pieces, then a closing playlist. Every piece of video and audio is encrypted before it leaves, under a key derived from the Camera Key. iCloud stores it without being able to read it.

**When the hub loses interest, it tells the camera to stop and finish the clip.** The camera sends the closing playlist, and a moment later the clip is in your Home app's timeline. If the action just keeps going, the recording is cut into clips of five minutes each, and it carries on in the next.

Two things about this surprised me, and both are worth knowing.

- **A recording only exists if the camera uploads it.** The hub watching the video is not enough. In every test where the upload failed, no clip ever appeared in the Home app, no matter what the hub had decided.
- **Once a clip is uploaded, it doesn't need the camera anymore.** A recorded clip plays while the camera is switched off. It keeps playing after the hub has replaced the camera's key, too, because each clip says which key it was sealed under.

### How A Live View Works

A live view takes one of two paths, depending on where you are.

**At home, your device talks straight to the camera.** It reads what the camera offers, tells the camera where to send the video and which keys to protect it with, and asks for a tier. The video and audio then flow directly between the two over encrypted RTP, with nothing in between. If the camera has a speaker, the Home app shows a talk button, and your voice travels back to the camera the same way.

**Away from home, a hub sets things up and then gets out of the way.** The hub asks the camera for an offer. The camera answers with a description of everything it will send, one video stream for each tier plus audio, along with a key. The other end of that connection turns out to be a relay Apple runs, not the hub and not your phone. Once the connection is up, the camera sends all of its tiers at once, and every frame is sealed with that key before it's sent. Your phone picks a tier and can change its mind at any moment. Talking back works here as well: your voice arrives at the camera sealed the same way.

In both cases the viewer will occasionally ask the camera for a keyframe, which is a complete picture it can start decoding from. It asks when a view begins, and again whenever it loses part of the picture. How quickly a camera answers that request is most of what makes a live view feel instant or sluggish, and Part 2 spends real time on it.

### How I Figured This Out

Apple's guide is the foundation for everything here, and I'm grateful for it. Where the guide states something, I take it as given and say so.

Apple has also indicated how parts of the recording upload are meant to work, beyond what its guide states, and those points are folded into Part 2. Each is marked **Apple has indicated**, which keeps it apart from what the guide states and from what I observed myself. Where one asks for more than the hubs or the service insisted on in my tests, you'll find both: what was accepted, and what Apple asks for. When the two differ, build to what Apple asks for.

Everything else comes from testing against real home hubs running iOS 27, in my own home. I built a test camera whose every behavior could be changed one piece at a time, and then changed one piece at a time...a lot of times. When a hub accepted something, I wrote down what it accepted. When it refused something, I wrote down exactly how, because a refusal often teaches more than a success does. One malformed offer for a view from away was turned down 185 times out of 185, which settles the question rather nicely.

I leaned on three kinds of evidence: what the hubs wrote to the camera and when, what iCloud answered to each upload, and what the Home app actually showed at the end. That last one matters more than it sounds. A clip that uploads perfectly and then plays as a black picture is not a working clip.

It also helped to recognize what Apple built on. Very little of this is exotic. The recordings are HTTP Live Streaming over CMAF, the same family of formats that carries most video on the internet. **Apple has indicated** that the upload of a recording builds on two public specifications, the DASH-IF Live Media Ingest Protocol and Matter's Push AV Stream Transport cluster. The encryption is AES-GCM with keys derived through HKDF. Views from away are WebRTC, with each frame sealed using SFrame, which is a published standard. Where a piece of the protocol follows a standard, Part 2 names it, because knowing what something is based on is usually the fastest way to get it right.

A word on how sure I am. **Unless Part 2 says otherwise, every statement in it is something I observed.** Where I'm reading between the lines of what I observed, the statement is marked _inferred_. Where something that matters hasn't been tried, it's marked _untested_, and those are gathered at the end so nobody has to hunt for them.

I'm sure there's more to learn here, and that someone will find a corner I missed. When you do, I'd love to hear about it.

## Part 2: The Specification

### 1. Conventions

A few words and habits hold for everything below.

**Who's who.**

- The **camera** is the accessory. Everything in this document is written from its side of the wire.
- A **hub** is a home hub: an Apple TV or a HomePod. A home can have several, and any of them may be the one talking to the camera at a given moment.
- A **viewer** is the device showing a live view or playing a clip.
- A view is **at home** when the viewing device holds its own connection to the camera, and **from away** when a hub sets the view up for it. Being on your home Wi-Fi is not quite the same thing as being at home: a device with no connection of its own to the camera views through a hub, exactly as it would from a cellular network.
- The **relay** is the server of Apple's that sits at the far end of a view from away.
- The **publishing point** is the iCloud address a camera uploads its recordings to.

**Words for video.**

- A **tier** is one encoding of a sensor's picture, at one size, frame rate and bitrate. A camera offers several.
- A **keyframe** is a picture that decodes without any other picture.
- A **recording** is the video a hub pulls from the camera to analyze. It arrives in **fragments**.
- A **clip** is what the camera uploads, and what you later see in the Home app's timeline. It's uploaded in **segments**. A fragment and a segment can hold the very same bytes...the two words just say which path they're on.

**How sure I am.** Unless a statement is marked, I observed it. _Inferred_ means I'm reading between the lines of something I observed. _Untested_ means nobody tried it, and it matters enough to say so. Three more words appear where a test settled a question: something is **required** when I watched things fail without it, **accepted** when the far end took it, and **not required** when things worked without it. **Apple has indicated** marks something Apple has indicated about how the upload is meant to work, beyond what its guide states. It isn't something I observed. Where I've tested it, what I saw stands beside it.

When I describe the form of something...an offer, a playlist, a box in a file...that's the form I tested. I haven't tried every variation of every form that works, and I don't list the ones I skipped. The open points in section 12 are the questions whose answers would change what you build.

Where two tests disagreed, I give you both, with what was different about them.

**Numbers.** Timings are what I measured in my home, on my network, against my hubs. They're there to give you a feel for the pace of things, and none of them is a promise. Sizes are in bytes. A **64-bit NTP timestamp** is the number of seconds since 1900 in its upper 32 bits and the fraction of a second in its lower 32.

**Names.** Services, characteristics and fields carry the names Apple's guide gives them. Requests on the data stream carry the names the HomeKit Accessory Protocol specification gives them, and I'll call that specification HAP from here on. I don't repeat the guide's field tables. Where a field's meaning isn't in the guide, appendix A has it.

**Examples** use made-up addresses, keys and identifiers. The tier sizes and bitrates in them are the guide's own.

**Notes that begin "In HAP-NodeJS"** describe a choice this library made. They're one way that works, and not a requirement of the protocol.

### 2. What A Camera Publishes

#### The Services

A camera that wants the iOS 27 features publishes the services below. Apple's guide defines the first ten, and HAP defines the rest.

| Service                                 | What It's For                                                                                             |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Camera Capabilities                     | Announces an iOS 27 camera, and lists each video sensor with its tiers. Its Version reads `17.99`.        |
| Camera Global Operating Mode            | The switches for the camera as a whole: HomeKit Camera Active, Streaming Enabled and the indicator light. |
| Motion Sensor                           | Motion Detected, with the new Motion Enabled and Contributing Sensors beside it.                          |
| Camera Motion Zones                     | The zones a user draws for motion.                                                                        |
| Camera Multi-Tier RTP Stream Management | A live view at home. One for each sensor.                                                                 |
| Camera WebRTC Stream Management         | A live view from away. One for each sensor.                                                               |
| Camera Recording Management             | Two switches: Active and Recording Audio Active.                                                          |
| Camera Buffer Management                | The hub's verdicts and upload commands, and the publishing point.                                         |
| Camera Key Management                   | The Camera Key.                                                                                           |
| Camera Client Certificate Management    | The certificate request, the certificate and its status.                                                  |
| Data Stream Transport Management        | The HomeKit Data Stream that recordings and snapshots travel over.                                        |
| Microphone                              | The camera's sound.                                                                                       |
| Speaker                                 | Optional. Publishing one is what makes the Home app show a talk button.                                   |
| Doorbell                                | Optional. See section 10.                                                                                 |

Two things about this list are easy to miss.

- **No legacy stream is needed.** A camera can leave out HAP's older Camera RTP Stream Management entirely. I ran cameras with none, on a fresh pairing and as a new accessory behind an already paired bridge, and between them they got everything: provisioning, views at home and from away, talkback both ways, snapshots, recordings and notifications.
- **Camera Recording Management is slimmer than HAP's.** It carries Active and Recording Audio Active and nothing else. A hub arms recording by writing Active alone. It never writes a recording configuration, which leaves the choice of recording format to the camera.

#### Which Stream A Viewer Takes

A viewer chooses its stream service from the accessory database. It reads the whole database, and then writes Setup Endpoints on the one stream service it has chosen.

If a camera publishes HAP's legacy stream services beside the new ones, **the instance IDs decide**. A viewer takes the multi-tier stream only when the new stream services carry lower instance IDs than the legacy ones. This is required, and it holds on a fresh pairing and a standing one alike. The same camera, published twice on fresh pairings, was given four legacy views and no multi-tier view with its new services numbered above the legacy streams, and three multi-tier sessions and no legacy view with them numbered below.

- The order the services are listed in doesn't matter. Only the numbers do.
- The new services don't have to sit below the camera's other, older services. The Motion Sensor and the Microphone can keep their low numbers.
- A camera numbered for the legacy streams is served the legacy stream from away too, by a hub, and is never asked for a WebRTC offer.
- A viewer chooses again after a configuration number change, and a pairing survives the renumbering.

This has a consequence for anyone upgrading a camera in place. Instance IDs are handed out once and only ever climb. A camera that was paired with legacy streams and later gains the new services holds them at higher numbers...and goes right on being shown through its legacy stream. Renumbering the legacy streams above the new services does move the view. One camera I did that to drew no recording at five motions later that day, though, and I can't say the renumbering wasn't why. I wouldn't renumber a paired camera.

**In HAP-NodeJS** a camera is one form or the other, never both. A camera stated in the new form publishes no legacy stream service at all, and the question doesn't come up.

#### Linked Services

Each sensor's multi-tier stream service and WebRTC stream service must each be linked to the other, as HAP's linked services. This is required for a view from away. With the links in place a hub wrote WebRTC Solicit Offer for a viewer on cellular. Four minutes earlier, without them and with nothing else different, the same hub read the camera's tiers and stopped, and the viewer got no picture. Links to Data Stream Transport Management are not required.

#### Tiers

- **Three tiers are not required by the far end.** The guide asks for at least three concurrent encodings of each sensor. Cameras offering one tier, and two, were viewed at home, viewed from away and recorded just the same.
- **A size the guide doesn't list is accepted.** A tier at a size outside the guide's table was shown at home, asked for through a hub, and recorded.
- **HEVC is required.** A viewer at home accepts an H.264 tier, starts its stream, asks for a keyframe about four times a second and never shows a picture. None of the H.264 encodings I tried played, from two different encoders. From away, the viewer showed a spinner.
- **The audio tier is Opus**, one channel, in 20 millisecond packets, reported at 48 kHz.
- **A bitrate a little over the advertised peak plays.** A tier sent about 15 percent over its advertised peak played smoothly at home. A stream sent at about three times its advertised peak lost packets at home, though it played from away. The guide says its maximums should not be exceeded, and I'd take it at its word.
- **Raise the configuration number when the tiers change.** Once it rises, every device fetches the database again within about six seconds. It works on a running camera: the next view and the next recording took the changed tiers, with nothing restarted. I never tested whether a device notices a change without it. **In HAP-NodeJS** `accessory.replaceController` makes the change and raises the number.

#### More Than One Sensor

The guide lets Camera Capabilities list several sensors, each with a type, an intent, and stream services of its own. On iOS 27.3 the Home app shows each
of them, and a hub asks for a recording of each. What follows was seen on a video doorbell of two sensors, its first Primary with the Main intent and its
second Generic with the Package intent.

- The Home app on an iPhone shows the camera's sensors one at a time, with a small icon at the bottom left of the view that changes between them.
- At each view at home the iPhone sets up a stream of every sensor, writing Setup Endpoints on the second sensor's multi-tier service 0.2 to 0.7 seconds
  after the first's. A view of a camera of two sensors costs two streams.
- A hub wrote Solicit Offer on both sensors' WebRTC services 23 milliseconds apart, and both sessions took their keys. _Inferred_: that was a view from away.
- A hub opens a recording of each sensor at motion, whichever sensor saw it, each naming its sensor, and no upload command names one (section 7).
- A clip of such a camera names its sensor, or the Home app shows "No Recording" for it (appendix A). The second sensor's side of a clip shows "No
  Recording" where that sensor was never recorded.
- The camera is provisioned once, with one certificate, one Camera Key and one publishing point, as a plain camera of two sensors was before iOS 27.3.
  Nothing in provisioning names a sensor.

Before iOS 27.3 the Home app showed a camera of two sensors as one camera with one live view, the sensor whose stream services carry the lowest instance
IDs, and controllers wrote nothing to the second sensor's services but a hub's Streaming Enabled.

Read in Apple's software on a Mac: the HomeKit daemon of macOS 27.3 builds a camera's list of sensors behind a switch that was off in 27.2.1, and records
each sensor of a camera that lists two or more by itself, each with a recording session and an upload session of its own. A hub was seen to open each
recording and to write a Start for each, under a Session ID of its own (section 7).

#### Behind A Bridge

A camera behind a bridge is provisioned, viewed, commanded and recorded as a camera published by itself is. The one visible difference is in provisioning: the certificate request such a camera answers with names its bridge as the subject, and a hub issues the certificate all the same.

#### Things That Turned Out Not To Matter

- A control point doesn't need a Status in its value before anything has been written to it. Cameras whose RTP Streaming Control and WebRTC control points read empty were viewed normally.
- Manually Disabled on Camera Global Operating Mode is optional. Where a camera has it, a hub subscribes to it.
- A camera doesn't need a new Firmware Revision for a hub to take up its new services. Hubs provisioned, commanded and recorded cameras whose revision never changed.

### 3. The Settings A Hub Writes

A hub writes a camera's settings far more often than you'd guess, and almost always with the values the camera already holds.

#### When A Camera Is First Paired

On the fresh pairing I read this on, a hub wrote one round of settings within two seconds of pairing, three times over:

- Camera Operating Mode Indicator, on.
- Streaming Enabled, true, on Camera Global Operating Mode, on the multi-tier stream service and on the WebRTC stream service.
- HomeKit Camera Active, on.
- Camera Recording Management's Active, off.

Most fresh pairings also open with Camera Client Certificate and Camera Recording Publishing Point each written with an empty value, one to four seconds after pairing, and sometimes again about ten seconds in. An empty value means "you have none".

#### When Recording Is Allowed

When the user picks a recording option in the Home app, a hub writes Camera Recording Management's Active on. Provisioning, in section 6, comes with it.

#### The Round A Hub Repeats

A hub repeats a routine on the connection it holds open. It renews its subscriptions, and writes HomeKit Camera Active and every Streaming Enabled on.

- On a camera whose recording is off, the round comes about every half minute, and it also writes Camera Recording Management's Active off and clears the certificate and the publishing point.
- On a camera whose recording is on, the round comes every 35 to 50 seconds and clears nothing.

The values don't change, which leaves the camera with no notification to send. The practical lesson: a write of the value you already hold should cost nothing and restart nothing.

#### After A Restart

At its first connection after a camera restarts, a hub writes the camera's settings again within about a second, each at the value it already reads: HomeKit Camera Active, Streaming Enabled, Motion Enabled and Camera Recording Management's Active. These are the values the camera reports, handed back to it.

#### When A Camera Is Turned Off

Turning a camera off in the Home app makes a hub write HomeKit Camera Active off and every Streaming Enabled off, and clear the certificate and the publishing point. The Home app then asks the camera for no stream at all.

The guide adds a rule of its own here: a stream service's Status Active must read false whenever streaming is switched off on that service or on the camera, HomeKit Camera Active is off, or the camera is manually disabled, and a camera must reject a request to start a stream while it does.

### 4. A Live View At Home

At home the viewer and the camera talk to each other directly, over the Camera Multi-Tier RTP Stream Management service.

#### The Exchange

```mermaid
sequenceDiagram
  participant V as Viewer
  participant C as Camera
  V->>C: Read the accessory database
  V->>C: Write Setup Endpoints
  C-->>V: Where to send, and the SRTP keys
  V->>C: Write RTP Streaming Control, Start
  C->>V: Video and audio (SRTP)
  V->>C: RTCP, keyframe requests, talkback
  V->>C: Write RTP Streaming Control, End
```

- The viewer writes Setup Endpoints within 50 to 70 milliseconds of reading the database.
- Start names a video tier and the audio tier by their identifiers, with an SSRC for each.
- The media is SRTP under `AES_CM_128_HMAC_SHA1_80`, which the guide requires.
- The guide requires at least five sessions at once, and says outright that several viewers can share one encoding. There's no one-to-one tie between an encoder and a session.
- A full camera view takes the top tier with the audio tier. Right after pairing I also saw three short sessions, of a few seconds each, on the smallest tier. _Inferred_: the Home app's own setup opens them.
- The viewer sends RTCP to both of the ports the camera answered with.

#### The Packets

What a viewer at home plays:

- **HEVC** as RFC 7798 lays it out. A keyframe's video, sequence and picture parameter sets travel together in one aggregation packet. A NAL unit too large for a packet is sent as fragmentation units. A unit that fits is sent as a single NAL unit packet. The marker bit is set on the last packet of each frame.
- **Opus**, one 20 millisecond frame to a packet, timestamps 960 apart on a 48 kHz clock.
- The payload types are the ones the camera advertises.

A viewer at home does not smooth out uneven delivery. Frames handed over three at a time, every 100 milliseconds or so, all arrived and all played, and the picture moved visibly less smoothly than the same frames sent one at a time. Send each frame when it's due.

#### How A View Starts

A viewer can show nothing until it has a keyframe, and it says so: it asks for one 50 to 80 milliseconds after its Start, and again every second until one arrives. On a stream whose keyframes come five seconds apart, that was four to six requests and a spinner for a couple of seconds.

There are two ways to do better.

- **Make a keyframe when asked.** With a keyframe produced on request, views on a five-second stream started within a second or two and played smoothly.
- **Keep the recent video, and start the viewer from the latest keyframe you hold.** A view handed a keyframe as its very first picture usually asks for nothing at all, though now and then one asks in its first tenth of a second anyway.

The second way has a catch, and it cost me a few days: **the timestamps have to be right.**

- Pictures sent with the timestamps they were first given, which by then are a few seconds old, play jumpily...and the view stays jumpy for its whole length, long after the camera has caught up to live. _Inferred_: the viewer ends up playing behind what it receives.
- The same pictures stamped with the live clock as each one is sent play properly.
- A keyframe must carry a timestamp above every timestamp that viewer has already been sent. A keyframe stamped with the same timestamp as the last live picture was not taken, and the viewer went on asking. Stamped one millisecond later, 90 ticks of the video clock, it was taken every time.

How fast you hand the buffered stretch over is yours to choose. At twice the stream's speed the viewer sees a fast-forward. At fifty times it sees nothing but a view that starts at once.

**In HAP-NodeJS** every running tier keeps its video back to the latest keyframe the library has sent. A view opens from that keyframe, stamped past everything already sent, at up to fifty times the stream's speed, and a plugin is never asked to make a keyframe. A recording's lead-up is the one exception: no view opens from it, and a view waits for the first live keyframe instead.

#### When A Packet Is Lost

A viewer at home that loses a video packet freezes on its last good picture until it can decode a keyframe.

- It usually asks for one within a tenth of a second of the loss. I measured 15 to 341 milliseconds across most views. Twice, on a stream far heavier than it advertised, a request came a full four seconds later.
- It keeps asking, anywhere from a few times a second to once a second, until a keyframe arrives.
- If nothing answers, the freeze lasts until the stream's next keyframe.

A keyframe made on request ends the freeze as soon as the encoder delivers it. A keyframe from a buffer ends it immediately, at the price of the viewer seeing the stretch since that keyframe again, briefly.

#### When A Stream Stops

A view at home whose stream stopped froze on its last picture and stayed open.

- An RTCP BYE for each SSRC, sent as the camera ended the session, didn't close the view. Nor did ending the session without one.
- The iPhone started over by itself about 30 seconds after the last picture: an RTP Streaming Control write for the ended session, then Setup Endpoints
  and a Start for a new one.
- It didn't start over where the camera had added or removed a service as it ended the session, a Speaker in my test. The view went black, and played
  once it was opened again.
- A stream that resumed in the same session, on the same SSRCs, sequence numbers and SRTP contexts, came back in the same view after a gap of about 1
  second and of about 11 seconds, with no new session.

**In HAP-NodeJS** a Start is answered Success as soon as the session has joined its tier, whatever the plugin's start of that tier then does, and the
camera tells of the view as started then. A stream that fails, a start the plugin refuses and one that doesn't settle in 30 seconds each leave the session
open: HAP-NodeJS asks for the tier again as it does for a view from away, and the tier's next stream goes on in the same session, on its SSRCs, sequence
numbers and keys. A session ends when its controller sends no RTCP for 25 seconds, counted from its Start, whether or not it reported before.

#### Talkback At Home

A camera that publishes a Speaker gets a talk button in the Home app. A camera with a Microphone and no Speaker doesn't.

- The viewer's voice arrives as RTP on the session's own audio port, the one the camera answered with in Setup Endpoints. No second session opens for it.
- It's SRTP under the **viewer's** keys, the audio key and salt the viewer supplied in Setup Endpoints, and not under the camera's own.
- It's the camera's own advertised audio tier coming back: Opus, one channel, 20 millisecond frames on a 48 kHz clock, on the camera's audio payload type, from the one SSRC the viewer named for its audio. A camera needs no second audio format for talkback.
- **Mask the marker bit before you test the payload type.** The marker is set on the packet that opens each stretch of talk, not only the first packet of the session. A camera that compares the whole second byte of the RTP header drops exactly the packets that begin a sentence.
- A viewer that isn't holding the talk button sends nothing.

### 5. A Live View From Away

From away, a hub arranges the view and then steps aside. The camera's connection goes to a relay of Apple's, over WebRTC, through the Camera WebRTC Stream Management service.

Apple's guide defines the characteristics and their fields. It never mentions DTLS, an ICE role, RTCP, a single SDP attribute, the SFrame cipher suite or talkback. Everything in this section beyond the field layouts comes from testing.

One piece of background first, and it's the one thing in this section that comes from my own analysis rather than from a test. _Inferred_: a view from away appears to reuse the machinery behind Apple's group calls. That would explain three things that otherwise look odd: the relay in the middle, the 16-bit stream IDs, and a viewer's voice arriving on two streams that no SDP announces. You don't need to know this to build a camera. It did help me stop being surprised.

#### The Exchange

```mermaid
sequenceDiagram
  participant H as Hub
  participant C as Camera
  participant R as Apple's relay
  H->>C: Write WebRTC Solicit Offer (empty)
  C-->>H: SDP offer, SFrame key and key ID
  H->>C: Write WebRTC Provide Answer (the relay's SDP)
  C->>R: ICE, then DTLS
  C->>R: Every tier and the sound, each frame sealed
  H->>C: Write WebRTC Update Session (a viewer's key)
  R->>C: Keyframe requests, the viewer's voice
  H->>C: Write WebRTC Reoffer (a viewer's audio section)
  H->>C: Write WebRTC Update Session (keys removed)
  H->>C: Write WebRTC Streaming Control, End
```

- A hub writes Solicit Offer only for a view through a hub. The value it writes is empty: no Options field, and so no request for SFrame. Every solicit I've seen was like this.
- The far end of the connection is neither the hub nor the viewer's device. It's a relay of Apple's that speaks ICE-lite and offers one public address in Apple's 17.0.0.0/8 block, on a UDP port and on TCP port 80. The relay, its port and its DTLS fingerprint change from view to view.
- The answer usually comes back within a quarter of a second of the solicit. Once it took most of a second.
- The hub ends the session with Streaming Control. A session that's being watched lasts as long as the view does. I've watched for more than seven minutes.

#### The Offer

The camera is the offerer. Here's the form that plays, and for each part, what the far end did when I got it wrong.

| Part               | The Form That Plays                                                                                                                                           | What Else I Tried                                                                                                                                                                                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sections           | One bundle: a video section for each tier, largest first, then one audio section.                                                                             | One video section stating every tier as a layer is answered and plays, but the viewer is given one stream and can never change tier.                                                                                                                       |
| Session lines      | `a=group:BUNDLE` naming every section, `a=setup:actpass`, `a=rtcp-mux`.                                                                                       |                                                                                                                                                                                                                                                            |
| Each video section | `m=video 9 UDP/TLS/RTP/SAVPF <type>`, send-only, `a=rtpmap:<type> H265/90000`, the feedback lines `nack`, `nack pli` and `ccm fir`, and no format parameters. | H.265 format parameters were echoed back in the answer and changed nothing.                                                                                                                                                                                |
| Its SSRC           | Exactly one `a=ssrc` line, naming an SSRC that belongs to that section alone.                                                                                 | A video section that names no SSRC was ended unanswered, 185 times out of 185.                                                                                                                                                                             |
| Its tier           | `a=rid:<n> send max-width=<w>;max-height=<h>;max-fps=<f>;max-br=<bits per second>`, with `a=simulcast:send <n>`.                                              | A rid line with no restrictions is answered, and the hub then ends the session within eight seconds. A single-stream video section, with no rid line and no header extensions, is ended unanswered within a second. _Inferred_: it's the missing rid line. |
| Header extensions  | Every section lists `sdes:mid` and `sdes:rtp-stream-id`.                                                                                                      |                                                                                                                                                                                                                                                            |
| The audio section  | `m=audio 9 UDP/TLS/RTP/SAVPF <type>`, send-only, one `a=ssrc` line, `a=rtpmap:<type> opus/48000`, and `a=fmtp:<type> minptime=20;useinbandfec=0`.             | `opus/48000/2` with no format parameters was answered and then ended inside about a second, 59 times out of 59. AAC in place of Opus was ended unanswered, 142 times out of 142. AAC listed after Opus was answered with Opus alone.                       |
| Candidates         | Host candidates, written in the SDP. The Additional Candidates list is empty.                                                                                 |                                                                                                                                                                                                                                                            |

A few things the table can't hold:

- **The payload types and the tiers are the ones the camera advertises** in WebRTC Supported Video Stream Tiers and WebRTC Supported Audio Stream Tiers. My camera used 99 and 110. Those aren't fixed numbers.
- **The rid restrictions follow RFC 8851**, and `max-br` matters more than it looks. It's the bitrate a viewer budgets against when it picks a tier.
- **A camera can offer fewer tiers.** Offers of one video section and of two were answered, section for section, and played.
- **Every candidate goes in the offer.** The protocol has no way to send one later. Finish gathering before you answer the solicit. I never needed a STUN or TURN server: the camera reaches out to a public address.
- **Make the SSRCs of one offer differ in their low sixteen bits.** _Inferred_: a viewer knows each stream by a 16-bit stream ID, which is the low sixteen bits of its SSRC. I've never let two collide.
- **Answer quickly.** Gather your candidates before a solicit arrives, and the offer can go back in a millisecond or two.

#### The Key That Goes Back With The Offer

The response to Solicit Offer carries an SFrame Configuration: a key of 32 random bytes and a 64-bit key ID, both fresh for every session. Everything the camera sends is sealed under that key.

- **Return a key with every offer, whatever the solicit says.** No solicit has ever asked for SFrame, and no video sent without it was ever shown, in any form I tried. The response is the viewer's only way to learn the camera's key.
- A hub keeps a session whose response carries no key. The viewer just never shows a picture.
- My key IDs carry `0x8000` in their low sixteen bits, as the hub's own do. Nothing I found requires it.

**In HAP-NodeJS** a view asked for on a connection that hasn't completed HAP's Pair Verify is sent without SFrame. Only an accessory published in insecure mode lets such a connection reach the camera, and the library serves it for a web page that shows the camera in a browser. Its Solicit Offer response carries no SFrame Configuration, the picture goes out as plain H.265 RTP and the sound as plain Opus, and its offer is the one a hub gets but for the audio section, which reads `opus/48000/2` and is offered two-way when the camera's plugin takes talkback. The library sends only the sections the browser's answer accepts, and it reads the browser's voice from the audio section when that answer takes it to send, as Talkback From Away describes. A view stays what it started as: a connection that completes Pair Verify partway through doesn't change a view it already asked for.

#### The Answer, And Connecting

The answer arrives as a Provide Answer write. It keeps every section in one bundle, adds a lip-sync group and `a=rtcp-rsize`, returns each video section receive-only with `a=rid:<n> recv` and `a=simulcast:recv <n>`, keeps the `sdes:rtp-stream-id` extension, drops `sdes:mid`, and carries two candidates for the relay, one UDP and one TCP.

- **The camera is the ICE controlling agent and the DTLS server.** The relay sets `a=setup:active`.
- **Be listening for DTLS before ICE finishes.** The relay's ClientHello arrives within a millisecond of ICE connecting. A camera that isn't ready yet loses it and waits a full second for the retry. Hold on to that first record and hand it to your DTLS server the moment you have one.
- The transport is DTLS 1.2 with `TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256`, and the SRTP profile is `AEAD_AES_128_GCM`.
- **A viewing remembers its first offer.** The far end forms its answer from the first offer a viewing makes, and gives that same answer to every later session of the viewing...even when a later offer is different. A viewing that opened on a bad offer stays broken for good offers too. A gap of 95 seconds without a solicit began a new viewing, and a gap of 24 seconds did not. If you're experimenting with offers, wait a couple of minutes between tries, or you'll be testing your first one again.

#### The Keys A Hub Writes

After the answer, a hub writes WebRTC Update Session with the keys the camera needs to open what a viewer sends: 32-byte keys under 64-bit key IDs, each with `0x8000` in its low sixteen bits.

- Each viewer has a key ID of its own. A viewer's packets name their key by that ID.
- The first key usually arrives 0.2 to 0.5 seconds after the answer. It has also arrived 10, 17 and 40 seconds into a session.
- A viewer's first packets can reach the camera before the key they name has been written. That's not a fault. Drop them, or hold them within a small bound, and open what follows.
- The camera's own key is never among the keys a hub writes.
- A hub removes a session's keys shortly before it ends the session, typically a fifth of a second before. Once the gap was two seconds, and once it was forty. **A session is over when the hub ends it, and never when its keys are removed.**
- Hold every key by its ID, wipe it when the hub removes it and when the session ends, and keep its bytes out of your logs.

#### Sending The Picture

- **Send every tier you offered, all the time.** Each tier goes out on the SSRC its section names. The viewer chooses among them, and the camera is never told which one is on screen.
- **A tier that stops can drop out alone.** A tier the viewer wasn't watching stopped while the others went on, and nothing on screen or in the sound
  changed. A tier the viewer had been watching, stopped and sent again later on its own SSRC, at its next sequence number and SFrame counter, came back on
  screen in the same view.
- **A viewer on the tier that stops moves to another tier or freezes.** Once it asked another tier for a keyframe within a second and a half and showed
  that tier. Once it froze on the stopped tier, asking it for a keyframe every 5 seconds and never moving. What tells the two apart isn't known.
- **The sound goes with its tier.** The sound stopped whenever the tier carrying it stopped, whichever tier's picture was on screen, and came back when
  that tier was sent again. A view whose sound alone stopped went on silent and took the sound back, and the hub didn't restart it.
- **One frame is one SFrame ciphertext.** The plaintext is the frame's NAL units, each preceded by its length as four bytes, big-endian, with the parameter sets ahead of a keyframe's picture. Video uses the cipher suite with the ten-byte tag. Video sealed with the four-byte tag showed nothing.
- **The ciphertext is cut across RTP packets**, and each piece gets one byte in front of it: `0x80` on the first packet of a frame, `0x00` in the middle, `0x40` on the last, and `0xC0` when one packet holds the whole thing. The marker bit goes on the last packet. Every packet of a frame carries the frame's timestamp, on the codec's 90 kHz clock.
- **No packet carries a stream ID.** The offer lists the `sdes:rtp-stream-id` extension, and the camera must not actually put it on a packet. With it there, a viewer refused every video packet and the session died at about a minute. Without it, nothing was refused.
- **Every tier shares one RTP clock.** One moment in time carries one timestamp on every tier. When I stamped each tier from its own source's start, a viewer played the first tier it took and threw away every frame of the next one as too old. With the tiers on one clock it moved among them freely.
- **Never reuse a counter.** Each stream counts its ciphertexts from zero and keeps counting for the life of the session's key, through a source that restarts, a keyframe request and a Reoffer. A counter used twice under one key breaks the encryption.
- Each stream sends RTCP sender reports for the clock its packets carry.

**In HAP-NodeJS** a view never ends because a tier's stream failed, its start was refused or a start didn't settle within 30 seconds. The view goes on
with every tier that runs, and HAP-NodeJS asks the plugin for a lost tier again a second after the loss, and then at waits that double up to 30 seconds
while the tier keeps failing before its next keyframe. It asks once each time, however many views and recordings wait on that tier. The tier's next stream
goes out on the same SSRC, at the next sequence number and the next SFrame counter, which a viewer took up in the same view.

#### Sending The Sound

The camera's sound is Opus, one channel, 20 milliseconds to a packet, 960 ticks apart on a 48 kHz clock. Each packet's payload is one whole SFrame ciphertext with `0xC0` in front of it, sealed with the four-byte tag. The sound plays beside the picture and goes on playing if the picture freezes. A viewer that isn't taking the video plays no sound either.

#### How SFrame Is Built

The construction is RFC 9605's, with three differences. One construction serves every stream in both directions.

- **Each stream has its own secret**, derived from the session key and the stream's SSRC. It stands where the RFC has its base key.
- **The two cipher suites are outside the RFC's registry.** Both are AES-256 in counter mode with an HMAC-SHA-512 tag, a 32-byte encryption key and a 64-byte authentication key. Suite 6 has a ten-byte tag and is for video. Suite 8 has a four-byte tag and is for audio. The suite's number is part of the key derivation, which means changing suites changes the keys.
- **The byte in front of each RTP payload** is the SFrame RTP header of `draft-ietf-avtcore-rtp-sframe-01`: its first bit marks the first packet of a ciphertext, and its second bit the last.

Here it is exactly. `BE32`, `BE64` and `BE16` write a number big-endian in that many bits, and `||` joins bytes. Every derivation is HKDF in full, extract and then expand. The two `Secret` labels end in a space, and the stream label doesn't.

```text
stream secret = HKDF-SHA-512(key: session key, salt: BE32(SSRC), info: "SFrame 1.0 RTP Stream", 64 bytes)
D             = HKDF-SHA-512(key: stream secret, salt: empty, info: "SFrame 1.0 Secret key " || BE64(key ID) || BE16(suite), 96 bytes)
Kenc, Kmac    = D[0..32], D[32..96]
S             = HKDF-SHA-512(key: stream secret, salt: empty, info: "SFrame 1.0 Secret salt " || BE64(key ID) || BE16(suite), 12 bytes)
N             = S XOR (00 00 00 00 || BE64(counter))
C             = AES-256-CTR(Kenc, counter block: N || 00 00 00 00, plaintext)
tag           = HMAC-SHA-512(Kmac, BE64(len(H)) || BE64(len(C)) || BE64(tag length) || N || H || C), cut to the tag length
ciphertext    = H || C || tag
```

`H` is the SFrame header, exactly as RFC 9605 defines it. The far end writes an eight-byte key ID, and carries its counter inside the first byte for as long as it fits. No SFrame metadata is sent. The tag covers the lengths, the nonce, the header and the encrypted frame, in the order of RFC 9605 section 4.5.1. It doesn't cover the RTP header or the byte in front of the payload.

The **session key** is the camera's own key for what it sends, and a viewer's key from Update Session for what that viewer sends. The **SSRC** is the one the stream was set up with: the SSRC the offer names for a section the camera sends, and the SSRC a viewer's voice arrives on.

An implementation of this passes RFC 9605's own test vectors for the RFC's suites, opened everything the far end sent, and sealed everything a viewer played.

#### How A Viewer Picks A Tier

The viewer chooses, by its own estimate of its connection. The camera sends everything and is told almost nothing.

- **A viewer budgets by the bitrate you state**, not by what arrives. It takes a tier when that tier's `max-br` plus the sound's 35,200 bits a second fits its budget.
- The budget moves in fixed steps. A tier stating 1,700,000 was passed over at a budget of 1,681,000 and taken at the next step, 1,949,000. A tier stating 768,000 was passed over at 802,000 and taken at 930,000.
- **A view climbs.** It starts on the smallest tier and reaches the largest about six seconds in. It steps down when its connection sags, and back up when it recovers.
- **Low Data Mode caps the budget at 1,078,000.** Beyond its smallest tier, such a viewer takes nothing that states more than about a megabit, however good its connection really is.
- Viewers on cellular took a tier stating 1,700,000 and, on another camera, never asked for a larger one. A viewer on the home network, viewing through a hub, did ask for that larger tier.
- _Inferred_: where the Home app plays a view smaller than full size, it holds that view to the smaller tiers, and the full camera view may take any. An iPhone's tile isn't such a view. Watched from away, it asked the camera for nothing until it was tapped.
- **An Apple Watch went by the stated bitrate too.** Viewing from a Wi-Fi network away from home, one Watch played cameras whose Low tier stated 225 kbps or less, and played nothing from a camera whose Low tier stated 310 kbps. On my test camera a 640x360 Low tier played stated at 180 kbps and played nothing stated at 310, with only that number changed and the stream sent the same, about 65 kbps either way. Stated at 310, the Watch joined at once and then asked the top tier for a keyframe about every five seconds, where the view that played asked for none. Apple's guide puts the maximum for 360p and 240p at 190 kbps. That's one Watch on one network, and I don't know where between 225 and 310 kbps the line falls.

So state each tier's bitrate honestly. Understating one to coax a viewer onto it just hands that viewer a stream its connection can't carry.

#### Keyframe Requests

A keyframe request from away is an RTCP Full Intra Request. The stream it wants is named by the SSRC in its one entry. Its media source field reads zero, and the SSRC it's sent from routes nothing.

- **A request names a tier to refresh. It doesn't tell you what's on screen.** A viewer asks a tier for a keyframe before it switches to it, and that request is the only sign of a move a camera ever gets. Answer a request for any tier you send.
- A viewer asks each tier in turn as a view opens: the smallest within about a second of its key arriving, the middle one a second or two in, and the largest five to six seconds in.
- After a lost packet a viewer asks 0.3 to 1.2 seconds later, slower than at home. It asks again, a few times a second, until that tier's next keyframe.
- Requests come in bursts, and a request can be lost on the way. A viewer that asked once, and whose request never reached the camera, did not ask again for four seconds.
- No request to resend a lost packet has ever reached the camera. A lost packet costs the viewer its whole frame, since a frame is one ciphertext.

Everything in section 4 about timestamps holds here too. A keyframe answered from a buffer must be stamped past everything already sent.

#### A Second Viewer, And The Reoffer

After the first seconds of a view a hub writes WebRTC Reoffer. The controller is the offerer this time, and the camera answers inside the write's response.

- Every Reoffer I've seen left the camera's sections alone and added or switched an audio section belonging to a viewer: send-only at first, later inactive, and sometimes back again.
- A Reoffer changes neither the camera's key nor how it seals.
- **Two devices watching the same camera share one session.** The second joins the first's session through a Reoffer that adds an audio section of its own, and the hub writes a second key ID for it. There's no second solicit.
- A device that closes the camera and opens it again comes back as a new viewer, under a new key ID.
- In every view I watched, a Reoffer arrived when a picture was showing and none arrived when it wasn't. It's the best sign of success the camera has.

Answer every Reoffer, whenever it comes, and apply what it negotiates.

#### Talkback From Away

A viewer's voice simply starts arriving. No SDP names it.

- It comes as **two Opus streams**, each on an SSRC of its own, both counting time on one 48 kHz clock. Payload type 119 is the dependable one: wideband, one 20 millisecond frame to a packet, about 24 kbit/s. Payload type 97 is the better one: super-wideband, two 20 millisecond frames to a packet, about 48 kbit/s. They're the same voice, encoded twice.
- Each packet is one SFrame ciphertext with `0xC0` in front, sealed with the four-byte tag under that viewer's key from Update Session.
- **Find the voice by its payload type and by whether it opens**, never by looking for its SSRC in an SDP. Neither SSRC is named anywhere, and a Reoffer can assign payload type 97 to retransmission on some other section.
- **Viewers send voice packets with nobody talking.** An iPhone and an iPad send about a third of a second of both streams as a view opens: 15 or 16 packets on 119 and 8 on 97. A Mac sent them on 119 for half a minute, and in one session on both streams for a full minute. A stream's first packet is not the start of its talk.
- **Read talk from the Opus voice flag**, not from packet sizes. A silent packet on 119 can be as large as a spoken one. The flag drops out for a packet or three in the middle of speech. Don't end a sentence on one unvoiced packet.
- A viewer keeps sending through a pause in talk, and stops sending when talk is switched off. The first packet after a stop carries the marker bit, and its timestamp has moved ahead by the time that wasn't sent.
- For a second or more after talk is switched on, packets say voice and hold no speech.
- The better stream trails the dependable one by about 25 milliseconds. A second device joining a view sent its talk on the dependable stream alone.
- Voice packets arrive in clumps, and a few in a hundred arrive more than a tenth of a second late. A camera that plays them needs a little buffering.

You may also see RTCP feedback of format 9. It's RFC 7728's PAUSED indication for the viewer's own voice stream, and it asks nothing of the camera. I only saw it on offers that had no audio section.

A browser sends its voice differently. It sends nothing on an audio section unless its answer takes that section to send, two-way or send-only, which an answer can do only where the offer would receive, and then it sends one Opus stream with no SFrame, on the section's own payload type and the SSRC its answer names.

- **A browser offers a microphone only to a page served over HTTPS or opened on the same machine.** A page on a plain `http://` address on the network has no `navigator.mediaDevices` at all, though its view plays.
- **A browser sends through silence.** In my testing Chrome sent a packet every 20 milliseconds whether or not anyone talked, and kept sending while the microphone's track was disabled. A silent packet took one of two forms: a frame of about 35 bytes whose voice flag is clear, or, in the pauses after talk, a three-byte frame of the transform layer alone, whose first symbol is that layer's silence flag.
- Chrome dropped the MID header extension from its voice packets after the first few dozen. Find a browser's voice by its payload type, never by the MID.

**In HAP-NodeJS** a plugin is handed each viewer's voice as one continuous Opus stream. The library starts on whichever stream speaks first, moves to the better one when it carries the talk, and falls back when it stops. A plugin that would rather have the dependable stream alone can say so. For a view sent without SFrame, the library offers the audio section two-way when the camera's plugin takes talkback, and the browser's voice reaches the plugin through the same call, one talker for the whole view, from its first packet that says voice to the view's end. A page that talks answers the audio section two-way and keeps its microphone's track disabled, or attaches none, until its user talks, because the first sound it sends starts talkback for the rest of the view.

#### Reading The Signs

A camera is never told whether a picture is on screen. These are the signs that went with each outcome in my testing. None of them is a viewer's own word for what it shows.

| What The Camera Sees                                          | What It Meant                                                                                            |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| A Reoffer in the first few seconds, and few keyframe requests | A picture is showing.                                                                                    |
| A handful of keyframe requests naming another tier            | The viewer wants that tier refreshed, most often because it's about to move to it.                       |
| A keyframe request every five seconds                         | Nothing is showing. Nothing arrives, or what arrives can't be opened.                                    |
| Two to four keyframe requests a second                        | Frames arrive and can't be shown whole. Packets are being lost, or the codec isn't one the viewer plays. |
| No Reoffer and no keyframe request                            | The viewer isn't taking the video at all.                                                                |
| The session's keys removed                                    | The end is coming, usually in a fifth of a second.                                                       |

#### How A Session Ends

- A hub ends a session that shows no picture after about a minute.
- A stream that stopped for 5, 15 and 25 seconds came back each time, and the picture with it. About 36 seconds after a stream stopped, the hub removed the session's keys, and a stream that came back after that was not shown.
- A view whose pictures all stopped while its sound went on was ended the same way, about 36 seconds after its last picture: the hub removed its keys,
  ended it and solicited a new session at once. Sound keeps no view alive.
- A view that had never shown a picture wasn't ended at that mark. One ran 52 seconds without a picture, and played once the pictures came.
- A view with three packets in a hundred lost stayed open, and choppy. Views whose loss climbed to ten and then thirty in a hundred were ended about half a minute after it first rose.
- While a view stays open, the hub solicits again after a session ends, usually within a second.

**In HAP-NodeJS** a view sent without SFrame, the kind a connection that hasn't completed Pair Verify asks for, is found by its session identifier rather than by the connection that asked for it. A client that drives such a view for a web page can send each later write on any connection it opens to the accessory. A write from a connection that hasn't completed Pair Verify carries the accessory's setup code in an `Authorization` header, because an accessory in insecure mode refuses one without it. Once the Solicit Offer response has gone out, closing a connection doesn't end the view. It ends when the client writes End for it, when its own media connection closes or fails, or when its offer goes unanswered for a minute, besides the ends any view has. A browser that closes its own media connection, as a page's `RTCPeerConnection.close()` does, ends its view with no warning. A browser that goes away without closing holds its view, and keeps the camera's encoders running, until the connection times out about half a minute later, and the view then ends with a warning. A page that closes its peer connection, or writes End, when it's hidden ends its view at once.

#### When A Camera Refuses

A camera that can't serve a view answers Solicit Offer with a Status of Error. What the hub does next varied more than anything else I measured. After one refusal a hub wrote no second solicit for 70 seconds. In other views it asked again about once a second. In one it asked 9,885 times in under nine minutes, a median of 35 milliseconds apart. Plan for the fast one: a refusal has to be cheap, and has to release everything it took. The viewer sees a still picture, or the camera crossed out.

### 6. Recording: Provisioning

Before a camera can upload anything, a hub hands it three things: a client certificate, the Camera Key and the publishing point.

#### The Exchange

```mermaid
sequenceDiagram
  participant H as Hub
  participant C as Camera
  H->>C: Write Camera Client CSR (a 32-byte nonce)
  C-->>H: Certificate request, and the nonce's signature
  H->>C: Write Camera Client Certificate
  H->>C: Write Camera Key
  H->>C: Write Camera Recording Publishing Point
  H->>C: Write Camera Recording Management, Active on
```

The four provisioning writes land inside two seconds, one write each. Active follows six or seven seconds later.

- **The certificate request** is on an EC P-256 key, signed with ECDSA and SHA-256. A subject of one common name is enough, and what it says isn't checked.
- **The nonce's signature** is the raw `r` and `s` values, 64 bytes, and not a DER-encoded signature. The request and the signature go back in the response to the write.
- **The certificate** arrives with its issuing authority, and is valid for 60 days.
- **The Camera Key** is 32 bytes, with a key number beside it. The guide types the number as 64 bits. Every one I've been handed fits in 48, and they follow no order. Don't treat the number as a counter.
- **The publishing point** is an HTTPS address that ends in a slash, with a list of server authority certificates.

#### When It Happens

- A camera paired with recording already allowed is provisioned within seconds of pairing.
- A camera whose user allows recording later is provisioned when they do. One camera paired with recording not allowed was left unprovisioned until recording was allowed.
- One observation may differ. A camera in the new form alone was provisioned about 35 seconds after pairing, and its recording switch was written on seven seconds after that. Seven seconds is the usual gap between provisioning and the switch. That may simply have been the moment recording was allowed...or a hub may provision such a camera before anyone allows anything. I can't tell the two apart from what I recorded.
- Either way, the provisioning arrives ahead of the switch. A camera sees its four writes first, and Active six or seven seconds later.
- A camera that was already recording the older way, and gains the new services on its standing pairing, is provisioned by itself within three seconds of advertising again. Nobody has to touch the Home app.

#### Renewal

**Camera Client Certificate Status is how a camera asks for new credentials.** When its Needs Update reads true, a hub provisions the camera again, and it does so whole: a new certificate, a new Camera Key and a new publishing point, in the same four writes.

- A hub acts on Needs Update when it finds it set as it connects, and when it's notified of it on a connection it already holds.
- An empty value doesn't bring one. A camera that answered an empty certificate, an empty key ID or an empty publishing point, with its status reading clear, was left exactly as it was for the minutes I watched. A camera that has lost any of the three gets them back by raising Needs Update.
- The new publishing point is on the same host as the old one, with a different path.
- Removing the pairing clears the key ID, the certificate and the publishing point.

**In HAP-NodeJS** a camera raises Needs Update a week before its certificate runs out, and whenever it holds less than the full set.

#### A New Key, Unasked

A hub also replaces a camera's Camera Key by itself, outside any renewal. It writes Camera Key alone, with a new key and a new key number, and leaves the certificate and the publishing point as they are. I've seen it twice on one camera: about 25 hours after the camera was provisioned, and again about 37 hours after that. It keeps no fixed schedule.

Use the newest key for the next clip. **Clips sealed under a replaced key go on playing**, after one replacement and after two, because each clip names the key it was sealed under.

#### When The Service Says No

Once, a camera that had kept its credentials through a short spell in the legacy form had its next upload refused with status 401. A hub provisioned it again within three seconds, in the middle of the event, and the following clip was accepted. The start of that event, its first two fragments, reached no clip. I don't know how the hub learned of the refusal, and I don't know whether the refusal came from the spell or from the credentials' age. Both are in section 12.

### 7. Recording: What A Hub Does At Motion

```mermaid
sequenceDiagram
  participant C as Camera
  participant H as Hub
  participant P as Publishing point
  C->>H: Motion Detected
  H->>C: Open a data stream, ask for a recording
  C->>H: Initialization segment, then fragments
  H->>C: Buffer Activity Command, once for each fragment
  H->>C: Buffer Upload Command, Start
  C->>P: Playlists, initialization segment, segments
  H->>C: Close the recording
  H->>C: Buffer Upload Command, Stop
  C->>P: Closing playlist
```

#### The Request

A hub connects within about 150 milliseconds of Motion Detected rising. It reads Camera Recording Management's Active, subscribes to Motion Detected, Contributing Sensors, Active and Manually Disabled, writes Setup Data Stream Transport, and opens a HomeKit Data Stream. Over that stream it sends the request HAP already defines for recordings: `dataSend.open` with the type `ipcamera.recording`, the target `controller` and the reason `record`. From motion to that request is usually 50 to 250 milliseconds.

- **On a camera of more than one sensor a hub opens one recording for each sensor**, on one data stream, 7 to 12 milliseconds apart, whichever sensor saw
  the motion, as seen on a doorbell of two sensors. Each open's `metadata` carries `sensorUUID`, the 16 bytes of the sensor it wants. On a camera of one
  sensor the open carries no `metadata`.
- **Motion only brings the hub. It doesn't decide anything.** With Motion Detected raised and nothing moving in the picture, a hub pulled five fragments, judged every one not worth recording, and kept nothing. The verdict turned at the very fragment in which a person walked into view.
- A hub asks even when the Motion Sensor's Status Active reads false.
- A camera with no Data Stream Transport Management is connected to at motion, subscribed to, and left alone about five seconds later.

#### The Recording A Hub Pulls

The recording is fragmented MP4, sent as HAP's data stream recordings always have been: an initialization segment, then fragments, in chunks, until the hub closes the stream with the reason NORMAL. A camera can end the stream as well, and The Upload Commands below tells what a hub does then.

- The initialization segment is an `ftyp` box and a `moov` box.
- Each fragment is a `prft` box, a `moof` box and an `mdat` box.
- A fragment opens on a keyframe. Four-second fragments are what HAP asks for, and five-second fragments from a camera whose keyframes come five seconds apart were taken as well.
- The recording starts before the motion does where the camera keeps its recent video. The first fragment is the camera's prebuffer, and the first two
  fragments usually leave together.
- A recording the camera cuts off in the middle doesn't stop the next one. With motion still raised, a hub asked again about 6 seconds later. With motion
  cleared, the next motion drew a new recording.
- H.264 under the `avc1` sample entry and HEVC under `hvc1` are both judged, with AAC-LC or Opus sound.

**The `prft` box is required**, and it's the single most important thing in this section that isn't written down anywhere. It's the producer reference time box of the ISO base media file format, and it tells the hub what time on the clock a fragment began. With it in front of every fragment, a hub analyzes each fragment and tells the camera what it thinks. Without it, a hub pulls the same recording to the same normal close, says nothing, and nothing is kept. Appendix A has its layout.

A hub takes the clock time of the **first** fragment from its box, and counts forward from there by each fragment's duration. It doesn't use the times in the later boxes.

That time is **not required** to be the moment the video was taken. A recording whose box stated the moment it was sent, over video from several seconds earlier, was judged and kept, and one stamped with the time its first picture was taken was **accepted** the same way. State the true time. Every timestamp a hub writes back counts from it, and it's what lets a clip stand in the timeline where its video happened (section 8).

**In HAP-NodeJS** a recording is stamped with the time its first picture was taken, read on its stream's clock: from the times the plugin's own stream states in its `prft` boxes where it carries them, exactly as stated where they agree with its own times, and otherwise from the earliest its pictures arrived against their place in it.

**A hub waits about 16 seconds for the first fragment.** A camera that answered the open and then sent nothing had its stream closed by the hub with the reason TIMEOUT, between 16 and 17 seconds after the open, on both of my hubs. A first fragment sent 15 seconds after the open was **accepted**, and its clip was kept like any other. One sent at 16 seconds was taken too, once, and I wouldn't count on it.

- Only a fragment answers the wait. An initialization segment sent at once, with no fragment behind it, changed nothing about the close.
- A fragment can't leave until all of it exists. A camera that only starts its stream when the hub asks has 15 seconds, less the length of one fragment, to produce its first picture. With four-second fragments that's about 11 seconds.
- A hub that timed out asked once more, 5 seconds after its close, while Motion Detected was still raised. After a second timeout it didn't ask again, and where motion had already cleared it didn't ask a second time at all.
- A recording that starts late carries no video from before the motion. The hub judged it as usual, and its clip showed in the Home app's timeline and played.

**In HAP-NodeJS** each tier a camera records is buffered or on demand. A tier is buffered where the camera states a prebuffer and the tier isn't recorded on
demand, and a camera that can't keep its streams open states no prebuffer, or records on demand the tiers it can't keep open. The library asks for each tier on demand at
the hub's open. A hub's recording is pulled from the best buffered tier, and opens at once on its recent video. Where every tier is on demand it's pulled from
the best tier and opens at that stream's first decodable keyframe, carrying the lead-up the plugin's stream brings, and nothing from before the open where the
stream brings none.

**In HAP-NodeJS** a camera can record a tier it offers to no viewer: a tier whose use is `'record'` is in no stream tier list and no Camera Capabilities
entry, and it is recorded and uploaded as any recorded tier, the tier a hub's recording is pulled from where it is the best buffered tier, or the best tier
where every tier is on demand. The lists a hub reads stay one for one with the tiers viewers are offered, the only shape any hub run has read.

One recording was refused outright. Its samples had been nudged by a tick to keep their decode times apart, which left some composition offsets below zero, and more than one hub closed it at once with the reason UNEXPECTED_FAILURE. The same picture and sound, cut cleanly by duration, was taken. I didn't work out which detail the hubs objected to. Give every sample its true time.

#### The Verdicts

For every fragment it analyzes, a hub writes Buffer Activity Command:

- **Start**, a 64-bit NTP timestamp. The first one equals the first fragment's `prft` time to the millisecond, and each later one adds the previous fragment's duration exactly.
- **Duration**, the fragment's own, in milliseconds.
- **Activity**: 1 for Should Record, 2 for Should Not Record.

A verdict follows its fragment by 0.26 to 0.92 seconds, most often about 0.3, and always arrives before the next fragment is sent.

#### The Upload Commands

At the first fragment it judges Should Record, a hub writes **Buffer Upload Command** with Command 1, Start: a Session ID, and a Start timestamp.

- The Start timestamp names the beginning of the fragment **before** the one that earned the verdict, which is how the clip comes to include the lead-up. When the very first fragment of a recording is the one judged Should Record, it names that fragment.
- Start and Stop are the same 64-bit NTP timestamps the verdicts carry. The guide doesn't state their unit.
- The camera answers with a Clip ID. Nothing I tried depends on its value. The hub's own Session ID, handed back, works fine.
- **Apple has indicated** that answering with the clip's own session number, the `<N>` of its `session_<N>/` folder, is fine, and that the value isn't really used at this time.
- The Start arrives 5 to 11 milliseconds after its verdict, typically two to four seconds after the motion.

**No upload command names a sensor**, and neither does a verdict. Every time a hub names stands a whole number of milliseconds from the stamp of its
recording's first fragment, to within a microsecond, even where fragments are no whole number of milliseconds long. On a camera of more than one sensor
that time is what tells two recordings apart. A hub writes a Start for each sensor's recording, each under a Session ID of its own, and on a doorbell of
two sensors each Start stood within 160 nanoseconds of its own recording's stamp.

- **In HAP-NodeJS** each recorded sensor's stamps stand apart from the others' by a fixed part of a millisecond, its place among the recorded sensors over
  their number, and a time names the sensor whose part of a millisecond it keeps.
- Told apart by that time alone, both recordings of one event were kept: each clip was **accepted** whole, and the Home app played the event with both
  lenses.

When the hub is done it writes Command 3, Stop, for the same Session ID, with a Stop timestamp and the Stop Action Finalize. The Stop timestamp names the end of the last fragment judged Should Record.

So a clip is always a run of whole fragments of the recording the hub just pulled, and a camera finds them by counting fragment durations from its first fragment's `prft` time.

- **Keep your fragments until the commands settle.** A hub closes the recording a few milliseconds _before_ it writes its last verdict, and the Stop comes 5 to 38 milliseconds after the close. A verdict, and any Start it draws, can arrive after the recording it's about has ended.
- **One recording can hold several clips.** Verdicts of record, record, record, don't, record, record, record drew a Stop when the fourth fragment was judged, and a new Start under a new Session ID when the fifth was.
- **A long recording is cut into clips of 300 seconds.** At exactly 300 seconds a hub writes Stop for the running clip, and 12 milliseconds later a Start under a new Session ID whose timestamp is that same instant.
- **Apple has indicated** that this cut is the camera's to make. A session lasts 5 minutes at most, and a camera whose recording runs longer ends the session, finalizes its playlists and starts a new session under the next number. A camera that waits is cut by the hub, as above. Make the cut yourself.
- A recording judged Should Not Record from end to end draws no upload command at all.
- **A camera that ends the recording stream itself has its clip finalized, and how it ends the stream decides what the clip keeps.** I read the first two
  forms below after ten seconds without video, with motion pulsed rather than held.
- An empty end of stream after the fragments, one zero byte marked as the end of the stream: the hub sent no acknowledgment and closed the stream with the
  reason UNEXPECTED_FAILURE 73 milliseconds later. It wrote its Stop at once and the clip was finalized, but the fragment sent just before the end was never
  judged and isn't in the clip, which the verdicts' timing above explains.
- The last fragment itself marked as the end of the stream: the hub judged that fragment Should Record, sent no acknowledgment, and closed the stream with
  the reason TIMEOUT 5.1 seconds later. It wrote its Stop at once, and the clip held every fragment of the recording. The hub then closed its data stream
  connection, set up a new one and asked for the next recording about ten seconds after the end, with motion still raised.
- The same last fragment with no pause in the video before it, the end a plugin makes: the hub judged it Should Record and kept it, and sent neither an
  acknowledgment nor a close in the next 12 seconds, when the camera closed the stream itself. The hub wrote its Stop 14 to 15 seconds after the last
  fragment, whether the camera had closed the stream 1 second or 12 seconds after it, and the clip held every fragment of the recording. With motion
  still raised it asked for the next recording about 20 seconds after the end, once. With motion cleared as the recording ended it asked for none.
  In the Home app each of those clips played to its end.
- In the Home app each of the first two clips played, and ran on into the next recording as one event, with a break where it ended.
- After Stop, a hub asks nothing more about the clip.

**In HAP-NodeJS** a recording ended by a long gap in the served tier's video, the camera's source stated away, a changed codec description or the abort
of the signal a plugin's `shouldRecord` answered sends its fragment in progress as it stands as its last fragment, marked as the end of the stream, with
nothing after it. Where no fragment is in progress, as where the stream failed before a long gap, and at the library's other ends of a recording, it
sends the empty end of stream after a fragment, or closes the stream with a reason.

**In HAP-NodeJS** the camera ends a clip itself where its next fragment would end more than 300 seconds after the clip's start, and carries the recording on at
once in a new clip. A hub's Start under a new Session ID inside that new clip joins it, and is answered its Clip ID. A level's segment goes in the clip of
the fragment its first picture falls in, and one that would end more than 300 seconds after its clip's start goes in neither clip.

I've never seen a hub write the StartAndStop command or the Pause stop action, and no hub has ever read the event queue: none subscribed to Buffer Event Sequence Number or wrote Buffer Event Command.

**A recording a hub pulled, judged and commanded leaves no clip unless the camera uploads one.** The pulled recording is the hub's analysis feed, and it supplies the picture you see in a notification and beside an event in the timeline. The clip itself is the upload.

#### Declining A Recording

A camera that won't serve a recording should say so in its answer to the `dataSend.open`, with one of HAP's protocol errors.

- **Not Allowed**: every hub in the home asks once for that motion, one after another, and none asks twice.
- **Busy**: one hub asks once, and no other hub asks.
- Either way no stream is left open, and the hubs ask again at the next motion. Four refusals in a row changed nothing about the fifth.
- Don't answer the open with success and then send an empty end of stream. In the 12 seconds I watched, a hub neither acknowledged that nor closed it, and the camera had to give up on the stream itself.

The Home app showed nothing in its timeline for a declined motion. I checked that on the form I've just told you not to use, and not on the two refusals.

### 8. Recording: The Clip Upload

A clip goes to the publishing point as HTTP Live Streaming over CMAF: playlists and media, each object its own request.

**Apple has indicated** that the upload builds on two public specifications: the DASH-IF Live Media Ingest Protocol, in its Interface 2 for HLS, and the Push AV Stream Transport cluster of the Matter 1.6.1 Application Clusters specification, its section 11.7, for the address, the methods and the paths. Both are worth reading beside this section. Where my tests found the service stricter or looser than they are, I say so.

#### The Connection

- **HTTP/2 only.** A request over HTTP/1.1 is answered 426.
- **Mutual TLS**, with the client certificate the hub issued and the key the camera made for its certificate request.
- The ordinary public root certificates verify the service. The server authority list the hub hands over completes a handshake too.
- **The method is `PUT`.** The same object sent by `POST` is answered 404 and never reaches the service. Matter's section 11.7 allows `PUT` or `POST`. This service takes `PUT` alone.
- **The `User-Agent` must read `HKSV/3.0 <software> (<vendor>; <model>; <firmware>)`**, as in `HKSV/3.0 ExampleCam-1.2.0 (Example; Model One; 4.5.6)`. A plain one is answered 400. The service doesn't hold those fields to the camera it provisioned: a made-up vendor and a vendor of `Unknown` were both accepted.
- **Apple has indicated** the form as `HKSV/3.0 <ADK_Version> (<Vendor>; <Model>; <Firmware_Version>)`. A camera that isn't built on Apple's ADK puts a unique name for its software package in the first field, made of letters, digits, dashes and underscores, as in Apple's example `HomeHelper-1.0`. The fields in the parentheses may hold spaces, dashes and underscores, and no colon, semicolon or parenthesis. The firmware field matches the camera's Firmware Revision characteristic. A software field with a slash in it, `HAP-NodeJS/2.4.0`, was **accepted**.
- **In HAP-NodeJS** the software field is `HAP-NodeJS-<version>`, and the three fields are the camera's Manufacturer, Model and Firmware Revision, with each colon, semicolon, parenthesis and character outside printable ASCII turned into a space, and `Unknown` for a field left empty.

#### The Objects

Every clip lives in a folder of its own beneath the publishing point, `session_<N>/`. Here's a whole clip of three video levels and the sound, in the order each
track sends its objects. The multivariant playlist goes first and alone. The tracks then go side by side, each sending its own media playlist, its
initialization segment and its segments in that order, one object at a time, and the closing media playlists go last.

| Order | Path Under `session_<N>/`                                                                                 | What It Is                                                                            | Content Type                    |
| ----- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------- |
| 1     | `index.m3u8`                                                                                              | The multivariant playlist.                                                            | `application/vnd.apple.mpegurl` |
| 2     | `high/index.m3u8`, `mid/index.m3u8`, `low/index.m3u8` and `audio1/index.m3u8`                             | Each track's media playlist, listing no segments yet.                                 | `application/vnd.apple.mpegurl` |
| 3     | `high/high.init`, `mid/mid.init`, `low/low.init` and `audio1/audio1.init`                                 | Each track's initialization segment.                                                  | `video/mp4`                     |
| 4     | `high/segment_1001.m4s`, `mid/segment_1001.m4s`, `low/segment_1001.m4s`, `audio1/segment_1001.m4s` and on | Each track's media segments by number, on that track's own count.                     | `video/iso.segment`             |
| 5     | `high/index.m3u8`, `mid/index.m3u8`, `low/index.m3u8` and `audio1/index.m3u8`                             | Each track's media playlist again, listing every segment and ending `#EXT-X-ENDLIST`. | `application/vnd.apple.mpegurl` |

Each of these is answered 201.

**Nothing announces a clip before its first object.** **Apple has indicated** that the service doesn't need to learn of a session before it accepts an upload, and that's what I saw: clips sent with no hub command in flight were taken, and they play.

- **The picture and the sound can share one track file, or go as a video track and an audio track with a playlist each**, as above. Both play.
- **Apple has indicated** that the sound goes in a track of its own, named `audio1`, which the multivariant playlist names on an `#EXT-X-MEDIA` line. Matter's section 11.7 says a single CMAF track shall not hold audio and video in the same segment, though it lets a segment carry both where it's configured to. The service is looser: a shared track file plays, as above. Send the sound as `audio1`.
- **A clip can carry several video levels**, each a track of its own with a stream line of its own in the multivariant playlist. A clip of several levels sent
  this way, the tracks side by side and each track's objects in order, was accepted and plays, and so was a clip whose one video track was called `mid`.
- **A level can leave a segment out.** A clip whose `mid` left out one segment, its closing playlist listing that segment's `#EXTINF` line, then `#EXT-X-GAP`,
  then its name, was accepted, every object answered 201, and plays, the Home app moving among all three levels. I sent it by hand, the hole in one level alone
  and every other track whole, the levels on one clock.
- **Every track can leave out the same segment.** A clip whose every track left out its second segment, each closing playlist listing it as its `#EXTINF`
  line, then `#EXT-X-GAP`, then its name, was accepted, every object answered 201, and plays past the hole. So did a clip whose every track left out four of
  its eight segments, two of them in a row. I sent both by hand, the levels on one clock with shared segment boundaries, every track's hole covering the same
  seconds. I haven't read what the Home app shows at a hole, or sent a clip whose first or last segment is missing from every track.
- **In HAP-NodeJS** the picture and the sound each go as a track of their own, and each tier a camera records is a video level named by its quality: Highest,
  High, Medium and Low as `highest`, `high`, `mid` and `low`. The tier a hub's recording is pulled from is listed first, then the others from Highest to Low, then
  `audio1`. A camera that records one High tier without sound sends `high` alone.
- **In HAP-NodeJS** a clip carries the tier a hub's recording is pulled from and each other level whose video is running when the clip's multivariant playlist
  goes out. A level that hasn't begun by then joins a later clip. A tier the camera records on demand is started at the hub's open, and it's in that recording's
  first clip where its stream brings a keyframe before the hub asks for the clip, which in testing a hub did 3.2 and 4.1 seconds after its open. A clip whose
  best track begins after a lower one plays, though the move up to the best track isn't always smooth. A level that ends early lists what it sent, and any gap,
  in its closing playlist, and the other tracks go on. A clip that a Pause stops and a Start resumes on a later recording carries no level past the resume: the
  first video track carries on with a discontinuity, and every level ends for the rest of that clip. No hub has been seen to pause, and this is a rule of the
  library's own.
- **In HAP-NodeJS** a segment of any track the library let go before it was sent, as it does with the oldest video when its store is full, is listed in that
  track's closing playlist under `#EXT-X-GAP` with its own duration, nothing is sent for it, and the clip goes on. A segment already on its way is sent whole.
- **In HAP-NodeJS** a clip's tracks share one connection, with one object of each track in flight. Any failure of that connection, a 503 for one object among
  them, fails every object in flight, and each of those tracks sends its object again on a new connection a second later. Each such repeat counts against its
  own track, which repeats at most twice in a clip, and a failure past that, or one a repeat can't cure, such as a 400, ends the clip.
- **Apple has indicated** the track names: `high`, `mid` and `low` for video, and `audio1` for the sound. The service doesn't hold a camera to them. Tracks called `video` and `audio`, and segments numbered from 1, were **accepted**. So were segments without the `x-extinf-duration` header my uploads carry, and playlists without `#EXT-X-PLAYLIST-TYPE:EVENT`. Matter's section 11.7 asks for segments numbered from 1001, for that header and for that tag. Use Apple's names. **In HAP-NodeJS** a level above `high` is named `highest`, a name Apple hasn't given: a clip of four levels with it, and a clip of that level alone, were **accepted** and play.
- **The media playlist's target duration can stand well above its segments' length.** Playlists that stated 15 and 40 over four-second segments were **accepted**, as were the playlists before them that stated 4 or 5, and their clips play. State one number, the same in the opening playlist and the closing one.
- A segment may be the very bytes the camera served the hub: a `prft`, a `moof` and an `mdat`. Segments that open with `styp` and `sidx` boxes are accepted as well. **Apple has indicated** that every media segment a camera uploads carries the `prft` box, holding the wall-clock time the fragment begins, and that the camera's clock should be synced from NTP sources to keep that time accurate. Every segment I've uploaded had one.
- **A camera can upload while the hub is still pulling.** Send the playlists and the initialization segment at the Start, each segment as it's produced, and the closing playlist after the Stop. There's no need to hold a clip until it's whole.

**In HAP-NodeJS** a clip's media playlists each state one target duration, the same for every track and in each playlist's opening form and its closing form: the longest segment the camera's recording can cut, which is its prebuffer plus ten seconds: 15 for a camera that buffers a tier at 5000 milliseconds, and 10 where every tier the camera records is on demand.

The playlists are in appendix A.

#### Encryption

Every media segment is sealed, whole, before it's sent. The initialization segment can be sealed the same way: a clip plays with it sealed, and it plays with it in the clear.

- **A sealed segment** is a 16-byte IV, then the AES-256-GCM ciphertext of the entire segment, then the 16-byte tag. There's no additional authenticated data. Each segment gets a fresh random IV. **Apple has indicated** that this is the AES-256-GCM method the HTTP Live Streaming draft defines, `draft-pantos-hls-rfc8216bis-22`, in its section 4.4.4.4.
- **The key is not the Camera Key itself.** It's a content key derived from it: HKDF-SHA-256 with the Camera Key as the input, an empty salt, the info `HomeKit 1.0 CMAF Content`, and 32 bytes out.
- **Apple has indicated** that the key a hub sets goes through derivation and ratcheting on a timer, and that a camera won't be able to use it directly until the rest of Apple's documentation is released. The derivation above is the part I found, and every clip sealed under it plays. I've seen no ratchet, and I can't tell you how one would advance. Expect this part of the protocol to grow.
- **The playlists say which key.** Each media playlist carries `#EXT-X-KEY:METHOD=AES-256-GCM,URI="hksv3:<identifier>.key"` beside its `#EXT-X-MAP` line, in the opening playlist and the closing one. The multivariant playlist carries the same attributes on an `#EXT-X-SESSION-KEY` line.
- **Where the key line stands says what's sealed.** After the map, the initialization segment is in the clear. Before the map, the initialization segment is sealed too. Both were **accepted**. _Untested_: a sealed initialization segment under a key line that follows the map.
- **The multivariant playlist states when the clip starts, sealed.** One line after the session key line, an `#EXT-X-SESSION-DATA` line with the ID `com.apple.encrypted-datetime.timestamp`, carries the clip's start as text sealed under the same content key. It's what places the clip in the timeline. Appendix A has its layout.
- **The identifier** is the Camera Key's key number shifted left 16 bits, with `0x4000` set in the low bits, written in hexadecimal with no prefix.
- No key is ever uploaded. The Home app supplies the key itself, by the identifier the playlist names.

This is the part of the protocol that took longest to find, because the service is no help: it answers 201 to media it can't possibly parse. A clip sealed under the wrong key, or naming its key with the wrong address, uploads perfectly and then refuses to play. Three things told me this form is right. The Home app's own player asks for a key at exactly the address a playlist names. A clip built this way plays, picture and sound, where every other form I tried showed a struck-through play button, a black picture or nothing at all. And it plays in every shape I've sent since: one track file or two, H.264 or HEVC, AAC or Opus, commanded by a hub or not, and from more than one camera's key.

The service also accepts a clip with no encryption at all, and the Home app plays it. Please don't. **Apple has indicated** that unencrypted content may still play through the Home app in customer and seed builds, and that the timeline may suffer for it, because the time of a recording is encrypted end to end. That matches what I saw: a clip without the sealed date line is placed by its arrival. HomeKit Secure Video promises recordings only your own devices can read, and the hub hands you a key for a reason. **In HAP-NodeJS** there is no unencrypted upload: a camera without a usable key declines the hub's Start and uploads nothing. Every clip's initialization segment is sealed with its media, and every clip carries the date line.

#### What The Service Answers

| Status | What It Means                                                                                                          |
| ------ | ---------------------------------------------------------------------------------------------------------------------- |
| 201    | Taken.                                                                                                                 |
| 208    | The folder already holds this object. Harmless while the folder is open.                                               |
| 400    | Refused: a plain `User-Agent`, an empty playlist, or media sent into a folder that's already closed.                   |
| 401    | The credentials were refused. A `GET` is answered this way too.                                                        |
| 404    | The request never reached the service: the wrong method, or the publishing point's own address with no session folder. |
| 413    | The segment is too large.                                                                                              |
| 426    | The request came over HTTP/1.1.                                                                                        |
| 503    | A fault on the service's side. Try the object again.                                                                   |

#### Folders

- **A folder's number belongs to the camera, and it must keep climbing**, through a renewal and a new publishing point too. A camera that started again at `session_1/` with fresh credentials had its clip refused: 208 for the multivariant playlist it had sent days before, and 400 for the first media playlist.
- **Apple has indicated** that a camera starts its session number at 1 when it's paired, raises it for every new session it begins, and stores it, because the number must be unique for each recording it uploads.
- **The closing playlist closes the folder.** After it, the folder takes no more media.
- While a folder is open, an object sent twice is answered 201 and then 208. The opening media playlist is the exception: it's replaced, and answered 201 both times.
- **A folder can be picked up again.** After a 503 on one object, the rest of the clip was accepted in the same folder half an hour later.
- **An object cut off mid-flight leaves nothing behind.** A segment whose connection dropped halfway was sent again on a new connection a second later, sealed afresh under a new IV, and answered 201. The clip plays.

#### Sizes

- **A media segment larger than about 10 MB is refused with 413.** I measured the limit between 9.10 MB, accepted, and 11.92 MB, refused. For scale, four seconds at the guide's highest 4K bitrate is about 2.5 MB.
- HEVC clips at 1920 by 1080 and at 3840 by 2160 are accepted and play. So is a camera's own stream passed straight through, untouched, at a size the guide doesn't list.
- Opus sound plays, and so does AAC-LC. A `CODECS` attribute naming Opus is taken. Both play in a track of their own as well as inside the video's.

#### What The Home App Does With A Clip

- **A clip is placed in the timeline at the time its sealed date line states**, to the second. Clips whose lines stated times ten, fifteen and twenty minutes before they were sent stood at those times, and a camera's own clips stood at the start of their video, lead-up included. _Inferred_: it's the Home app that reads the line. The service takes a clip that carries it as it takes any other.
- **Without that line, a clip is placed at the moment its first object arrives**, and nothing else moves it: not the times in its `prft` boxes, not an `#EXT-X-PROGRAM-DATE-TIME` line, not the timestamps of the hub's command. A clip sent ten minutes after its command stood ten minutes late.
- The Home app ties a hub's event to an uploaded recording that starts within 5.0 seconds of where it expects one. A clip with no date line is dated by its arrival, which puts it later than the hub's own reckoning of where the recording began, and one event whose expected start fell eight seconds before the upload arrived was dropped. State the clip's start, and start uploading the moment the Start comes.
- Clips that overlap in time show as one clip, and so do two clips that meet end to end, as a cut at 300 seconds leaves them. Either way the one clip played with a brief stutter where its second clip begins.
- **A clip of several video levels plays, and the Home app steps between them.** Levels whose keyframes and segment boundaries differ played on one clock, and
  so did a clip whose other levels began after its first, which the Home app started on that first level, and one whose level ended early.
- **A clip needs nothing from the camera to play.** It plays while the camera is switched off.
- The timeline shows the clips of whichever recording path the camera's current services belong to. A camera that moves from HAP's older recording to HKSV3 seems to lose its old clips, and gets them back if it returns. They're hidden, not deleted.
- **Before you doubt an upload, restart things.** More than once the Home app showed a fresh clip's event and played nothing until the app was restarted. Once a single phone showed a clip as a black picture, while another device played it, until that phone was restarted.

**In HAP-NodeJS** a clip's upload is given 15 seconds after its recording ends to finish. A process that exits sooner loses the end of the clip.

### 9. Snapshots

A camera that publishes the new services is asked for its snapshots over the HomeKit Data Stream, and only there. HAP's older `/resource` request is never used for such a camera. Neither Apple's guide nor HAP describes this exchange.

**The request** is `dataSend.open` with the type `ipcamera.snapshot`, the target `controller` and the reason `snapshot`. Its metadata carries `imageWidth`
and `imageHeight`, usually a `reason`, and `sensorUUID`, the 16 bytes of the sensor whose picture it wants, on a camera of one sensor too. Every open seen
named the first sensor.

**In HAP-NodeJS** a snapshot shows the sensor its open names, and the first sensor where it names none or one the camera doesn't list.

**The reply** is shaped like one chunk of a recording:

- Answer the open with status 0.
- Send one data event whose packet carries the picture, a JPEG, with `dataSequenceNumber` 1, `dataChunkSequenceNumber` 1, `isLastDataChunk` true and `dataTotalSize`, and with `endOfStream` true.
- The asker acknowledges the stream, and the Home app shows the picture.

What to expect:

- Two sizes are asked for: 1280 by 720 while a viewer at home has the camera on screen, about every ten seconds, and 640 by 360 for a viewer who's away. A hub fetches snapshots on behalf of a viewer who is away.
- On an iPhone, a camera's tile in the Home app is drawn from snapshots, not from a live stream.
- The reply I tested carried no `dataType` field.
- A doorbell press brings a burst: eleven snapshots inside five seconds.
- **There's no fallback.** A request that goes unanswered is closed about five seconds later, and no snapshot shows. A camera that lists the new services and doesn't serve snapshots this way shows none at all.
- The picture in a motion notification is not a snapshot. It's a frame of the recording the hub pulled.

### 10. Doorbells

A doorbell is a camera with HAP's Doorbell service on the same accessory. A press is a single press on Programmable Switch Event, which viewers subscribe to.

- **A press brings a recording by itself.** With no motion raised, a hub opened a data stream and asked for a recording 50 milliseconds after a press, commanded an upload, and kept the clip. The new services carry no list of recording triggers, and none is needed.
- A press brings the alert's snapshots at once, as section 9 describes.
- A doorbell records on motion exactly as a camera does.
- On iOS 27.3 a doorbell with two sensors shows each sensor, and a hub asks for a recording of each, as section 2 describes. Before 27.3 it showed one
  view, the first sensor's.

### 11. Refusals And Failures In One Place

What the far end does when a camera says no, or gets something wrong.

| What The Camera Does                                                                                                                  | What Comes Back                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Refuses Setup Endpoints with a Status of Error, its Status Active reading false                                                       | At home the Home app shows the camera as in use, and asks again about every three seconds while the camera is on screen.                                       |
| Refuses WebRTC Solicit Offer with a Status of Error                                                                                   | From away the Home app shows the last picture, frozen, or the camera crossed out. The hub asks again, at anything from not at all to dozens of times a second. |
| Answers its stream services' reads and writes with HAP status -70402                                                                  | The Home app shows No Response, at home and from away, and asks far less often.                                                                                |
| Offers a video section with no SSRC, a single-stream video section with no rid line and no header extensions, or AAC in place of Opus | The session is ended unanswered, within a second.                                                                                                              |
| Offers a rid line with no restrictions, or Opus written `opus/48000/2` with no format parameters                                      | The offer is answered, and the hub ends the session within seconds.                                                                                            |
| Sends video without SFrame, or under the four-byte tag                                                                                | The session is kept, nothing is shown, and the hub ends it at about a minute.                                                                                  |
| Puts a stream ID on its RTP packets                                                                                                   | The viewer refuses every video packet. The hub ends the session at about a minute.                                                                             |
| Stamps each tier on a clock of its own                                                                                                | The viewer plays the first tier it takes, and discards every frame of the next.                                                                                |
| Stops one tier of a view from away while sending the others                                                                           | A viewer on another tier sees nothing change. One on that tier moves to another tier or freezes on it.                                                         |
| Stops every picture of a view from away, its sound going on                                                                           | The hub ends the session about 36 seconds after the last picture, and solicits a new one at once.                                                              |
| Ends a view at home's session, with an RTCP BYE or without                                                                            | The view freezes and stays open. The iPhone starts a new session about 30 seconds after the last picture.                                                      |
| Resumes a view at home's stream in the same session within that time                                                                  | The picture comes back in the same view.                                                                                                                       |
| Advertises an H.264 tier                                                                                                              | Sessions start, keyframe requests come several times a second, and no picture is ever shown.                                                                   |
| Sends a keyframe stamped the same as the last picture it sent                                                                         | The viewer doesn't take it, and keeps asking until the stream's next keyframe.                                                                                 |
| Serves a recording without `prft` boxes                                                                                               | The hub pulls it to a normal close, writes no verdict and no command, and nothing is kept.                                                                     |
| Refuses a recording with Not Allowed                                                                                                  | Every hub in the home asks once for that motion.                                                                                                               |
| Refuses a recording with Busy                                                                                                         | One hub asks once.                                                                                                                                             |
| Answers a recording's open with success, then an empty end of stream                                                                  | The hub neither acknowledges nor closes it.                                                                                                                    |
| Ends a recording after its fragments with an empty end of stream                                                                      | The hub closes it with UNEXPECTED_FAILURE at once, and the fragment sent just before the end is left out of the clip.                                          |
| Declines a snapshot, or doesn't answer one                                                                                            | The stream is closed, and no snapshot shows.                                                                                                                   |
| Uploads nothing after a Start                                                                                                         | No clip appears, whatever the hub decided.                                                                                                                     |
| Uploads over HTTP/1.1, by `POST`, or with a plain `User-Agent`                                                                        | 426, 404 and 400.                                                                                                                                              |
| Reuses a session folder's number                                                                                                      | 208 for the multivariant playlist, and 400 for the media.                                                                                                      |
| Uploads a segment larger than about 10 MB                                                                                             | 413 for that segment.                                                                                                                                          |
| Uploads a clip sealed under the wrong key, or naming its key at the wrong address                                                     | 201 for every object, and a clip that stands in the timeline and won't play.                                                                                   |

### 12. Open Points

These are the questions whose answers would change what you build, or explain something your users will see. For every one of them, a working camera was confirmed without the answer.

**Provisioning and credentials**

- _Untested_: how long a publishing point stays good, and what else can spoil it. Uploads were accepted 34 and 99 hours after an address was written. Once, though, a camera's kept credentials were refused with a 401 after a short spell in the legacy form, and I don't know why, or how the hub knew to provision it again.
- _Untested_: what happens to a clip that's still uploading when a hub provisions the camera again. The worst case is the end of one clip.
- _Untested_: whether the session folder count starts over when a camera is unpaired and paired again. **Apple has indicated** that the number starts at 1 at pairing and must be unique for each recording uploaded. A count that keeps climbing through an unpairing keeps every number unique, and a camera that started again at `session_1/` with fresh credentials had its clip refused, as section 8 says. Keep counting.
- _Untested_: a pairing that has never held a certificate, given the new services without a change of Firmware Revision. Every camera I upgraded this way had been provisioned at least once before. _Inferred_: it's provisioned like any other.

**Recording**

- _Untested_: what a hub's analysis counts as worth keeping. A person walking into view turns the verdict, and so does a moving shape. One still, dark picture was also judged worth recording, and I can't say why.
- _Untested_: the exact segment size limit, somewhere between 9.10 and 11.92 MB.
- _Untested_: why some clips open late. Two clips of a camera's own stream, passed through at more than twice the guide's highest bitrate for its size, opened at their second segment, though they play whole when you seek back. One ordinary 60-second clip opened 24 seconds in. Clips at the guide's bitrates otherwise open at their start.
- _Untested_: what makes the join of two clips rough. A pair that met exactly and a pair that shared four seconds each played with a brief stutter at the join.
- _Untested_: the StartAndStop command and the Pause stop action, which no hub has written.
- _Untested_: whether a doorbell press over a perfectly still picture makes a hub keep a clip. Mine had something moving in view.
- _Untested_: the key ratchet. **Apple has indicated** that the Camera Key is derived and ratcheted on a timer, and hasn't yet published how.
- _Untested_: a media segment uploaded without a `prft` box.

**Live views**

- _Untested_: a Solicit Offer that carries Options, asking for SFrame or refusing it. The guide defines the field and no hub has sent it. _Inferred_: seal, and return a key, regardless.
- _Untested_: any network but mine. Every view from away left one home network, where host candidates were enough.
- _Untested_: six WebRTC sessions at once, which the guide requires. Two devices watching together share one session, and I never had more than a few.
- _Untested_: a request to resend a lost packet. None has ever arrived.
- _Untested_: a second sensor's view on any device but an iPhone, and a plain camera of two sensors, rather than a doorbell, on iOS 27.3.
- _Untested_: motion zones. I publish the service, and I haven't tested what a hub writes to it.
- _Untested_: the Privacy Mode Active answer to a Solicit Offer, which the guide defines. I've only refused with Error.
- _Untested_: how talkback from away sounds when a camera plays it as it arrives. Everything I listened to had been laid end to end first.

## Appendices

### A. Field Layouts

#### The `prft` Box

The producer reference time box that goes in front of every fragment of a recording. All numbers are big-endian.

| Bytes    | Field              | Value                                                             |
| -------- | ------------------ | ----------------------------------------------------------------- |
| 0 to 3   | Size               | 32                                                                |
| 4 to 7   | Type               | `prft`                                                            |
| 8        | Version            | 1                                                                 |
| 9 to 11  | Flags              | 24                                                                |
| 12 to 15 | Reference track ID | The video track's ID.                                             |
| 16 to 23 | NTP timestamp      | The clock time the fragment begins, as a 64-bit NTP timestamp.    |
| 24 to 31 | Media time         | The fragment's first decode time, in the video track's timescale. |

#### Timestamps In The Hub's Commands

Start in Buffer Activity Command, and Start and Stop in Buffer Upload Command, are 64-bit NTP timestamps: seconds since 1900 in the upper 32 bits, and the fraction of a second in the lower 32. Duration in Buffer Activity Command is in milliseconds.

#### A Sealed Media Segment

| Bytes             | Field                                                                               |
| ----------------- | ----------------------------------------------------------------------------------- |
| 0 to 15           | IV, random, fresh for each segment.                                                 |
| 16 to the last 17 | AES-256-GCM ciphertext of the whole segment, with no additional authenticated data. |
| The last 16       | Authentication tag.                                                                 |

```text
content key    = HKDF-SHA-256(key: Camera Key, salt: empty, info: "HomeKit 1.0 CMAF Content", 32 bytes)
key identifier = (key number << 16) | 0x4000, written in hexadecimal
key address    = "hksv3:" || key identifier || ".key"
```

#### The Playlists

A multivariant playlist, for a clip of three video levels and an audio track:

```text
#EXTM3U
#EXT-X-VERSION:11
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-SESSION-KEY:METHOD=AES-256-GCM,URI="hksv3:3a94c1f07be24000.key"
#EXT-X-SESSION-DATA:DATA-ID="com.apple.encrypted-datetime.timestamp",VALUE="<the clip's start, sealed>"

#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Camera Audio",DEFAULT=YES,CHANNELS="1",URI="audio1/index.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1824000,AVERAGE-BANDWIDTH=1724000,RESOLUTION=1920x1080,CODECS="hvc1.1.6.L120.b0,Opus",AUDIO="aud"
high/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=824000,AVERAGE-BANDWIDTH=792000,RESOLUTION=1280x720,CODECS="hvc1.1.6.L93.b0",AUDIO="aud"
mid/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=214000,AVERAGE-BANDWIDTH=204000,RESOLUTION=640x360,CODECS="hvc1.1.6.L63.b0",AUDIO="aud"
low/index.m3u8
```

**Apple has indicated** this same form with a sample of its own, for a 2K camera in 16:9: version 11, the sound on an `#EXT-X-MEDIA` line, and three video levels, `high` at 2560 by 1440, `mid` at 1920 by 1080 and `low` at 640 by 360, each naming the audio group.

**In HAP-NodeJS** each video level has a stream line of its own, stating its own size and codec. In a clip with sound every line names the audio group,
and the first alone names `Opus`. Each line states its tier's bitrates as the camera states them, its peak as `BANDWIDTH` and its average as
`AVERAGE-BANDWIDTH`, each with the sound's stated bitrate added, as RFC 8216 sums them for a variant that names an audio group. Here the tiers state 1800
and 1700, 800 and 768, and 190 and 180 kbps, and the sound 24 kbps. Every line's figures are known before any byte is sent.

A video track's media playlist, as it reads when the clip closes, with the initialization segment sealed. The opening one is the same down to the `#EXT-X-MAP`
line, and stops there. With the initialization segment in the clear, the `#EXT-X-KEY` line follows the map. A level's media playlist reads the same under its
own name, listing its own segments and their own lengths.

```text
#EXTM3U
#EXT-X-VERSION:11
#EXT-X-TARGETDURATION:15
#EXT-X-MEDIA-SEQUENCE:1001
#EXT-X-PLAYLIST-TYPE:EVENT
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-KEY:METHOD=AES-256-GCM,URI="hksv3:3a94c1f07be24000.key"
#EXT-X-MAP:URI="high.init"
#EXTINF:4.000000,
segment_1001.m4s
#EXTINF:4.000000,
segment_1002.m4s
#EXT-X-ENDLIST
```

The value of the date line is the base64, with padding, of this JSON, its fields in this order:

```text
{"method":"AES-256-GCM","iv":"<base64>","ciphertext":"<base64>","tag":"<base64>","kid":"<key identifier>"}
```

- The plaintext is the clip's start as ISO 8601 text in UTC, such as `2026-01-15T18:30:05.321Z`. Whole seconds and milliseconds were both **accepted**.
- It's sealed as a segment is: AES-256-GCM under the clip's content key, with a fresh 16-byte IV, a 16-byte tag and no additional authenticated data. Here the IV, the ciphertext and the tag travel apart, each in base64.
- The `kid` is the key identifier as the key's address spells it, in lowercase hexadecimal, without `hksv3:` and `.key`.
- _Untested_: a start later than the clip's arrival, and how far back a start may reach. Twenty minutes back was placed.

A clip names the sensor it came from with one more line in the multivariant playlist, directly after the date line. On a camera of more than one sensor
it's **required**: on iOS 27.3 the Home app showed "No Recording" for a clip without it, and played a clip that differed by that line alone. On a camera of
one sensor it's **not required**, and such a clip plays without it. The UUID is in capitals:

```text
#EXT-X-SESSION-DATA:DATA-ID="com.apple.homekit.sensor-id",VALUE="<the sensor's UUID>"
```

#### The Byte In Front Of An SFrame Payload

| Value  | Meaning                                        |
| ------ | ---------------------------------------------- |
| `0x80` | The first packet of a ciphertext.              |
| `0x00` | A middle packet.                               |
| `0x40` | The last packet.                               |
| `0xC0` | The only packet: the whole ciphertext is here. |

#### Key IDs

| Key                                      | Form                                                                                 |
| ---------------------------------------- | ------------------------------------------------------------------------------------ |
| A clip's content key                     | The Camera Key's key number, shifted left 16 bits, with `0x4000` in the low sixteen. |
| A viewer's receive key, written by a hub | 64 bits, with `0x8000` in the low sixteen.                                           |
| The camera's own SFrame key              | 64 bits of the camera's choosing. Mine carry `0x8000` in the low sixteen.            |

### B. A Worked Offer

An offer for a camera of three tiers, with made-up addresses, credentials and SSRCs. Lines every WebRTC stack writes for itself are left as they'd ordinarily appear.

```text
v=0
o=- 4611731400430051336 2 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 0 1 2 3
m=video 9 UDP/TLS/RTP/SAVPF 99
c=IN IP4 0.0.0.0
a=mid:0
a=sendonly
a=rtcp-mux
a=setup:actpass
a=ice-ufrag:Zq3x
a=ice-pwd:u1Hc9mWq0fTn2RkV7yLbXe4d
a=fingerprint:sha-256 4A:1F:...:9C
a=rtpmap:99 H265/90000
a=rtcp-fb:99 nack
a=rtcp-fb:99 nack pli
a=rtcp-fb:99 ccm fir
a=extmap:1 urn:ietf:params:rtp-hdrext:sdes:mid
a=extmap:2 urn:ietf:params:rtp-hdrext:sdes:rtp-stream-id
a=rid:1 send max-width=1920;max-height=1080;max-fps=30;max-br=1700000
a=simulcast:send 1
a=ssrc:2890137601 cname:camera
a=candidate:1 1 udp 2130706431 192.0.2.10 50112 typ host
m=video 9 UDP/TLS/RTP/SAVPF 99
a=mid:1
a=sendonly
a=rtpmap:99 H265/90000
a=rid:2 send max-width=1280;max-height=720;max-fps=30;max-br=768000
a=simulcast:send 2
a=ssrc:1177460482 cname:camera
m=video 9 UDP/TLS/RTP/SAVPF 99
a=mid:2
a=sendonly
a=rtpmap:99 H265/90000
a=rid:3 send max-width=640;max-height=360;max-fps=15;max-br=180000
a=simulcast:send 3
a=ssrc:3406022915 cname:camera
m=audio 9 UDP/TLS/RTP/SAVPF 110
a=mid:3
a=sendonly
a=rtpmap:110 opus/48000
a=fmtp:110 minptime=20;useinbandfec=0
a=ssrc:902114308 cname:camera
```

The second and third video sections and the audio section repeat the transport, feedback and extension lines of the first. They're left out here to keep the example readable. Notice that the four SSRCs differ in their low sixteen bits.

The answer that comes back keeps the four sections. What's worth recognizing in it:

```text
a=group:BUNDLE 0 1 2 3
a=ice-lite
m=video 9 UDP/TLS/RTP/SAVPF 99
a=recvonly
a=setup:active
a=rtcp-mux
a=rtcp-rsize
a=rtpmap:99 H265/90000
a=fmtp:99
a=rid:1 recv
a=simulcast:recv 1
a=end-of-candidates
```

Ahead of `a=end-of-candidates` come two host candidates for the relay, on one address in Apple's 17.0.0.0/8 block: one on a UDP port that changes from view to view, and one on TCP port 80.

### C. Timings I Observed

All from my home, my network and my hubs. They show the pace of things and promise nothing.

| From                                  | To                                                                | Time                                                      |
| ------------------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------- |
| Pairing                               | The hub's first round of settings                                 | Within 2 seconds                                          |
| The first provisioning write          | The fourth                                                        | Within 2 seconds                                          |
| Provisioning                          | Recording switched on                                             | 6 to 7 seconds                                            |
| Motion Detected                       | The hub's connection                                              | About 150 milliseconds                                    |
| Motion Detected                       | The hub's request for a recording                                 | Usually 50 to 250 milliseconds                            |
| A fragment sent                       | Its verdict                                                       | 0.26 to 0.92 seconds, most often about 0.3                |
| A Should Record verdict               | The Start command                                                 | 5 to 11 milliseconds                                      |
| Motion Detected                       | The Start command                                                 | Typically 2 to 4 seconds                                  |
| The hub's request for a recording     | Its TIMEOUT close, when no fragment comes                         | 16 to 17 seconds                                          |
| A recording that timed out            | The hub's second request, with motion still raised                | 5 seconds                                                 |
| An empty end of stream after video    | The hub's UNEXPECTED_FAILURE close                                | 73 milliseconds                                           |
| A last fragment after a pause         | The hub's TIMEOUT close                                           | 5.1 seconds                                               |
| A last fragment with no pause         | The hub's close                                                   | None in 12 seconds, when the camera closed the stream     |
| A last fragment with no pause         | The hub's Stop                                                    | 14 to 15 seconds                                          |
| A camera's end after a pause          | The hub's next request                                            | 8 to 10 seconds                                           |
| A camera's end with no pause          | The hub's next request, with motion still raised                  | 19 to 20 seconds                                          |
| The hub closing a recording           | The Stop command                                                  | 5 to 38 milliseconds                                      |
| A clip's Start                        | A forced cut to a new clip, the hub's or the camera's own         | The hub's at 300 seconds, the camera's at most 300        |
| A viewer at home reading the database | Its Setup Endpoints write                                         | 50 to 70 milliseconds                                     |
| A view's Start at home                | Its first keyframe request, when it isn't handed a keyframe first | 50 to 80 milliseconds                                     |
| A lost packet at home                 | A keyframe request                                                | Usually within 0.1 seconds                                |
| Solicit Offer                         | The answer                                                        | Usually 0.12 to 0.25 seconds                              |
| The answer                            | The viewer's first key                                            | Usually 0.2 to 0.5 seconds. As long as 40                 |
| A viewer's key                        | Keyframe requests on the smallest, middle and largest tier        | Within about 1 second, 1 to 2 seconds, and 5 to 6 seconds |
| A lost packet from away               | A keyframe request                                                | 0.3 to 1.2 seconds                                        |
| A session's keys removed              | The session ended                                                 | Usually 0.2 seconds                                       |
| A session with no picture             | The hub ending it                                                 | About a minute                                            |
| An unanswered snapshot request        | Its stream closed                                                 | About 5 seconds                                           |
| A certificate issued                  | Its expiry                                                        | 60 days                                                   |

## Acknowledgments

Thank you to the people who tested the betas and shared what they found. In particular:

- **seydx**, for reaching out to Apple about the recording upload and sharing the answers that shaped section 8.
