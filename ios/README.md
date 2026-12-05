# Fleet for iOS

A native SwiftUI client of the Fleet web server, for the phone: the session list (grouped as in
the web UI's list, unread sessions marked with a heavier title and an accent dot, `N unread` in
the header), Paused and Closed sections under it (why each ended, Peek to read the conversation
read-only, Resume), a session's chat (renderer + composer, attachments, AskUserQuestion answers),
voice (record → `/api/transcribe` → send; voice mode reads replies aloud through `/api/speak`) and a
details sheet (connections, brief; snooze, Pause and Close). Opening an unread chat marks it read on
its host, as the web UI does. Everything else stays in the web UI.

It is only a client: it talks to one Fleet web server (`http://<host>:7777` over the tailnet, or the
host's `https://….ts.net` name), which proxies `/api/hosts/:host/…` to the other hosts. With
`web.auth` on, give it the token (sent as `Authorization: Bearer`).

Why native: voice is the main phone use, and the mic is ready before the tap. The audio session is
activated and a recorder prepared when a chat opens, so a tap starts recording at once. Tap to
start and tap to stop, or hold to talk.

## Requirements

- Xcode 27 (iOS 18+ deployment target)
- [XcodeGen](https://github.com/yonaskolb/XcodeGen): `brew install xcodegen`

## Run

```sh
scripts/run.sh                 # generate the project, build, launch in the Simulator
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
                  Voice (recorder, speaker), Details
```

Polling as the web UI: the list every 5 s, Paused / Closed every 30 s, an open chat every 3 s, all
only while the app is in the foreground.
