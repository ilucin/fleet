import { describe, expect, it } from 'vitest'

import { addReplies, clearQueue, finishItem, interruptItem, newTrack, startItem, type Reply, type VoiceTrack } from './voiceQueue'

const r = (text: string, ts: number | null): Reply => ({ text, ts })
const texts = (t: VoiceTrack) => t.queue.map((q) => q.text)

/** Read the head to its end, as the player does. */
function readHead(t: VoiceTrack): [VoiceTrack, string] {
  const head = t.queue[0]
  return [finishItem(startItem(t, head.id), head.id), head.text]
}

describe('newTrack', () => {
  it('queues nothing that was there when voice mode came on', () => {
    expect(newTrack([r('a', 1), r('b', 2)]).queue).toEqual([])
  })
  it('queues the replies after `since` (heard through), in order', () => {
    expect(texts(newTrack([r('a', 1), r('b', 5), r('c', 6)], 4))).toEqual(['b', 'c'])
    expect(newTrack([r('b', 5)], 4, { read: false }).queue).toEqual([])
  })
})

describe('addReplies', () => {
  it('queues each new reply once, in order, without cutting the one being read', () => {
    let t = newTrack([r('old', 1)])
    t = addReplies(t, [r('old', 1), r('answer', 2)])
    t = startItem(t, t.queue[0].id)
    // A background agent finishes: the session speaks again while the answer is read.
    t = addReplies(t, [r('old', 1), r('answer', 2), r('agent done', 3)])
    expect(texts(t)).toEqual(['answer', 'agent done'])
    expect(t.reading).toBe(t.queue[0].id)
    // The same poll again changes nothing (and keeps the object).
    expect(addReplies(t, [r('old', 1), r('answer', 2), r('agent done', 3)])).toBe(t)
    let heard: string
    ;[t, heard] = readHead(t)
    expect(heard).toBe('answer')
    ;[t, heard] = readHead(t)
    expect(heard).toBe('agent done')
    expect(t.queue).toEqual([])
    // Already read: never queued again.
    expect(addReplies(t, [r('answer', 2), r('agent done', 3)]).queue).toEqual([])
  })

  it('queues several replies that land in one poll', () => {
    const t = addReplies(newTrack([r('a', 1)]), [r('a', 1), r('b', 2), r('c', 3)])
    expect(texts(t)).toEqual(['b', 'c'])
  })

  it('takes a grown reply as the same item while it waits', () => {
    let t = addReplies(newTrack([r('a', 1)]), [r('a', 1), r('Part one.', 2)])
    t = addReplies(t, [r('a', 1), r('Part one.\n\nPart two.', 3)])
    expect(texts(t)).toEqual(['Part one.\n\nPart two.'])
  })

  it('queues only the added text of a reply whose reading had begun', () => {
    let t = addReplies(newTrack([]), [r('Part one.', 2)])
    t = startItem(t, t.queue[0].id)
    t = addReplies(t, [r('Part one.\n\nPart two.', 3)])
    expect(texts(t)).toEqual(['Part one.', 'Part two.'])
    // It grows again before its added text is read: that item takes the rest.
    t = addReplies(t, [r('Part one.\n\nPart two.\n\nThree.', 4)])
    expect(texts(t)).toEqual(['Part one.', 'Part two.\n\nThree.'])
  })

  it('reads an identical reply that is new (another time) as new', () => {
    const t = addReplies(newTrack([r('Done.', 1)]), [r('Done.', 1), r('Done.', 9)])
    expect(texts(t)).toEqual(['Done.'])
  })

  it('never queues older replies that come into the window (load earlier)', () => {
    const t = addReplies(newTrack([r('b', 2)]), [r('a', 1), r('b', 2)])
    expect(t.queue).toEqual([])
  })

  it('when the window moved past every known reply, queues only newer ones', () => {
    const t = addReplies(newTrack([r('a', 1)]), [r('x', 0), r('b', 2), r('c', 3)])
    expect(texts(t)).toEqual(['b', 'c'])
  })

  it('with replies not read aloud, knows them without queueing', () => {
    let t = addReplies(newTrack([r('a', 1)]), [r('a', 1), r('b', 2)], { read: false })
    expect(t.queue).toEqual([])
    t = addReplies(t, [r('a', 1), r('b', 2), r('c', 3)])
    expect(texts(t)).toEqual(['c'])
  })
})

describe('playback marks', () => {
  const base = () => addReplies(newTrack([]), [r('a', 1), r('b', 2)])

  it('an interrupted reading stays first, to be read again', () => {
    let t = base()
    const id = t.queue[0].id
    t = interruptItem(startItem(t, id), id)
    expect(t.reading).toBeNull()
    expect(texts(t)).toEqual(['a', 'b'])
  })

  it('a stale end of an earlier reading changes nothing', () => {
    let t = base()
    const [a, b] = t.queue.map((q) => q.id)
    t = startItem(finishItem(startItem(t, a), a), b) // skipped a, b now reads
    expect(interruptItem(t, a)).toBe(t)
    expect(finishItem(t, a)).toBe(t)
  })

  it('stop clears what waits', () => {
    const t = clearQueue(startItem(base(), base().queue[0].id))
    expect(t.queue).toEqual([])
    expect(t.reading).toBeNull()
  })
})
