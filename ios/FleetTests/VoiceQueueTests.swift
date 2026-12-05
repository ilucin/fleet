import XCTest
@testable import Fleet

/// The same cases as web/ui/src/lib/voiceQueue.test.ts: both clients follow one rule set.
final class VoiceQueueTests: XCTestCase {
    private func r(_ text: String, _ ts: Double?) -> VoiceReply { VoiceReply(text: text, ts: ts) }
    private func texts(_ t: VoiceTrack) -> [String] { t.queue.map(\.text) }

    /// Read the head to its end, as the player does.
    private func readHead(_ t: VoiceTrack) -> (VoiceTrack, String) {
        let head = t.queue[0]
        return (t.starting(head.id).finishing(head.id), head.text)
    }

    // MARK: new track

    func testQueuesNothingThatWasThereWhenVoiceModeCameOn() {
        XCTAssertEqual(VoiceTrack(replies: [r("a", 1), r("b", 2)]).queue, [])
    }

    func testQueuesTheRepliesAfterSinceInOrder() {
        XCTAssertEqual(texts(VoiceTrack(replies: [r("a", 1), r("b", 5), r("c", 6)], since: 4)), ["b", "c"])
        XCTAssertEqual(VoiceTrack(replies: [r("b", 5)], since: 4, read: false).queue, [])
    }

    // MARK: adding

    func testQueuesEachNewReplyOnceInOrderWithoutCuttingTheOneBeingRead() {
        var t = VoiceTrack(replies: [r("old", 1)])
        t = t.adding([r("old", 1), r("answer", 2)])
        t = t.starting(t.queue[0].id)
        // A background agent finishes: the session speaks again while the answer is read.
        t = t.adding([r("old", 1), r("answer", 2), r("agent done", 3)])
        XCTAssertEqual(texts(t), ["answer", "agent done"])
        XCTAssertEqual(t.reading, t.queue[0].id)
        XCTAssertEqual(t.more, 1)
        // The same poll again changes nothing.
        XCTAssertEqual(t.adding([r("old", 1), r("answer", 2), r("agent done", 3)]), t)
        var heard: String
        (t, heard) = readHead(t)
        XCTAssertEqual(heard, "answer")
        (t, heard) = readHead(t)
        XCTAssertEqual(heard, "agent done")
        XCTAssertEqual(t.queue, [])
        // Already read: never queued again.
        XCTAssertEqual(t.adding([r("answer", 2), r("agent done", 3)]).queue, [])
    }

    func testQueuesSeveralRepliesThatLandInOnePoll() {
        let t = VoiceTrack(replies: [r("a", 1)]).adding([r("a", 1), r("b", 2), r("c", 3)])
        XCTAssertEqual(texts(t), ["b", "c"])
    }

    func testTakesAGrownReplyAsTheSameItemWhileItWaits() {
        var t = VoiceTrack(replies: [r("a", 1)]).adding([r("a", 1), r("Part one.", 2)])
        t = t.adding([r("a", 1), r("Part one.\n\nPart two.", 3)])
        XCTAssertEqual(texts(t), ["Part one.\n\nPart two."])
    }

    func testQueuesOnlyTheAddedTextOfAReplyWhoseReadingHadBegun() {
        var t = VoiceTrack(replies: []).adding([r("Part one.", 2)])
        t = t.starting(t.queue[0].id)
        t = t.adding([r("Part one.\n\nPart two.", 3)])
        XCTAssertEqual(texts(t), ["Part one.", "Part two."])
        // It grows again before its added text is read: that item takes the rest.
        t = t.adding([r("Part one.\n\nPart two.\n\nThree.", 4)])
        XCTAssertEqual(texts(t), ["Part one.", "Part two.\n\nThree."])
    }

    func testReadsAnIdenticalReplyThatIsNewAsNew() {
        let t = VoiceTrack(replies: [r("Done.", 1)]).adding([r("Done.", 1), r("Done.", 9)])
        XCTAssertEqual(texts(t), ["Done."])
    }

    func testNeverQueuesOlderRepliesThatComeIntoTheWindow() {
        let t = VoiceTrack(replies: [r("b", 2)]).adding([r("a", 1), r("b", 2)])
        XCTAssertEqual(t.queue, [])
    }

    func testWhenTheWindowMovedPastEveryKnownReplyQueuesOnlyNewerOnes() {
        let t = VoiceTrack(replies: [r("a", 1)]).adding([r("x", 0), r("b", 2), r("c", 3)])
        XCTAssertEqual(texts(t), ["b", "c"])
    }

    func testWithRepliesNotReadAloudKnowsThemWithoutQueueing() {
        var t = VoiceTrack(replies: [r("a", 1)]).adding([r("a", 1), r("b", 2)], read: false)
        XCTAssertEqual(t.queue, [])
        t = t.adding([r("a", 1), r("b", 2), r("c", 3)])
        XCTAssertEqual(texts(t), ["c"])
    }

    // MARK: playback marks

    private func base() -> VoiceTrack { VoiceTrack(replies: []).adding([r("a", 1), r("b", 2)]) }

    func testAnInterruptedReadingStaysFirst() {
        var t = base()
        let id = t.queue[0].id
        t = t.starting(id).interrupting(id)
        XCTAssertNil(t.reading)
        XCTAssertEqual(texts(t), ["a", "b"])
    }

    func testAStaleEndOfAnEarlierReadingChangesNothing() {
        var t = base()
        let (a, b) = (t.queue[0].id, t.queue[1].id)
        t = t.starting(a).finishing(a).starting(b) // skipped a, b now reads
        XCTAssertEqual(t.interrupting(a), t)
        XCTAssertEqual(t.finishing(a), t)
    }

    func testStopClearsWhatWaits() {
        let t = base().starting(base().queue[0].id).cleared()
        XCTAssertEqual(t.queue, [])
        XCTAssertNil(t.reading)
    }
}
