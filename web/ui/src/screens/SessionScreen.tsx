import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import {
  AudioLinesIcon,
  RadioIcon,
  ChevronLeftIcon,
  CircleAlertIcon,
  CircleCheckBigIcon,
  EllipsisIcon,
  WifiOffIcon,
  XIcon,
} from 'lucide-react'
import { useLocation } from 'wouter'
import { toast } from 'sonner'

import { ApiError, api, isAbortError, isSessionGone, sendErrorMessage, sessionErrorMessage } from '@/api/client'
import type { FileStat, Message, PromptQueue, SessionKey } from '@/api/types'
import { ContextMeter } from '@/components/ContextMeter'
import { DropOverlay } from '@/components/DropOverlay'
import { EditableTitle } from '@/components/EditableTitle'
import { HostBadge } from '@/components/HostBadge'
import { PrChip } from '@/components/PrChip'
import { TaskChip } from '@/components/TaskChip'
import { NewSessionDialog, NewSessionDrawer, type SpawnPrefill } from '@/components/NewSessionDrawer'
import { StatusDot } from '@/components/StatusDot'
import { StackBar } from '@/components/stack/StackBar'
import { LanePicker } from '@/components/session/LanePicker'
import { ChatView } from '@/components/session/ChatView'
import { CompactHint } from '@/components/session/CompactHint'
import { Composer, type ComposerApi } from '@/components/session/Composer'
import { QueuePanel } from '@/components/session/QueuePanel'
import { MeetingBar } from '@/components/MeetingBar'
import { startMeetingFor, useCanStartMeeting } from '@/hooks/useMeetings'
import { VoiceDock } from '@/components/session/VoiceDock'
import { LiveBar } from '@/components/LiveBar'
import { useLive } from '@/hooks/useLive'
import { endLive, startLive } from '@/lib/liveRecorder'
import { BackgroundPanel } from '@/components/BackgroundWork'
import { FilePreview } from '@/components/session/FilePreview'
import { OutboxBubbles } from '@/components/session/OutboxBubbles'
import type { QuestionActions } from '@/components/session/QuestionCard'
import { DetailsDrawer, DetailsPanel, type DetailsPanelProps } from '@/components/session/DetailsPanel'
import { Button } from '@/components/ui/button'
import { useFileDrop } from '@/hooks/useAttach'
import { useBrief } from '@/hooks/useBrief'
import { useFileStats } from '@/hooks/useFileLinks'
import { useFleet } from '@/hooks/useFleet'
import { useNow } from '@/hooks/useNow'
import { useOutbox } from '@/hooks/useOutbox'
import { usePersistentState } from '@/hooks/usePersistentState'
import { usePoller } from '@/hooks/usePoller'
import { usePrefs } from '@/hooks/usePrefs'
import { useSettings } from '@/hooks/useSettings'
import { openStackLink, openStackSheet, type SiblingTarget } from '@/hooks/useStackUi'
import { useSwipeBack } from '@/hooks/useSwipeBack'
import { useSessionTitle } from '@/hooks/useTitles'
import { useMarkRead } from '@/hooks/useUnread'
import { useSpeechPlayer } from '@/hooks/useSpeechPlayer'
import { useVoice } from '@/hooks/useVoice'
import { useVoiceQueues, voiceQueues } from '@/hooks/useVoiceQueue'
import { useWakeLock } from '@/hooks/useWakeLock'
import { CHAT_LIMITS, CHAT_POLL_MS, nextChatLimit } from '@/lib/chat'
import { continueDraft } from '@/lib/brief'
import { modelLabel, relTime, shortCwd } from '@/lib/format'
import { harnessLabel } from '@/lib/harness'
import { tailAnchor } from '@/lib/outbox'
import { findSession, sessionDone, statusMeta } from '@/lib/sessions'
import { isBack } from '@/lib/snooze'
import { prReviewHref, reviewHref } from '@/lib/review'
import { codeHref } from '@/lib/code'
import { stacksKnown } from '@/lib/stacks'
import { isUndoBackspace } from '@/lib/shortcuts'
import { conversation } from '@/lib/operator'
import { storage } from '@/lib/storage'
import { VOICE_BRIEF, tagVoice, voiceModeKey } from '@/lib/voiceMode'
import { addReplies, clearQueue, finishItem, interruptItem, newTrack, startItem } from '@/lib/voiceQueue'
import { STATUS_TEXT } from '@/lib/styles'
import { clampDetailsWidth, DETAILS_DEFAULT_W, DETAILS_MAX_W, DETAILS_MIN_W, detailsWidth } from '@/lib/layout'
import { cn } from '@/lib/utils'

const parseBool = (r: string) => (r === 'true' ? true : r === 'false' ? false : undefined)

interface ChatState {
  messages: Message[]
  truncated: boolean
  status: string
  name: string | null
  at: number
  /** JSON of the payload, to skip re-renders when a poll brings nothing new. */
  key: string
}

/** What the desktop shell's shortcuts can ask of the open pane. */
export interface PaneApi {
  focusComposer: () => void
}

export interface SessionScreenProps {
  host: string
  id: string
  /** `screen` (mobile, default): fixed full-screen page. `pane`: the desktop detail pane. */
  layout?: 'screen' | 'pane'
  /** Pane only: filled with the pane's API while mounted. */
  paneRef?: React.RefObject<PaneApi | null>
  /** Pane only: focus the composer on mount (opened with Enter). */
  autoFocusComposer?: boolean
  /**
   * Shown beside the diff reviewer (pane) or inside another app (the embed view, screen): no
   * Review / Details actions, no stack bar.
   */
  embedded?: boolean
  /** Screen only: Back (and after closing the session) goes here instead of the history / the list. */
  onBack?: () => void
  /** Pane only: a close button in the header (the Board view's flyout). */
  onClose?: () => void
  /** Embedded: offer voice mode all the same (the review Map's chat). */
  voice?: boolean
  /** Context every message carries (the review Map's focus), and a banner above the composer. */
  talk?: SessionTalk
}

/** What a host view adds to the messages sent from this chat (lib/specMap.ts withMapTalk for the Map). */
export interface SessionTalk {
  /** `text` as it goes out; `focus: false` for a brief (voice mode's), which carries no selection. */
  decorate: (text: string, opts: { focus: boolean }) => string
  /** what decorate added, removed: a message brought back to the composer */
  undecorate: (text: string) => string
  /** shown above the composer / the voice dock (the focus chip) */
  banner?: React.ReactNode
}

const NO_MESSAGES: Message[] = []

/**
 * Session detail — `#/s/:host/:id`: the chat (transcript, polls `messages` every 3s).
 * Shared composer with quick replies + key chips; ⋯ opens the session menu (drawer).
 */
export function SessionScreen({
  host,
  id,
  layout = 'screen',
  paneRef,
  autoFocusComposer = false,
  onClose,
  embedded = false,
  onBack,
  voice: voiceAllowed = false,
  talk,
}: SessionScreenProps) {
  const pane = layout === 'pane'
  const { fleet, refresh: refreshFleet, dropSession } = useFleet()
  const settings = useSettings()
  const [, navigate] = useLocation()
  const now = useNow(1000)
  const session = findSession(fleet, host, id)
  // Open = read: its replies so far are seen, and each one that lands while it stays open.
  useMarkRead(session)
  const hostEntry = fleet?.hosts.find((h) => h.name === host) ?? null

  // View prefs (localStorage): text size and progress notes are global (the Settings screen).
  const { hideNotes, sendDelay } = usePrefs()

  const [menuOpen, setMenuOpen] = useState(false)
  // Pane: the Details column (brief + session details) is always beside the chat, resizable
  // from its left edge (`fleet.detailsWidth`); a pane too narrow for both uses the ⋯ drawer.
  const paneEl = useRef<HTMLDivElement>(null)
  const [paneW, setPaneW] = useState(0)
  useLayoutEffect(() => {
    const el = paneEl.current
    if (!el) return
    setPaneW(el.getBoundingClientRect().width)
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(([entry]) => entry && entry.contentRect.width > 0 && setPaneW(entry.contentRect.width))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const [detailsPref, setDetailsPref] = usePersistentState<number>('fleet.detailsWidth', DETAILS_DEFAULT_W, (r) => clampDetailsWidth(Number(r)))
  const detailsW = pane && !embedded ? detailsWidth(detailsPref, paneW) : 0
  const detailsDrag = useRef<{ x: number; w: number } | null>(null)
  const onDetailsDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    detailsDrag.current = { x: e.clientX, w: detailsW }
  }
  const onDetailsMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!detailsDrag.current) return
    setDetailsPref(clampDetailsWidth(detailsDrag.current.w - (e.clientX - detailsDrag.current.x)))
  }
  const onDetailsUp = () => {
    detailsDrag.current = null
  }
  const [jumpSignal, setJumpSignal] = useState(0)
  // Paths in Claude's messages that exist on the host → links → this preview.
  const sessionKey = `${host}/${id}`
  const [previewOf, setPreviewOf] = useState<{ key: string; file: FileStat } | null>(null)
  const preview = previewOf?.key === sessionKey ? previewOf.file : null
  const openPreview = useCallback((file: FileStat) => setPreviewOf({ key: sessionKey, file }), [sessionKey])
  const fileLinks = useFileStats(host, id, openPreview)

  // Brief: the top of the Details panel — the desktop column (open state owned by the shell)
  // or the mobile drawer (⋯). Polled only while it shows.
  const brief = useBrief(host, id, detailsW > 0 || menuOpen)
  // "Continue in new session" → the New session form, prefilled (host, this cwd, the brief's prompt).
  const [continueWith, setContinueWith] = useState<SpawnPrefill | null>(null)

  const composerRef = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (!paneRef) return
    paneRef.current = {
      focusComposer: () => composerRef.current?.focus(),
    }
    return () => {
      paneRef.current = null
    }
  }, [paneRef])
  useEffect(() => {
    if (autoFocusComposer) composerRef.current?.focus()
  }, [autoFocusComposer])

  // --- chat loop -----------------------------------------------------------
  const [chat, setChat] = useState<ChatState | null>(null)
  const [chatErr, setChatErr] = useState<ApiError | Error | null>(null)
  const [chatLimit, setChatLimit] = useState<number>(CHAT_LIMITS[0])
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [msgBackend, setMsgBackend] = useState<string | null>(null)

  const [gone, setGone] = useState(false)
  // The server's prompt queue for this session (lib/queue.mjs): carried by every chat poll.
  const [queue, setQueue] = useState<PromptQueue | null>(null)

  const pollChat = useCallback(
    async (signal: AbortSignal) => {
      try {
        const data = await api.messages(host, id, chatLimit, { signal })
        const messages = Array.isArray(data.messages) ? data.messages : []
        const truncated = data.truncated === true
        const status = String(data.status || 'unknown')
        const name = typeof data.name === 'string' && data.name ? data.name : null
        const key = JSON.stringify([messages, truncated, status, name])
        const at = data.capturedAt || Date.now()
        setChat((prev) => (prev?.key === key ? { ...prev, at } : { messages, truncated, status, name, at, key }))
        if (data.backend) setMsgBackend(String(data.backend))
        const q = data.queue ?? null
        setQueue((prev) => (JSON.stringify(prev) === JSON.stringify(q) ? prev : q))
        setChatErr(null)
        setGone(false)
      } catch (err) {
        if (isAbortError(err)) throw err
        // 404 is usually "no transcript on disk yet"; "unknown session" means it is gone.
        setChatErr(err as Error)
        if (isSessionGone(err)) setGone(true)
      } finally {
        if (!signal.aborted) setLoadingOlder(false)
      }
    },
    [host, id, chatLimit],
  )

  const refreshChat = usePoller(pollChat, CHAT_POLL_MS)

  // Limit changes re-poll now (the poller always calls the latest fn).
  const firstLimit = useRef(true)
  useEffect(() => {
    if (firstLimit.current) {
      firstLimit.current = false
      return
    }
    refreshChat()
  }, [chatLimit, refreshChat])

  // Follow-up polls after steering, so the answer shows up quickly.
  const followUps = useRef(new Set<ReturnType<typeof setTimeout>>())
  useEffect(() => {
    const timers = followUps.current
    return () => {
      for (const t of timers) clearTimeout(t)
      timers.clear()
    }
  }, [])
  const refreshChatRef = useRef(refreshChat)
  useEffect(() => {
    refreshChatRef.current = refreshChat
  }, [refreshChat])
  const scheduleFollowUps = () => {
    for (const delay of [800, 2000]) {
      const t = setTimeout(() => {
        followUps.current.delete(t)
        refreshChatRef.current()
      }, delay)
      followUps.current.add(t)
    }
  }

  // --- derived -------------------------------------------------------------
  const backend = msgBackend || (session?.backend ? String(session.backend) : null)
  const status = gone ? 'unknown' : chat ? chat.status : String(session?.status || 'unknown')
  const meta = statusMeta(status)
  const updatedAt = chat?.at
  const lockedReason = gone
    ? 'Session is gone — nothing to steer.'
    : backend === 'unknown'
      ? "Backend is unknown — this session can't be steered."
      : null

  // Files dropped anywhere on the session go through the composer (upload → path at the caret).
  const attachRef = useRef<(files: File[]) => void>(null)
  const drop = useFileDrop((files) => attachRef.current?.(files), lockedReason == null)

  const noTranscript = chatErr instanceof ApiError && chatErr.status === 404 && !isSessionGone(chatErr)
  const errText = !chatErr || gone ? null : noTranscript ? (chat ? 'No transcript for this session yet' : null) : sessionErrorMessage(chatErr)
  const hostDown = hostEntry?.ok === false
  const missing = !!fleet && !hostDown && !session

  // --- actions -------------------------------------------------------------
  const afterSteer = () => {
    setJumpSignal((n) => n + 1)
    scheduleFollowUps()
  }
  const steerError = (err: unknown, describe = sessionErrorMessage) => {
    if (isAbortError(err)) return
    if (err instanceof ApiError && err.status === 404) setGone(true)
    toast.error(describe(err))
  }

  // Messages go through the outbox (lib/outbox.ts): an undo window (Settings → Send delay), then
  // one POST at a time; the composer never waits. Keys stay immediate.
  const composerApi = useRef<ComposerApi>(null)
  const chatRef = useRef(chat)
  useEffect(() => {
    chatRef.current = chat
  }, [chat])
  const { box, items: outbox } = useOutbox({
    host,
    id,
    onSent: afterSteer,
    onError: (err, _item, mounted) => {
      if (isAbortError(err)) return
      if (mounted && err instanceof ApiError && err.status === 404) setGone(true)
      // On screen the bubble says it (Retry / Edit); after leaving only a toast can.
      if (!mounted) toast.error(`Not sent: ${sendErrorMessage(err)}`)
    },
  })
  // The real message arrived → drop its optimistic bubble.
  useEffect(() => {
    if (chat) box.reconcile(chat.messages)
  }, [chat, box])
  const hasPending = outbox.some((it) => it.state === 'pending')

  const outText = (text: string) => (talk ? talk.decorate(text, { focus: true }) : text)
  const inText = (text: string) => (talk ? talk.undecorate(text) : text)
  const send = (text: string): boolean => {
    if (lockedReason || !text.trim()) return false
    box.add(outText(text), sendDelay, tailAnchor(chatRef.current?.messages))
    setJumpSignal((n) => n + 1)
    return true
  }
  const undo = () => {
    const it = box.cancel()
    if (it) composerApi.current?.restore(inText(it.text))
  }
  const editFailed = (itemId: number) => {
    const text = box.discard(itemId)
    if (text != null) composerApi.current?.restore(inText(text))
  }
  // Typed while the agent works: queued on the server, it goes in when the run ends (⌘Enter: now).
  const queueing = status === 'busy' && !lockedReason
  const enqueue = (text: string, ready = false): boolean => {
    if (lockedReason || !text.trim()) return false
    api
      .queueAdd(host, id, ready ? text : outText(text))
      .then(({ items, paused, held }) => setQueue({ items, paused, held }))
      .catch((err) => {
        steerError(err)
        composerApi.current?.restore(text)
      })
    return true
  }
  const queueAction = (p: Promise<PromptQueue>, after?: () => void) =>
    p
      .then((q) => {
        setQueue({ items: q.items, paused: q.paused, held: q.held })
        after?.()
      })
      .catch(steerError)
  const queueEdit = (itemId: string) => {
    const it = queue?.items.find((x) => x.id === itemId)
    if (!it) return
    void queueAction(api.queueDelete(host, id, itemId), () => composerApi.current?.restore(inText(it.text)))
  }
  const retryFailed = (itemId: number) => box.retry(itemId, tailAnchor(chatRef.current?.messages))

  // Backspace cancels the pending message (not while it edits text: in a non-empty field it
  // deletes as usual) — capture phase, only while one counts down, not over a dialog.
  const undoRef = useRef(undo)
  useEffect(() => {
    undoRef.current = undo
  })
  useEffect(() => {
    if (!hasPending) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isUndoBackspace(e, e.target) || e.defaultPrevented) return
      if (document.querySelector('[role="dialog"][data-state="open"], [data-vaul-drawer][data-state="open"]')) return
      e.preventDefault()
      e.stopPropagation()
      undoRef.current()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [hasPending])

  const titleKey = `${host}/${id}`
  const { title: shownTitle } = useSessionTitle(session, titleKey)
  const canMeet = useCanStartMeeting(host, session?.session_id) && !gone
  const name = session ? shownTitle : chat?.name || id.slice(0, 8)

  // --- voice mode (lib/voiceMode.ts) ----------------------------------------
  // On this device, per session: a big mic instead of the composer, every message tagged, each
  // new final reply queued and read aloud in order (lib/voiceQueue.ts), the screen kept on.
  const vmKey = voiceModeKey(host, id)
  const [vmTick, setVmTick] = useState(0)
  // eslint-disable-next-line react-hooks/exhaustive-deps -- vmTick: re-read after a toggle
  const voiceMode = useMemo(() => storage.get(vmKey) === '1', [vmKey, vmTick])
  const [autoSpeak, setAutoSpeak] = usePersistentState<boolean>('fleet.voiceMode.speak', true, parseBool)
  const speech = useSpeechPlayer()
  const { speak } = speech
  useWakeLock(voiceMode && !gone)

  // --- Live voice (lib/liveRecorder.ts) ---------------------------------------
  // Opt-in (web.features.live): a meeting without the memo. One per device; it goes on while other
  // screens are shown (components/LiveBar.tsx's LiveHost), only X or this button ends it.
  const live = useLive()
  const liveOn = live.phase !== 'idle' && live.session?.host === host && live.session?.id === id
  useWakeLock(liveOn && !gone)
  const beginLive = () => {
    speech.unlock()
    void startLive({ host, id, title: shownTitle }).catch((err) => toast.error('Could not start Live voice', { description: (err as Error)?.message }))
  }
  const toggleLive = () => {
    if (liveOn) return void endLive()
    if (live.phase === 'idle') return beginLive()
    toast('Move Live voice here?', {
      description: `It runs on ${live.session?.title || live.session?.id.slice(0, 8)}.`,
      action: { label: 'Move', onClick: beginLive },
    })
  }

  const voiceSend = (text: string, brief = false): boolean => {
    if (!text.trim()) return false
    const t = tagVoice(talk ? talk.decorate(text, { focus: !brief }) : text)
    if (!t || lockedReason) return false
    if (queueing) return enqueue(t, true)
    box.add(t, 0, tailAnchor(chatRef.current?.messages))
    setJumpSignal((n) => n + 1)
    return true
  }
  const voiceSendRef = useRef(voiceSend)
  useEffect(() => {
    voiceSendRef.current = voiceSend
  })
  const voiceRec = useVoice({
    // A rejection keeps the take on the recorder instead of losing it.
    onText: (text) => {
      if (!voiceSendRef.current(text)) throw new Error(lockedReason ?? 'Not sent')
    },
    hint: [name, session?.cwd?.split('/').pop()].filter(Boolean).join(', '),
    label: name,
    confirm: true,
  })
  const setVoiceMode = (on: boolean) => {
    if (on) storage.set(vmKey, '1')
    else storage.remove(vmKey)
    setVmTick((n) => n + 1)
    // Either way the next voice mode starts afresh: what is there then is not read.
    voiceQueues.setTrack(sessionKey, null)
    since.current = undefined
    if (on) {
      speech.unlock()
      voiceSend(VOICE_BRIEF, true)
    } else {
      speech.stop()
      if (voiceRec.state !== 'idle') voiceRec.cancel()
    }
  }
  const onMic = () => {
    // Tapping the mic to talk stops the reading and everything still queued.
    if (speech.state !== 'idle' || track?.queue.length) {
      voiceQueues.edit(sessionKey, clearQueue)
      speech.stop()
    }
    if (voiceRec.state === 'recording') return voiceRec.stop()
    if (voiceRec.state === 'transcribing') return voiceRec.cancel()
    speech.unlock()
    voiceRec.start()
  }

  // Queue each new final reply (never the ones already there when voice mode came on) and read
  // the queue in order, each reply to its end: a newer one waits instead of cutting it.
  const turns = useMemo(() => conversation(chat?.messages ?? []), [chat?.messages])
  const recording = voiceRec.state !== 'idle'
  const harness = session?.harness ?? 'claude'
  const track = useVoiceQueues().tracks.get(sessionKey)
  // The `replied_at` heard through when this screen opened (components/VoiceNotice.tsx): replies
  // after it, which came while the user was elsewhere, are read on arrival.
  const since = useRef<number | null | undefined>(voiceQueues.seen(sessionKey))
  useEffect(() => {
    if (!voiceMode || !chat) return
    // A `claude` reply is whole once in the transcript; another harness's only once it is idle.
    if (harness !== 'claude' && chat.status === 'busy') return
    const replies = turns.filter((t) => t.role === 'assistant').map((t) => ({ text: t.text, ts: t.ts }))
    const cur = voiceQueues.track(sessionKey)
    voiceQueues.setTrack(sessionKey, cur ? addReplies(cur, replies, { read: autoSpeak }) : newTrack(replies, since.current, { read: autoSpeak }))
    since.current = undefined
  }, [voiceMode, chat, turns, sessionKey, harness, autoSpeak])
  useEffect(() => {
    // Never over a recording (on iOS, playback can take the mic away mid-take) or another reading.
    if (!voiceMode || !autoSpeak || recording || !track || track.reading || speech.state !== 'idle') return
    const head = track.queue[0]
    if (!head) return
    voiceQueues.setTrack(sessionKey, startItem(track, head.id))
    void speak(head.text, `voice:${sessionKey}:${head.id}`).then((outcome) =>
      voiceQueues.edit(sessionKey, (t) =>
        // Cut from outside (the user left, a speaker button): read again later. Blocked: drop the
        // rest too, so it does not retry and toast once per reply.
        outcome === 'stopped' ? interruptItem(t, head.id) : outcome === 'failed' ? clearQueue(t) : finishItem(t, head.id),
      ),
    )
  }, [voiceMode, autoSpeak, recording, track, speech.state, sessionKey, speak])
  // Only the session on screen speaks: leaving stops its reading, which stays queued.
  const stopSpeech = useRef(speech.stop)
  useEffect(() => {
    stopSpeech.current = speech.stop
  })
  useEffect(() => {
    voiceQueues.setOnScreen(sessionKey)
    return () => {
      if (voiceQueues.onScreen() === sessionKey) voiceQueues.setOnScreen(null)
      if (voiceQueues.track(sessionKey)?.reading) stopSpeech.current()
    }
  }, [sessionKey])
  const skipReply = () => {
    if (track?.reading) voiceQueues.edit(sessionKey, (t) => finishItem(t, track.reading!))
    speech.stop()
  }

  const sendKey = async (key: SessionKey) => {
    if (lockedReason) return
    try {
      await api.keys(host, id, key)
      toast.success(`${key} sent`, { duration: 1200 })
      afterSteer()
    } catch (err) {
      steerError(err)
    }
  }

  const questionActions: QuestionActions | null = lockedReason
    ? null
    : {
        answer: async (toolUseId, answers) => {
          try {
            await api.answer(host, id, toolUseId, answers)
            afterSteer()
          } catch (err) {
            steerError(err, sendErrorMessage)
            throw err
          }
        },
        dismiss: async () => {
          try {
            await api.keys(host, id, 'Escape')
            afterSteer()
            composerRef.current?.focus()
          } catch (err) {
            steerError(err)
            throw err
          }
        },
      }


  const back = () => {
    if (onBack) onBack()
    else if (window.history.length > 1) window.history.back()
    else navigate('/', { replace: true })
  }
  // Mobile: swipe right anywhere on the screen = Back (the installed PWA has no native back swipe).
  const screenRef = useRef<HTMLDivElement>(null)
  useSwipeBack(screenRef, back, !pane && !menuOpen && !continueWith)

  const loadOlder = () => {
    const next = nextChatLimit(chatLimit)
    if (!next) return
    setLoadingOlder(true)
    setChatLimit(next)
  }


  // Mobile: one drawer at a time — Details closes, then the next one opens.
  const fromMenu = (fn: () => void) => {
    if (pane) return fn()
    setMenuOpen(false)
    setTimeout(fn, 300)
  }
  const stackRef = session?.stack ?? null
  const stackHome = stackRef ? stackRef.host || host : host
  // The form's Sibling mode (hosts that predate stacks: Hand off only). A member off the
  // stack's home host spawns from the stack; otherwise from this session (creating the stack).
  const siblingTarget: SiblingTarget | null = !session || !stacksKnown(session)
    ? null
    : {
        host: stackHome,
        ...(stackRef && stackHome !== host ? { stackId: stackRef.id } : { sessionId: id }),
        cwd: session.cwd ?? null,
        cwdHost: host,
        label: stackRef ? stackRef.label : shownTitle,
        creates: !stackRef,
      }
  const newFromHere = () => {
    const prompt = brief.brief?.continuePrompt
    const prefill: SpawnPrefill = { host, dir: session?.cwd ?? null, prompt: prompt ? continueDraft(prompt) : '', sibling: siblingTarget }
    fromMenu(() => setContinueWith(prefill))
  }
  const stackMenu: DetailsPanelProps['stack'] =
    session && stacksKnown(session)
      ? {
          label: stackRef ? stackRef.label : null,
          onOpen: stackRef ? () => fromMenu(() => openStackSheet(stackHome, stackRef.id)) : undefined,
          onLink: () => fromMenu(() => openStackLink(host, id)),
          onMove: stackRef ? () => fromMenu(() => openStackLink(host, id, 'move')) : undefined,
        }
      : null

  const menuProps: DetailsPanelProps = {
    open: menuOpen,
    onOpenChange: setMenuOpen,
    host,
    id,
    session,
    brief: { host, brief, fileLinks, onReviewRoot: session?.cwd && !embedded ? (root: string) => navigate(reviewHref(host, id, root)) : undefined, onCodeRoot: !embedded && settings.code ? (root: string) => navigate(codeHref(host, id, root)) : undefined, onReviewPr: !embedded && settings.github ? (pr) => navigate(prReviewHref(host, pr, { host, id })) : undefined },
    onNewFromHere: session ? newFromHere : undefined,
    onMeeting: canMeet && !embedded && settings.memos ? () => void startMeetingFor({ host, id }, shownTitle) : undefined,
    onReview: session?.cwd && !embedded ? () => navigate(reviewHref(host, id)) : undefined,
    onCode: !embedded && settings.code && (brief.brief?.codeUrl || brief.brief?.worktrees?.some((w) => w.codeUrl)) ? () => navigate(codeHref(host, id)) : undefined,
    stack: embedded ? null : stackMenu,
    onSnoozed: pane ? undefined : () => (onBack ? onBack() : navigate('/', { replace: true })),
    onClosed: () => {
      // Drop it from the list now and keep stale polls from bringing it back.
      dropSession(host, id)
      setTimeout(refreshFleet, 2500)
      if (onBack) onBack()
      else navigate('/', { replace: true })
    },
  }

  // Back from a snooze: opening it is seeing it — the Back mark goes after a moment here.
  const backFrom = isBack(session, now) ? session?.snooze?.until : undefined
  useEffect(() => {
    if (!backFrom) return
    const t = setTimeout(() => {
      api.snooze(host, id, { clear: true }).then(() => refreshFleet(), () => {})
    }, 1500)
    return () => clearTimeout(t)
  }, [backFrom, host, id, refreshFleet])

  // Close from the Done card at the end of the chat: like Close in the details panel.
  const done = gone ? null : sessionDone(session)
  const closeDone = async () => {
    try {
      const res = await api.kill(host, id)
      toast.success(`Closed ${res.name || id.slice(0, 8)}`, { description: String(res.terminal || 'done').replace(/-/g, ' ') })
      menuProps.onClosed()
    } catch (err) {
      toast.error('Close failed', { description: sessionErrorMessage(err) })
      throw err
    }
  }

  const NewSession = pane ? NewSessionDialog : NewSessionDrawer
  const continueForm = (
    <NewSession
      open={continueWith != null}
      onOpenChange={(o) => !o && setContinueWith(null)}
      onOpenSession={(href) => navigate(href)}
      prefill={continueWith}
    />
  )

  const column = (
    <>
      <header
        data-tauri-drag-region={pane ? 'deep' : undefined}
        className="z-20 shrink-0 border-b bg-background/90 pt-safe px-safe backdrop-blur-md backdrop-saturate-150"
      >
        <div
          className={
            pane
              ? 'titlebar titlebar-lead flex w-full items-center gap-1 py-1.5 pr-2 pl-4 [--titlebar-pad:1rem]'
              : 'mx-auto flex w-full max-w-3xl items-center gap-1 py-1.5 pr-2 pl-1'
          }
        >
          {pane ? null : (
            <Button variant="ghost" size="icon" aria-label="Back" onClick={back} className="size-11 shrink-0 rounded-xl">
              <ChevronLeftIcon className="size-6" />
            </Button>
          )}
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 text-[0.9375rem] leading-tight font-bold">
              {session ? <EditableTitle session={session} scope="header" tapToEdit className="text-[0.9375rem] font-bold" /> : <span className="truncate">{name}</span>}
            </div>
            <div className="mt-0.5 flex min-w-0 items-center gap-1.5 overflow-hidden text-xs whitespace-nowrap">
              {done ? <CircleCheckBigIcon className="size-3 shrink-0 text-primary" aria-hidden /> : <StatusDot status={status} className="size-2" />}
              <span className={cn('shrink-0', done ? 'font-medium text-primary' : STATUS_TEXT[meta.key])}>{gone ? 'gone' : done ? 'done' : meta.label}</span>
              <HostBadge host={host} className="h-4 px-1 text-[0.625rem]" />
              {session?.session_id ? <PrChip session={{ host, session_id: session.session_id }} className="h-4" /> : null}
              {session?.session_id ? <TaskChip session={{ host, session_id: session.session_id }} className="h-4" /> : null}
              {session?.session_id && !embedded ? <LanePicker session={session} /> : null}
              {session?.context?.model ? (
                <span className="shrink-0 text-dim" title={session.context.model}>
                  {modelLabel(session.context.model)}
                </span>
              ) : null}
              <ContextMeter context={session?.context} />
              {pane && session?.cwd ? (
                <span className="min-w-0 shrink truncate font-mono text-[0.6875rem] text-dimmer" title={session.cwd}>
                  · {shortCwd(session.cwd, 60)}
                </span>
              ) : null}
              <span className="truncate text-dimmer tabular-nums">
                {updatedAt ? `· ${relTime(updatedAt, now)} ago` : '· connecting…'}
              </span>
            </div>
          </div>
          {settings.live && !embedded && !voiceMode && !lockedReason && !id.startsWith('pid-') ? (
            <Button
              variant="ghost"
              size="icon"
              aria-label={liveOn ? 'End Live voice' : 'Live voice'}
              aria-pressed={liveOn}
              title={liveOn ? 'End Live voice' : 'Live voice: talk hands-free; the session hears you every few seconds and works through subagents'}
              onClick={toggleLive}
              className={cn('size-11 shrink-0 rounded-xl', liveOn && 'text-primary')}
            >
              <RadioIcon className="size-5" />
            </Button>
          ) : null}
          {(!embedded || voiceAllowed) && !lockedReason && !liveOn ? (
            <Button
              variant="ghost"
              size="icon"
              aria-label={voiceMode ? 'Leave voice mode' : 'Voice mode'}
              aria-pressed={voiceMode}
              title={voiceMode ? 'Leave voice mode' : 'Voice mode: talk to the session, replies read aloud'}
              onClick={() => setVoiceMode(!voiceMode)}
              className={cn('size-11 shrink-0 rounded-xl', voiceMode && 'text-primary')}
            >
              <AudioLinesIcon className="size-5" />
            </Button>
          ) : null}
          {detailsW > 0 ? null : (
            <Button
              variant="ghost"
              size="icon"
              aria-label="More"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen(true)}
              className="size-11 shrink-0 rounded-xl"
            >
              <EllipsisIcon className="size-5" />
            </Button>
          )}
          {pane && onClose ? (
            <Button variant="ghost" size="icon" aria-label="Close session" title="Close (Esc)" onClick={onClose} className="size-11 shrink-0 rounded-xl">
              <XIcon className="size-5" />
            </Button>
          ) : null}
        </div>
      </header>

      {session?.stack && !embedded ? <StackBar session={session} pane={pane} /> : null}

      {hostDown || missing ? (
        <div className="shrink-0 px-3 px-safe">
          <div
            className={cn(
              pane
                ? 'mx-auto mt-2 flex max-w-4xl items-start gap-2 rounded-lg border px-3 py-2 text-xs'
                : 'mx-auto mt-2 flex max-w-3xl items-start gap-2 rounded-lg border px-3 py-2 text-xs',
              hostDown ? 'border-destructive/40 bg-destructive/10 text-destructive' : 'border-border bg-card text-muted-foreground',
            )}
          >
            {hostDown ? <WifiOffIcon className="mt-px size-3.5 shrink-0" /> : <CircleAlertIcon className="mt-px size-3.5 shrink-0" />}
            <span className="break-words">
              {hostDown
                ? `${host} unreachable: ${hostEntry?.error || 'no response'}`
                : gone
                  ? 'This session has ended.'
                  : 'Not in the fleet list right now — it may have ended.'}
            </span>
          </div>
        </div>
      ) : null}

      <main className="relative flex min-h-0 flex-1 flex-col">
        <ChatView
            messages={chat?.messages ?? null}
            noTranscript={noTranscript}
            gone={gone}
            hideNotes={hideNotes}
            status={status}
            waitingFor={session?.waiting_for}
            canLoadOlder={!!chat?.truncated && chatLimit < CHAT_LIMITS[CHAT_LIMITS.length - 1]}
            loadingOlder={loadingOlder}
            onLoadOlder={loadOlder}
            jumpSignal={jumpSignal}
            wide={pane}
            fileLinks={fileLinks}
            outbox={<OutboxBubbles items={outbox} desktop={pane} onUndo={undo} onRetry={retryFailed} onEdit={editFailed} />}
            outboxKey={outbox.map((it) => `${it.id}:${it.state}`).join(',')}
            questionActions={questionActions}
            done={done}
            onCloseDone={closeDone}
          />
        {(session?.harness || 'claude') === 'claude' && !lockedReason && !gone && !outbox.some((it) => it.state !== 'sent' && it.text.trim() === '/compact') ? (
          <CompactHint context={session?.context} onCompact={() => send('/compact')} />
        ) : null}
        {errText ? (
          <div className="pointer-events-none absolute inset-x-0 top-2 z-10 flex justify-center px-3">
            <div className="flex max-w-full items-center gap-2 rounded-full border border-destructive/40 bg-popover/95 px-3 py-1.5 text-xs text-destructive shadow-md backdrop-blur-sm">
              <CircleAlertIcon className="size-3.5 shrink-0" />
              <span className="truncate">{errText}</span>
            </div>
          </div>
        ) : null}
      </main>

      <BackgroundPanel session={session} desktop={pane} />
      <MeetingBar host={host} id={id} gone={gone} desktop={pane} messages={chat?.messages ?? NO_MESSAGES} status={status} />
      {liveOn ? <LiveBar desktop={pane} /> : null}
      <QueuePanel
        queue={queue}
        agent={harnessLabel(session?.harness)}
        desktop={pane}
        onSendNow={(itemId) => void queueAction(api.queueSend(host, id, itemId), afterSteer)}
        onEdit={queueEdit}
        onDelete={(itemId) => void queueAction(api.queueDelete(host, id, itemId))}
        onMoveUp={(itemId) => {
          const i = queue?.items.findIndex((x) => x.id === itemId) ?? -1
          if (i > 0) void queueAction(api.queueMove(host, id, itemId, i - 1))
        }}
        onPause={(paused) => void queueAction(api.queuePause(host, id, paused))}
      />
      {talk?.banner}
      {voiceMode ? (
        <VoiceDock
          voice={voiceRec}
          speech={speech}
          thinking={status === 'busy' || outbox.some((it) => it.state !== 'sent')}
          canRecord={settings.dictation}
          serverVoice={settings.speak}
          autoSpeak={autoSpeak}
          onAutoSpeak={(on) => {
            // Off: what waits is dropped, and replies that come meanwhile are not read later.
            if (!on) voiceQueues.edit(sessionKey, clearQueue)
            setAutoSpeak(on)
          }}
          queued={Math.max(0, (track?.queue.length ?? 0) - (track?.reading ? 1 : 0))}
          onSkip={skipReply}
          onMic={onMic}
          onType={(t) => void voiceSend(t)}
          onExit={() => setVoiceMode(false)}
          lockedReason={lockedReason}
        />
      ) : (
      <Composer
        quickReplies={settings.quickReplies}
        lockedReason={lockedReason}
        onSend={send}
        onQueue={queueing ? (t: string) => enqueue(t) : null}
        onSendQueued={queue?.items.length ? () => void queueAction(api.queueSend(host, id, queue.items[0].id), afterSteer) : null}
        onKey={sendKey}
        desktop={pane}
        inputRef={composerRef}
        host={host}
        attachRef={attachRef}
        draftKey={sessionKey}
        apiRef={composerApi}
        agent={harnessLabel(session?.harness)}
        voiceHint={[name, session?.cwd?.split('/').pop()].filter(Boolean).join(', ')}
        sessionId={id}
        slashCommands={(session?.harness || 'claude') === 'claude'}
      />
      )}
      <DropOverlay show={drop.dragging} hint={`Uploaded to ${host}; the path goes into the message`} />
      <FilePreview host={host} id={id} file={preview} onClose={() => setPreviewOf(null)} desktop={pane} />
    </>
  )

  if (pane) {
    return (
      <div ref={paneEl} className="flex h-full min-w-0 flex-1 overflow-hidden bg-background">
        <section aria-label={`Session ${name}`} className="relative flex min-w-0 flex-1 flex-col" {...drop.bind}>
          {column}
        </section>
        {detailsW > 0 ? (
          <aside aria-label="Session details" className="relative shrink-0 border-l bg-card/30" style={{ width: detailsW }}>
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize details"
              aria-valuemin={DETAILS_MIN_W}
              aria-valuemax={DETAILS_MAX_W}
              aria-valuenow={detailsW}
              tabIndex={0}
              title="Drag to resize · double-click to reset"
              onPointerDown={onDetailsDown}
              onPointerMove={onDetailsMove}
              onPointerUp={onDetailsUp}
              onPointerCancel={onDetailsUp}
              onDoubleClick={() => setDetailsPref(DETAILS_DEFAULT_W)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                  e.preventDefault()
                  setDetailsPref(clampDetailsWidth(detailsW + (e.key === 'ArrowLeft' ? 24 : -24)))
                }
              }}
              className={cn(
                'absolute inset-y-0 -left-1 z-30 w-2 cursor-col-resize touch-none outline-none',
                'after:absolute after:inset-y-0 after:left-1/2 after:w-px after:-translate-x-1/2 after:transition-colors',
                'hover:after:w-0.5 hover:after:bg-primary/50 focus-visible:after:w-0.5 focus-visible:after:bg-ring',
              )}
            />
            <DetailsPanel {...menuProps} open variant="panel" />
          </aside>
        ) : (
          <DetailsDrawer {...menuProps} />
        )}
        {continueForm}
      </div>
    )
  }

  return (
    <div ref={screenRef} className="fixed-app flex flex-col overflow-hidden bg-background" {...drop.bind}>
      {column}
      <DetailsDrawer {...menuProps} />
      {continueForm}
    </div>
  )
}

