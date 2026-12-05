import { describe, expect, it } from 'vitest'

import type { Session } from '@/api/types'

import { isUnread, localSettled, unreadCount } from './unread'

const row = (over: Partial<Session> = {}): Session => ({ session_id: 'a', host: 'laptop', status: 'idle', ...over }) as Session

describe('isUnread', () => {
  it('follows the row the host stamped', () => {
    expect(isUnread(row({ unread: true, replied_at: 20 }))).toBe(true)
    expect(isUnread(row({ unread: false, replied_at: 20 }))).toBe(false)
    // An older server or CLI: no stamp, never unread.
    expect(isUnread(row())).toBe(false)
    expect(isUnread(null)).toBe(false)
  })

  it('a local mark wins until a newer reply comes', () => {
    // Opened at reply 20: read, though the poll still says unread.
    expect(isUnread(row({ unread: true, replied_at: 20 }), 20)).toBe(false)
    // A reply after the mark: unread again.
    expect(isUnread(row({ unread: true, replied_at: 30 }), 20)).toBe(true)
    expect(isUnread(row({ unread: false, replied_at: null }), 20)).toBe(false)
  })
})

describe('localSettled', () => {
  it('once the row carries a mark at least as new', () => {
    expect(localSettled(row({ read_at: 25 }), 20)).toBe(true)
    expect(localSettled(row({ read_at: 20 }), 20)).toBe(true)
    expect(localSettled(row({ read_at: 10 }), 20)).toBe(false)
    expect(localSettled(row({ read_at: null }), 20)).toBe(false)
  })
})

describe('unreadCount', () => {
  it('counts rows, with local marks applied', () => {
    const key = (s: Session) => `${s.host}/${s.session_id}`
    const rows = [row({ session_id: 'a', unread: true, replied_at: 5 }), row({ session_id: 'b', unread: true, replied_at: 9 }), row({ session_id: 'c' })]
    expect(unreadCount(rows, new Map(), key)).toBe(2)
    expect(unreadCount(rows, new Map([['laptop/a', 5]]), key)).toBe(1)
  })
})
