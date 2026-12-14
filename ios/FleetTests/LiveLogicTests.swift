import XCTest
@testable import Fleet

/// The same cases as web/ui/src/lib/live.test.ts: both clients follow one rule set.
final class LiveLogicTests: XCTestCase {
    func testParsesTheLinesOfAStreamedAnswerAndSkipsBrokenOnes() {
        XCTAssertEqual(LiveLogic.parseLine(#"{"type":"decision","rule":"question"}"#), .decision(rule: "question"))
        XCTAssertEqual(LiveLogic.parseLine(#"{"type":"sentence","text":"Da."}"#), .sentence("Da."))
        XCTAssertNil(LiveLogic.parseLine("not json"))
        XCTAssertNil(LiveLogic.parseLine(""))
        guard case .done(let d)? = LiveLogic.parseLine(#"{"type":"done","rule":"instruction","say":"Radim.","task":"run the tests","queued":true,"ms":{"rule":1,"ttft":600,"firstSentence":null,"talker":900,"total":950}}"#) else {
            return XCTFail("no done")
        }
        XCTAssertEqual(d.rule, "instruction")
        XCTAssertEqual(d.task, "run the tests")
        XCTAssertEqual(d.ms("ttft"), 600)
        XCTAssertNil(d.ms("firstSentence"))
    }

    func testTakesItsOwnReplyComingBackAsEchoNotAShortOrADifferentUtterance() {
        let spoken = ["Napravio sam promjenu u konfiguraciji i otvorio pull request."]
        XCTAssertTrue(LiveLogic.isEcho("napravio sam promjenu u konfiguraciji", spoken: spoken))
        XCTAssertFalse(LiveLogic.isEcho("Šta si napravio, jel čekaš mene nešto?", spoken: spoken))
        XCTAssertFalse(LiveLogic.isEcho("Da sam", spoken: spoken))
    }

    func testListsTheMarksOfSilenceStillAhead() {
        XCTAssertEqual(LiveLogic.marksAfter([2500, 800, 1200], silentMs: 900), [1200, 2500])
        XCTAssertEqual(LiveLogic.marksAfter([800], silentMs: 3000), [])
    }

    func testBuildsTheLatencyRecordFromTheTurnMomentsAndTheServerTimings() {
        let done = LiveDone(rule: "question", say: "Da.", task: nil, error: nil,
                            ms: ["rule": 30, "ttft": 600, "firstSentence": 750, "talker": 1200, "total": 1300])
        let rec = LiveLogic.latencyRecord(.init(speechStopped: 1.0, transcript: 1.4, called: 1.9, decision: 1.95, firstSentence: 2.7, firstAudio: 3.3),
                                          done: done, speak: true)
        XCTAssertEqual(rec["rule"] as? String, "question")
        XCTAssertEqual(rec["spoke"] as? Bool, true)
        XCTAssertEqual(rec["task"] as? Bool, false)
        for (k, v) in ["speechToTranscript": 400, "transcriptToCall": 500, "callToDecision": 50, "talkerFirstWord": 600,
                       "callToFirstSentence": 800, "firstSentenceToAudio": 600, "speechStopToFirstAudio": 2300] {
            XCTAssertEqual(rec[k] as? Int, v, k)
        }
        let silent = LiveLogic.latencyRecord(.init(speechStopped: nil, transcript: nil, called: 0, decision: 0.005),
                                             done: LiveDone(rule: "answer-now", say: "", task: nil, error: nil, ms: [:]), speak: false)
        XCTAssertTrue(silent["speechStopToFirstAudio"] is NSNull)
    }

    func testTurnsSamplesInto16BitPCM() {
        let pcm = [Float(0), 1, -1, 2].withUnsafeBufferPointer { LiveLogic.pcm16($0) }
        let ints = pcm.withUnsafeBytes { Array($0.bindMemory(to: Int16.self)) }.map { Int16(littleEndian: $0) }
        XCTAssertEqual(ints, [0, 32767, -32767, 32767])
    }
}
