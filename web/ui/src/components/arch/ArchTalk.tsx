import { BotIcon, Loader2Icon, MicIcon, PowerIcon, SendHorizontalIcon, SquareIcon, Volume2Icon, VolumeXIcon, XIcon } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import { Markdown } from '@/components/Markdown'
import { SpeakButton } from '@/components/SpeakButton'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import type { useArchTalk } from '@/hooks/useArchTalk'
import { useSettings } from '@/hooks/useSettings'
import { useSpeechPlayer } from '@/hooks/useSpeechPlayer'
import { useVoice } from '@/hooks/useVoice'
import { MAP_MOVES, type TalkMessage } from '@/lib/archTalk'
import { cn } from '@/lib/utils'

type Talk = ReturnType<typeof useArchTalk>

const STATUS: Record<string, { label: string; dot: string }> = {
  starting: { label: 'starting', dot: 'bg-amber-500 animate-pulse' },
  warming: { label: 'warming up', dot: 'bg-amber-500 animate-pulse' },
  ready: { label: 'ready', dot: 'bg-emerald-500' },
  busy: { label: 'answering', dot: 'bg-sky-500 animate-pulse' },
  closed: { label: 'ended', dot: 'bg-muted-foreground' },
  error: { label: 'stopped', dot: 'bg-destructive' },
}

const SUGGESTIONS = ['What does this talk to?', 'What am I looking at?', 'Walk me through a use case']

/**
 * The side panel of a conversation about the map: pick an agent, then talk (typed or spoken). The
 * answers stream in, and the map follows: each move the agent makes is a chip under its answer.
 */
export function ArchTalk({ talk, name, onClose, className }: { talk: Talk; name: string; onClose: () => void; className?: string }) {
  const { agents, session, messages, status, error, connecting, connect, disconnect, send, interrupt } = talk
  const [text, setText] = useState('')
  const [readAloud, setReadAloud] = useState(false)
  const speech = useSpeechPlayer()
  const { dictation: voiceEnabled } = useSettings()
  const list = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const busy = status === 'busy'
  const live = session && status !== 'closed' && status !== 'error'

  // A spoken question gets its answer read aloud (Read aloud keeps it on for typed ones too).
  const spoken = useRef(false)
  const voice = useVoice({
    label: 'Map talk',
    hint: talk.hint ?? `architecture map of ${name}`,
    confirm: true,
    onText: async (t) => {
      spoken.current = true
      speech.unlock()
      await send(t)
    },
  })
  const recording = voice.state === 'recording'
  const transcribing = voice.state === 'transcribing'
  const lastDone = [...messages].reverse().find((m) => m.role === 'agent' && m.done)
  const spokenKey = useRef<string | null>(null)
  useEffect(() => {
    if (!lastDone || lastDone.error || !lastDone.text.trim() || spokenKey.current === lastDone.key) return
    spokenKey.current = lastDone.key
    if ((spoken.current || readAloud) && speech.available) void speech.speak(lastDone.text, lastDone.key)
    spoken.current = false
  }, [lastDone, readAloud, speech])

  useEffect(() => {
    list.current?.scrollTo({ top: list.current.scrollHeight })
  }, [messages])
  useEffect(() => {
    if (status === 'ready') input.current?.focus()
  }, [status])

  const submit = async (t = text) => {
    if (!t.trim() || !live) return
    spoken.current = false
    setText('')
    try {
      await send(t)
    } catch {
      setText(t)
    }
  }

  const s = status ? STATUS[status] : null
  const lastMs = session?.turns.length ? session.turns[session.turns.length - 1] : null

  return (
    <aside aria-label="Talk to an agent" className={cn('flex min-h-0 flex-col border-l bg-background', className)}>
      <div className="flex min-h-10 items-center gap-2 border-b px-3 py-1.5 text-sm">
        <BotIcon className="size-4 shrink-0 text-muted-foreground" />
        {session ? (
          <>
            <span className="font-medium">{session.label}</span>
            <span className="truncate text-xs text-muted-foreground">{session.model ?? 'default model'}</span>
            {s ? (
              <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground" title={session.warmMs ? `warmed up in ${(session.warmMs / 1000).toFixed(1)} s` : undefined}>
                <i className={cn('size-2 rounded-full', s.dot)} />
                {s.label}
              </span>
            ) : null}
            <span className="flex-1" />
            {lastMs?.ttft != null ? (
              <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums" title="Last answer: first word · first map move · done">
                {(lastMs.ttft / 1000).toFixed(1)} s
              </span>
            ) : null}
            <Button variant="ghost" size="icon-xs" title={readAloud ? 'Stop reading answers aloud' : 'Read answers aloud'} aria-pressed={readAloud} onClick={() => setReadAloud((v) => !v)}>
              {readAloud ? <Volume2Icon /> : <VolumeXIcon />}
            </Button>
            <Button variant="ghost" size="icon-xs" title="Disconnect the agent" onClick={() => void disconnect()}>
              <PowerIcon />
            </Button>
          </>
        ) : (
          <>
            <span className="font-medium">Talk to an agent</span>
            <span className="flex-1" />
          </>
        )}
        <Button variant="ghost" size="icon-xs" title="Close the panel" aria-label="Close the panel" onClick={onClose}>
          <XIcon />
        </Button>
      </div>

      {!session ? (
        <div className="space-y-3 p-4 text-sm">
          <p className="text-muted-foreground">Ask about the map of {name}. The agent answers in a sentence or two and moves the map to what it mentions. It runs on this map’s host, with the map’s tools only.</p>
          <div className="grid gap-2">
            {(agents ?? []).map((a) => (
              <Button key={a.id} variant="outline" className="justify-start" disabled={!a.available || connecting != null} onClick={() => void connect(a.id)} title={a.available ? undefined : `${a.label} is not installed on this host`}>
                {connecting === a.id ? <Loader2Icon className="animate-spin" /> : <BotIcon />}
                {a.label}
                <span className="ml-auto text-xs text-muted-foreground">{a.available ? (a.model ?? 'its default model') : 'not installed'}</span>
              </Button>
            ))}
            {!agents && !error ? <p className="text-xs text-muted-foreground">Asking the host which agents it has…</p> : null}
          </div>
          {error ? <p className="text-xs text-destructive">{error}</p> : null}
        </div>
      ) : (
        <>
          <div ref={list} className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3 text-sm" aria-live="polite">
            {messages.length === 0 ? (
              <div className="space-y-2 text-muted-foreground">
                <p>{status === 'ready' ? 'Select a box, then ask. Or try:' : `${session.label} is ${status === 'warming' ? 'warming up' : 'starting'}…`}</p>
                {status === 'ready' ? (
                  <div className="flex flex-wrap gap-1.5">
                    {SUGGESTIONS.map((q) => (
                      <button key={q} type="button" className="rounded-full border px-2.5 py-1 text-xs hover:bg-muted" onClick={() => void submit(q)}>
                        {q}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : (
              messages.map((m) => <Bubble key={m.key} m={m} />)
            )}
          </div>
          {error ? <p className="border-t px-3 py-1.5 text-xs text-destructive">{error}</p> : null}
          <div className="border-t p-2">
            <div className="flex items-end gap-1.5">
              <Textarea
                ref={input}
                value={text}
                rows={1}
                disabled={!live}
                placeholder={live ? (busy ? 'Ask next (it waits for this answer)…' : 'Ask about the map…') : 'The conversation ended: connect again'}
                className="max-h-32 min-h-9 resize-none py-2"
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  e.stopPropagation()
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault()
                    void submit()
                  }
                }}
              />
              {voiceEnabled ? (
                <Button
                  variant="outline"
                  size="icon"
                  className="size-9 shrink-0"
                  disabled={!live || transcribing}
                  aria-pressed={recording}
                  title={recording ? 'Stop and send' : 'Ask by voice'}
                  aria-label={recording ? 'Stop recording and send' : 'Ask by voice'}
                  onClick={() => (recording ? voice.stop() : voice.start())}
                >
                  {transcribing ? <Loader2Icon className="animate-spin" /> : recording ? <SquareIcon className="size-4 fill-current" /> : <MicIcon />}
                </Button>
              ) : null}
              {busy && !text.trim() ? (
                <Button variant="outline" size="icon" className="size-9 shrink-0" title="Stop the answer" aria-label="Stop the answer" onClick={interrupt}>
                  <SquareIcon className="size-3.5 fill-current" />
                </Button>
              ) : (
                <Button size="icon" className="size-9 shrink-0" disabled={!live || !text.trim()} title="Send (Enter)" aria-label="Send" onClick={() => void submit()}>
                  <SendHorizontalIcon />
                </Button>
              )}
            </div>
          </div>
        </>
      )}
    </aside>
  )
}

function Bubble({ m }: { m: TalkMessage }) {
  if (m.role === 'user')
    return (
      <div className="ml-6 space-y-1">
        <div className="rounded-xl rounded-br-sm bg-muted px-3 py-2 whitespace-pre-wrap">{m.text}</div>
        {m.context ? (
          <p className="truncate text-right font-mono text-[10px] text-muted-foreground" title={m.context}>
            {m.context}
          </p>
        ) : null}
      </div>
    )
  const moves = m.moves.filter((x) => MAP_MOVES.has(x.name))
  const lookups = m.moves.length - moves.length
  return (
    <div className="mr-4 space-y-1.5">
      {m.text ? <Markdown text={m.text} className="text-sm leading-relaxed" /> : !m.done ? <p className="text-muted-foreground">{m.moves.length ? `${m.moves[m.moves.length - 1].label}…` : 'Thinking…'}</p> : null}
      {moves.length || lookups ? (
        <div className="flex flex-wrap items-center gap-1">
          {moves.map((x, i) => (
            <span key={i} className="rounded-full bg-primary/10 px-2 py-0.5 text-[11px] text-primary">
              ↳ {x.label}
            </span>
          ))}
          {lookups ? <span className="text-[11px] text-muted-foreground">{lookups} lookup{lookups > 1 ? 's' : ''}</span> : null}
        </div>
      ) : null}
      {m.error ? <p className="text-xs text-destructive">{m.error}</p> : null}
      {m.done && m.text ? (
        <div className="flex items-center gap-1 text-[11px] text-muted-foreground tabular-nums">
          {m.ms?.ttft != null ? <span title="first word · first map move · done">{[m.ms.ttft, m.ms.firstTool, m.ms.total].map((v) => (v == null ? '–' : `${(v / 1000).toFixed(1)}s`)).join(' · ')}</span> : null}
          <SpeakButton text={m.text} id={m.key} />
        </div>
      ) : null}
    </div>
  )
}
