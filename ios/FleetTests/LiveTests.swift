import XCTest
@testable import Fleet

/// The same cases as web/ui/src/lib/live.test.ts: both clients follow one rule set.
final class LiveTests: XCTestCase {
    private let rec = "20261217-140000-ab12"
    private func user(_ text: String, queued: Bool? = nil) -> Message {
        Message(role: nil, kind: "user", text: text, ts: nil, final: nil, name: nil, args: nil, id: nil,
                questions: nil, answers: nil, declined: nil, queued: queued)
    }
    private func reply(_ text: String, _ ts: Double, final: Bool? = true) -> Message {
        Message(role: nil, kind: "assistant", text: text, ts: ts, final: final, name: nil, args: nil, id: nil,
                questions: nil, answers: nil, declined: nil, queued: nil)
    }

    func testCountsOnlyALouderVoiceAsSpeechWhileAReplyIsRead() {
        XCTAssertEqual(Live.voiceLevel(reading: false), Meetings.silenceLevel)
        XCTAssertEqual(Live.voiceLevel(reading: true), Live.bargeLevel)
        XCTAssertGreaterThan(Live.bargeLevel, Meetings.silenceLevel)
    }

    func testSendNowWaitsForNewSpeechWhileTheLastAnswerIsAwaited() {
        XCTAssertTrue(Live.maySend(answering: false, spokeSinceAsk: false))
        XCTAssertFalse(Live.maySend(answering: true, spokeSinceAsk: false))
        XCTAssertTrue(Live.maySend(answering: true, spokeSinceAsk: true))
    }

    func testClampsTheChunkSliderTo10To60SecondsInStepsOf5() {
        XCTAssertEqual(Live.clampChunk(nil), Live.chunkDefault)
        XCTAssertEqual(Live.chunkDefault, 20)
        XCTAssertEqual(Live.clampChunk(7), 10)
        XCTAssertEqual(Live.clampChunk(23), 25)
        XCTAssertEqual(Live.clampChunk(90), 60)
        XCTAssertEqual(Live.clampChunk(.nan), 20)
    }

    func testCutsAtTheFirst1_5SecondPauseAfterTheChunkLengthAtTheLengthPlus30SecondsAtTheLatest() {
        let s = Date(timeIntervalSince1970: 0)
        let min: TimeInterval = 20, max = min + Live.chunkGrace, pause = Live.pause
        XCTAssertEqual(max, 50)
        XCTAssertFalse(Meetings.shouldCut(now: s + 19, startedAt: s, quietSince: s + 17, min: min, max: max, pause: pause))
        // A 300 ms or 1 s breath mid-thought does not cut.
        XCTAssertFalse(Meetings.shouldCut(now: s + 22.4, startedAt: s, quietSince: s + 22, min: min, max: max, pause: pause))
        XCTAssertFalse(Meetings.shouldCut(now: s + 23, startedAt: s, quietSince: s + 22, min: min, max: max, pause: pause))
        XCTAssertTrue(Meetings.shouldCut(now: s + 23.5, startedAt: s, quietSince: s + 22, min: min, max: max, pause: pause))
        XCTAssertFalse(Meetings.shouldCut(now: s + 49.9, startedAt: s, quietSince: nil, min: min, max: max, pause: pause))
        XCTAssertTrue(Meetings.shouldCut(now: s + 50, startedAt: s, quietSince: nil, min: min, max: max, pause: pause))
    }

    func testReadsAReplyOnlyOnceTheUserHasBeenQuietFor1_5SecondsOrAtOnceWithTheMicOff() {
        let now = Date(timeIntervalSince1970: 10)
        XCTAssertFalse(Live.mayRead(micOn: true, quietSince: nil, now: now))
        XCTAssertFalse(Live.mayRead(micOn: true, quietSince: now - 1, now: now))
        XCTAssertTrue(Live.mayRead(micOn: true, quietSince: now - 1.5, now: now))
        XCTAssertTrue(Live.mayRead(micOn: false, quietSince: nil, now: now))
    }

    func testReadsTheRepliesAfterTheBriefNeverDotNorTheBriefsOwnReplyNorOneSeen() {
        let msgs = [
            user("earlier"),
            reply("before Live", 1),
            user("[Fleet live \(rec) · start]\nThe user now talks to you"),
            reply(".", 2),
            user("[Fleet live \(rec) · transcript 14:00:00–14:00:20]\n[14:00:00] provjeri PR"),
            reply(".", 3),
            reply("a note", 4, final: false),
            user("[Fleet live \(rec) · ask]\n[14:00:20] šta misliš?"),
            reply("Gledam PR, javim za minutu.", 5),
        ]
        let fresh = Live.newReplies(rec, msgs, seen: [])
        XCTAssertEqual(fresh.map(\.text), ["Gledam PR, javim za minutu."])
        XCTAssertTrue(Live.newReplies(rec, msgs, seen: Set(fresh.map(\.key))).isEmpty)
        XCTAssertTrue(Live.newReplies("20261217-150000-cd34", msgs, seen: []).isEmpty)
    }

    func testLabelsLivePromptsInTheChat() {
        XCTAssertEqual(Meetings.label(Meetings.parse("[Fleet live \(rec) · start]\nx")!), "Live voice started")
        XCTAssertEqual(Meetings.label(Meetings.parse("[Fleet live \(rec) · end] Live voice ended.")!), "Live voice ended")
        XCTAssertEqual(Meetings.label(Meetings.parse("[Fleet live \(rec) · ask]\n[14:00:20] a")!), "Answer")
        XCTAssertEqual(Meetings.label(Meetings.parse("[Fleet live \(rec) · transcript 14:00:00–14:00:20]\n[14:00:00] a")!), "Transcript 14:00:00–14:00:20")
        XCTAssertEqual(Meetings.parse("[Fleet live \(rec) · start]")?.live, true)
        XCTAssertEqual(Meetings.parse("[Fleet meeting \(rec) · start]")?.live, false)
    }

    func testHidesOnlyAnExactDotReply() {
        XCTAssertTrue(Meetings.isSilentReply(reply(" .\n", 1)))
        XCTAssertFalse(Meetings.isSilentReply(reply("..", 1)))
        XCTAssertFalse(Meetings.isSilentReply(user(".")))
    }

    func testFindsTheBriefWrappedAsPastedTextOrStartsAtTheFirstLivePrompt() {
        let msgs = [
            user("<pasted_content id=\"4144\">\n[Fleet live \(rec) · start]\nThe user now talks to you\n</pasted_content id=\"4144\">"),
            reply(".", 2),
            user("[Fleet live \(rec) · transcript 14:00:00–14:00:20]\n[14:00:00] provjeri PR"),
            reply("Pokrenuo sam agenta.", 3),
        ]
        XCTAssertEqual(Live.newReplies(rec, msgs, seen: []).map(\.text), ["Pokrenuo sam agenta."])
        XCTAssertEqual(Live.newReplies(rec, Array(msgs[2...]), seen: []).map(\.text), ["Pokrenuo sam agenta."])
        let ask = [user("<pasted_content id=\"a1\">\n[Fleet live \(rec) · ask]\n[14:00:20] šta misliš?\n</pasted_content id=\"a1\">"), reply("Mislim da da.", 5)]
        XCTAssertEqual(Meetings.askCount(rec, ask), 1)
    }

    func testSeesTheAnswerToALiveAsk() {
        let msgs = [
            user("[Fleet live \(rec) · start]\nbrief"),
            reply(".", 1),
            user("[Fleet live \(rec) · ask]\n[14:00:20] koliko bugova?"),
            reply("Zatvorili ste 12 bugova.", 2),
        ]
        XCTAssertEqual(Meetings.askCount(rec, msgs), 1)
        XCTAssertEqual(Meetings.askAnswer(rec, msgs, idle: true, before: 0), "Zatvorili ste 12 bugova.")
        XCTAssertNil(Meetings.askAnswer(rec, msgs, idle: true, before: 1))
    }

    func testStatusLineAndHoldAnswer() {
        XCTAssertEqual(Live.status(.init()), "Listening")
        XCTAssertEqual(Live.status(.init(micOn: false)), "Mic paused")
        XCTAssertEqual(Live.status(.init(held: true)), "Holding — not sent yet")
        XCTAssertEqual(Live.status(.init(answering: true, held: true)), "Fleet is answering…")
        XCTAssertEqual(Live.status(.init(reading: true, answering: true, micOn: false)), "Reading the reply")
        XCTAssertFalse(Live.showsAnswer(held: false, micOn: true))
        XCTAssertTrue(Live.showsAnswer(held: true, micOn: true))
        XCTAssertTrue(Live.showsAnswer(held: false, micOn: false))
    }
}
