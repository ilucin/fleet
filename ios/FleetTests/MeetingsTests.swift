import XCTest
@testable import Fleet

/// The same cases as web/ui/src/lib/meetings.test.ts and segmentCut.test.ts.
final class MeetingsTests: XCTestCase {
    private func m(_ kind: String, _ text: String, final: Bool? = nil, queued: Bool? = nil) -> Message {
        Message(role: nil, kind: kind, text: text, ts: nil, final: final, name: nil, args: nil, id: nil,
                questions: nil, answers: nil, declined: nil, queued: queued)
    }
    private let rec = "20261207-101500-ab12"

    func testParsesEachPromptKind() {
        XCTAssertEqual(Meetings.parse("[Fleet meeting \(rec) · start]\nYou are in a meeting")?.kind, .start)
        let t = Meetings.parse("[Fleet meeting \(rec) · transcript 10:15:00–10:15:30]\n[10:15:02] hello")
        XCTAssertEqual(t?.kind, .transcript)
        XCTAssertEqual(t?.from, "10:15:00")
        XCTAssertEqual(t?.to, "10:15:30")
        XCTAssertEqual(Meetings.parse("[Fleet meeting \(rec) · ask]\n[10:16:00] x\nQuestion: what was the budget?")?.question, "what was the budget?")
        XCTAssertEqual(Meetings.parse("[Fleet meeting \(rec) · end]")?.kind, .end)
        XCTAssertNil(Meetings.parse("hello"))
        XCTAssertNil(Meetings.parse("[Fleet meeting \(rec) · other]"))
    }

    func testLabels() {
        XCTAssertEqual(Meetings.label(Meetings.parse("[Fleet meeting \(rec) · transcript 10:15:00–10:15:30]")!), "Transcript 10:15:00–10:15:30")
        XCTAssertEqual(Meetings.label(Meetings.parse("[Fleet meeting \(rec) · ask]\nQuestion: why?")!), "Ask · why?")
        XCTAssertEqual(Meetings.label(Meetings.parse("[Fleet meeting \(rec) · ask]")!), "Ask")
        XCTAssertEqual(Meetings.label(Meetings.parse("[Fleet meeting \(rec) · end]")!), "Meeting ended")
    }

    func testRecIdMatchesTheServersFormat() {
        let id = Meetings.recId()
        XCTAssertNotNil(id.range(of: #"^\d{8}-\d{6}-[a-z0-9]{4}$"#, options: .regularExpression), id)
    }

    func testSessionName() {
        let d = Calendar.current.date(from: DateComponents(year: 2026, month: 12, day: 7, hour: 9, minute: 5))!
        XCTAssertEqual(Meetings.sessionName(d), "meeting-0905")
    }

    func testCutsAtAPauseAfterTheShortestAndAlwaysAtTheLongest() {
        let s = Date(timeIntervalSince1970: 1000)
        XCTAssertFalse(Meetings.shouldCut(now: s + 20, startedAt: s, quietSince: s + 10))
        XCTAssertFalse(Meetings.shouldCut(now: s + 26, startedAt: s, quietSince: nil))
        XCTAssertFalse(Meetings.shouldCut(now: s + 26, startedAt: s, quietSince: s + 25.9))
        XCTAssertTrue(Meetings.shouldCut(now: s + 26, startedAt: s, quietSince: s + 25.6))
        XCTAssertTrue(Meetings.shouldCut(now: s + 35, startedAt: s, quietSince: nil))
    }

    func testAskAnswerWaitsForANewAskIdleAndAFinalReply() {
        let ask = "[Fleet meeting \(rec) · ask]\nQuestion: q"
        var list = [m("user", ask), m("assistant", "first", final: true)]
        XCTAssertEqual(Meetings.askCount(rec, list), 1)
        XCTAssertNil(Meetings.askAnswer(rec, list, idle: true, before: 1))
        list += [m("user", ask, queued: true)]
        XCTAssertNil(Meetings.askAnswer(rec, list, idle: true, before: 1))
        list = [m("user", ask), m("assistant", "first", final: true), m("user", ask),
                m("assistant", "looking", final: false), m("assistant", "the answer", final: true)]
        XCTAssertNil(Meetings.askAnswer(rec, list, idle: false, before: 1))
        XCTAssertEqual(Meetings.askAnswer(rec, list, idle: true, before: 1), "the answer")
        // Answer: the transcript goes on after the ask; the turn right after it is the answer.
        list += [m("user", "[Fleet meeting \(rec) · transcript 10:20:00–10:20:30]\n[10:20:01] more"), m("assistant", "listening", final: true)]
        XCTAssertEqual(Meetings.askAnswer(rec, list, idle: false, before: 1), "the answer")
        XCTAssertNil(Meetings.askAnswer(rec, [m("user", ask), m("user", "[Fleet meeting \(rec) · transcript 10:20:00–10:20:30]")], idle: true, before: 0))
    }
}
