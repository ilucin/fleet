import { useCallback, useEffect, useRef, useState } from 'react'

import { api } from '@/api/client'
import { applyTalkEvents, mapTitle, mapVoiceHint, readMapView, runMapCommand, viewSig, type TalkAgent, type TalkEvent, type TalkMessage, type TalkSession, type TalkStatus } from '@/lib/archTalk'

const WAIT_MS = 20_000

/**
 * A conversation with an agent about the map in `frame` (plain/internal/core/architecture-maps.plain):
 * connect starts it on the map's host, a long poll streams its events, the agent's map commands run
 * in the frame (and are acknowledged with what the map then shows), and the person's view is
 * reported as it changes, so the agent always knows what is selected and on screen.
 */
export function useArchTalk({ host, archId, name, frame, onAnswer }: { host: string; archId: string; name: string; frame: React.RefObject<HTMLIFrameElement | null>; onAnswer?: (m: TalkMessage) => void }) {
  const [agents, setAgents] = useState<TalkAgent[] | null>(null)
  const [session, setSession] = useState<TalkSession | null>(null)
  const [messages, setMessages] = useState<TalkMessage[]>([])
  const [status, setStatus] = useState<TalkStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [caption, setCaption] = useState<{ text: string; at: number } | null>(null)
  const [connecting, setConnecting] = useState<TalkAgent['id'] | null>(null)
  // what the transcriber should expect: read from the map when the conversation starts
  const [hint, setHint] = useState<string | null>(null)
  const sid = useRef<string | null>(null)
  const onAnswerRef = useRef(onAnswer)
  useEffect(() => {
    onAnswerRef.current = onAnswer
  }, [onAnswer])

  useEffect(() => {
    const ac = new AbortController()
    api
      .archTalkInfo(host, archId, { signal: ac.signal })
      .then((r) => setAgents(r.agents))
      .catch((err) => {
        if (!ac.signal.aborted) setError((err as Error).message)
      })
    return () => ac.abort()
  }, [host, archId])

  const view = useCallback(() => readMapView(frame.current?.contentWindow), [frame])

  // The poll loop and the map commands of one conversation.
  useEffect(() => {
    if (!session) return
    const id = session.id
    sid.current = id
    let alive = true
    let after = 0
    let msgs: TalkMessage[] = []
    let chain = Promise.resolve()
    const handle = (events: TalkEvent[]) => {
      for (const e of events) {
        if (e.type === 'status') setStatus(e.status)
        if (e.type === 'status' && e.status === 'error') setError(e.error ?? 'the agent stopped')
        if (e.type === 'map') {
          const note = typeof e.args?.note === 'string' && e.args.note ? e.args.note : null
          if (note) setCaption({ text: note, at: Date.now() })
          // one at a time, in order: each answers with what the map shows after it
          chain = chain.then(async () => {
            let err: string | null = null
            try {
              await runMapCommand(frame.current?.contentWindow, e)
            } catch (x) {
              err = (x as Error).message
            }
            await api.archTalkAck(host, archId, id, e.cmd, err, view()).catch(() => {})
          })
        }
      }
      const next = applyTalkEvents(msgs, events, (x) => mapTitle(frame.current?.contentWindow, x))
      for (const e of events) {
        if (e.type === 'turn' && e.phase === 'end') {
          const m = next.find((x) => x.role === 'agent' && x.turn === e.turn)
          if (m) onAnswerRef.current?.(m)
        }
      }
      msgs = next
      setMessages(next)
    }
    void (async () => {
      while (alive) {
        try {
          const r = await api.archTalkEvents(host, archId, id, after, WAIT_MS)
          if (!alive) return
          if (r.events.length) {
            after = r.events[r.events.length - 1].seq
            handle(r.events)
          }
          setSession(r.session)
          setStatus(r.session.status)
          if (r.session.status === 'closed') return
        } catch (err) {
          if (!alive) return
          setError((err as Error).message)
          if ((err as { status?: number }).status === 404) {
            setStatus('closed')
            return
          }
          await new Promise((res) => setTimeout(res, 1500))
        }
      }
    })()
    // what the person sees, when it changes
    let last = ''
    const t = setInterval(() => {
      const v = view()
      const sig = viewSig(v)
      if (sig && sig !== last) {
        last = sig
        void api.archTalkView(host, archId, id, v).catch(() => {})
      }
    }, 600)
    return () => {
      alive = false
      clearInterval(t)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one loop per conversation
  }, [session?.id, host, archId])

  // Leaving the screen ends the conversation (its process stops).
  useEffect(
    () => () => {
      if (sid.current) void api.archTalkClose(host, archId, sid.current, { keepalive: true }).catch(() => {})
    },
    [host, archId],
  )

  const connect = useCallback(
    async (agent: TalkAgent['id']) => {
      setError(null)
      setConnecting(agent)
      try {
        if (sid.current) await api.archTalkClose(host, archId, sid.current).catch(() => {})
        sid.current = null
        setMessages([])
        setCaption(null)
        setHint(mapVoiceHint(frame.current?.contentWindow, name))
        const s = await api.archTalkStart(host, archId, { agent })
        setStatus(s.status)
        setSession(s)
      } catch (err) {
        setError((err as Error).message)
      } finally {
        setConnecting(null)
      }
    },
    [host, archId, frame, name],
  )

  const disconnect = useCallback(async () => {
    const id = sid.current
    sid.current = null
    setSession(null)
    setStatus(null)
    setMessages([])
    setCaption(null)
    if (id) await api.archTalkClose(host, archId, id).catch(() => {})
  }, [host, archId])

  const send = useCallback(
    async (text: string) => {
      const id = sid.current
      if (!id || !text.trim()) return
      setError(null)
      try {
        await api.archTalkSend(host, archId, id, text.trim(), view())
      } catch (err) {
        setError((err as Error).message)
        throw err
      }
    },
    [host, archId, view],
  )

  const interrupt = useCallback(() => {
    if (sid.current) void api.archTalkInterrupt(host, archId, sid.current).catch(() => {})
  }, [host, archId])

  return { agents, session, messages, status, error, caption, connecting, hint, connect, disconnect, send, interrupt }
}
