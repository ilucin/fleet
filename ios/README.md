# Fleet for iOS

A native SwiftUI client of the Fleet web server, for the phone: the session list (grouped as in
the web UI's list, unread sessions marked with a heavier title and an accent dot, `N unread` in
the header), Paused and Closed sections under it (why each ended, Peek to read the conversation
read-only, Resume), a session's chat (renderer + composer, attachments, AskUserQuestion answers),
voice (record → `/api/transcribe` → send; voice mode reads replies aloud through `/api/speak`, in order,
see below), meetings (see below) and a
details sheet (connections, brief; snooze, Pause and Close). Opening an unread chat marks it read on
its host, as the web UI does. Everything else stays in the web UI.

It is only a client: it talks to one Fleet web server (`http://<host>:7777` over the tailnet, or the
host's `https://….ts.net` name), which proxies `/api/hosts/:host/…` to the other hosts. With
`web.auth` on, give it the token (sent as `Authorization: Bearer`).

Why native: voice is the main phone use, and the mic is ready before the tap. The audio session is
activated and a recorder prepared when a chat opens, so a tap starts recording at once. Tap to
start and tap to stop, or hold to talk.

## Voice mode

As in the web UI (spec: `plain/internal/clients/ios-input.plain` → §iosin.read-aloud and the rest):

- **Queue.** Every voice-mode session has a reading queue (`Features/Voice/VoiceQueue.swift`, pure, a
  port of `web/ui/src/lib/voiceQueue.ts` with the same tests in `FleetTests`). Each new final reply
  is read to its end before the next one starts, so a background agent's reply waits instead of
  cutting the answer off. A reply that grows stays one item. `Load older` reads nothing.
- **Controls.** Tapping the mic stops the reading and empties the queue. Skip (⏭) goes to the next
  reply, and the hint shows `Speaking (N more queued)`. Turning the speaker switch (`Read replies
  aloud`) off, or leaving voice mode, drops the queue.
- **Elsewhere.** Only the chat on screen speaks. When another voice-mode session replies, a banner
  `<title> replied — tap to listen` shows at the top of every screen. Tapping it opens the session
  and reads what came since. The banner doesn't mark the session read; opening it does.
- **Notifications.** In the background, a voice-mode session that replies while it isn't the
  one on screen posts a local notification. Tapping it opens the session and reads the waiting
  replies. In the foreground the banner does this job, because a system banner would say the same
  thing twice. Permission is asked the first time voice mode is turned on.

### Voice mode in the background: the limits

There is no push (APNs): notifications come only from the app's own polling, so they work only
while iOS lets the app run.

- After leaving the app, a background task keeps the list poll going for its grace time,
  usually about 30 s. A voice-mode session that answers in that window is notified.
- While a reply is read aloud, the `audio` background mode keeps the app running. The open chat
  keeps polling and reading its queue in order, and other sessions are still notified. Each
  reading holds a background task, so the step to the next queued reply isn't cut.
- After that iOS suspends the app, and nothing is polled or notified. On return, the banner shows
  what replied meanwhile. A longer wait would need push from the server, or audio played only to
  stay awake, which App Review rejects. Neither is used.
- The Simulator freezes on the first reading when the Mac never granted it microphone access
  (CoreAudio waits on the input device). This isn't an app bug: grant access, or test on a device.

## Meetings

The phone records a meeting like the web UI does (plain: `internal/clients/ios-meetings`,
`internal/features/meetings`): `Meeting` in a session's details, or the `New meeting` button of the
list (spawns a `meeting-HHMM` session). `Features/Meetings/MeetingRecorder.swift` records AAC segments
of about 30 s cut at a pause and uploads each to `/api/memos/recordings/<rec>/segments/<n>`; the server
transcribes them and pushes the transcript to the session. The chat shows the meeting bar: `Ask` pauses
the recording, takes the question by voice (or typed), waits for the answer and reads it aloud (switch
on the bar), then records again. One meeting at a time; it goes on in the background (audio mode).
Unlike the web, segments are not kept on disk: a segment whose upload keeps failing for five minutes,
or the app being killed, loses that audio.

## Live voice

When the server's `live` feature is active (`web.features.live`, plain: `internal/clients/ios-live`,
`internal/features/live`), a chat's toolbar has a Live voice button (radio waves): a meeting without
the memo. `Features/Live/LiveRecorder.swift` records AAC segments of the chunk length (slider 10–60 s,
`fleet.live.chunkSec`), cut at the first pause after it, and uploads each to the memo segment route;
the server gives the session the transcript through its prompt queue, and the session answers in the
chat. The bar above the composer has the mic switch, the chunk slider, the read-aloud switch
(`fleet.live.speak`, on by default: replies are read with the mic paused, `.` replies never),
Hold/Answer and X (uploads the last segment, then ends it). One Live per device: it goes on on other
screens (its row tops the session list) and in the background while the mic records.

The Simulator has no mic to talk into: a Debug build takes recorded audio instead, e.g.
`-openSession <host>/<id> -liveAuto YES -liveFeed q1.wav,q2.wav -liveFeedGap 6` (paths on the Mac).

## Requirements

- Xcode 27 (iOS 18+ deployment target)
- [XcodeGen](https://github.com/yonaskolb/XcodeGen): `brew install xcodegen`

## Run

```sh
scripts/run.sh                 # generate the project, build, launch in the Simulator
scripts/test.sh                # unit tests (FleetTests) in the Simulator
xcodegen generate && open Fleet.xcodeproj
```

`Fleet.xcodeproj` is generated: edit `project.yml`. In the Simulator `http://localhost:7777` reaches
the Mac's own server. Launch with `-openSession <host>/<session_id>` to open a chat directly, or
`-peekFirst YES` to Peek the newest Paused (else Closed) entry (screenshots, debugging). Other
defaults can be set the same way, e.g. `-appearance light -list.host <host> -list.pausedOpen YES`.

## TestFlight

Signing uses an App Store Connect API key, so it runs headless (over ssh) with no Xcode account.
Put the ids in `ios/Local.env` (gitignored; see the header of `scripts/testflight.sh`), then:

```sh
scripts/testflight.sh
```

The team id and key ids never go in the repo: `Local.env`, or `Config/Local.xcconfig` for
`DEVELOPMENT_TEAM` when building to a device from Xcode.

## Layout

```
Fleet/
  App/            entry point
  Core/           API client and models, app state (list polling, grouping), Keychain
  Features/       Setup, Sessions (list, Paused / Closed, Peek), Chat (screen, messages, Markdown, composer),
                  Voice (recorder, speaker, reading queue, banner, notifications), Meetings, Live (Live voice), Details
FleetTests/      unit tests of the pure logic (scripts/test.sh)
```

Polling as the web UI: the list every 5 s, Paused / Closed every 30 s, an open chat every 3 s, all
only while the app is in the foreground (with a session in voice mode, a little longer: see Voice mode in
the background).
