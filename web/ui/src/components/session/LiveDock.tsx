import { useEffect, useRef } from 'react'
import { MessageCircleReplyIcon, MicIcon, MicOffIcon, Volume2Icon, VolumeXIcon, XIcon } from 'lucide-react'

import { Button } from '@/components/ui/button'
import type { LiveControls, LiveState } from '@/hooks/useLive'
import { cn } from '@/lib/utils'

export interface LiveDockProps {
  live: LiveControls
  speakOn: boolean
  onSpeak: (on: boolean) => void
  /** Replies can be read aloud here (the server's voice or the device's). */
  canSpeak: boolean
  onExit: () => void
}

const STATE_TEXT: Record<LiveState, string> = {
  off: 'Mic off — tap the mic to talk hands-free',
  connecting: 'Connecting…',
  listening: 'Listening',
  hearing: 'Hearing you…',
  thinking: 'Thinking…',
  speaking: 'Speaking — talk to interrupt',
  error: 'Stopped',
}

/** Live voice's footer in place of the composer (plain/internal/features/live.plain §live.dock). */
export function LiveDock({ live, speakOn, onSpeak, canSpeak, onExit }: LiveDockProps) {
  const micOn = live.state !== 'off' && live.state !== 'error'
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => {
    list.current?.scrollTo({ top: list.current.scrollHeight })
  }, [live.entries, live.partial])

  return (
    <div className="shrink-0 border-t bg-card/60 px-3 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))]" aria-label="Live voice">
      <div ref={list} className="mb-2 max-h-40 space-y-1 overflow-y-auto text-sm" aria-live="polite">
        {live.entries.slice(-8).map((e) => (
          <div key={e.id} className={cn('leading-snug', e.role === 'you' ? 'text-dim' : 'text-foreground')}>
            <span className="mr-1 text-xs font-medium uppercase text-dimmer">{e.role === 'you' ? 'You' : 'Live'}</span>
            {e.text}
            {e.task ? <span className="block text-xs text-dimmer">→ to the session: {e.task}</span> : null}
            {e.role === 'live' && e.notRead && e.text ? <span className="ml-1 text-xs text-dimmer">(not read)</span> : null}
          </div>
        ))}
        {live.partial ? <div className="italic text-dimmer">{live.partial}</div> : null}
      </div>
      <div className="flex items-center gap-2">
        <Button
          size="icon"
          variant={micOn ? 'default' : 'outline'}
          aria-label={micOn ? 'Live mic off' : 'Live mic on'}
          aria-pressed={micOn}
          title={micOn ? 'Stop listening' : 'Start listening: talk hands-free'}
          onClick={() => (micOn ? live.stop() : void live.start())}
          className="size-14 shrink-0 rounded-full"
        >
          {micOn ? <MicIcon className="size-6" /> : <MicOffIcon className="size-6" />}
        </Button>
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm">{STATE_TEXT[live.state]}</div>
          {live.error ? <div className="truncate text-xs text-destructive">{live.error}</div> : null}
        </div>
        <Button variant="outline" size="sm" onClick={live.answerNow} disabled={!micOn} title="Answer now: the talker answers what was said, without waiting" className="shrink-0">
          <MessageCircleReplyIcon className="size-4" />
          Answer now
        </Button>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Speak replies"
          aria-pressed={speakOn}
          disabled={!canSpeak}
          title={speakOn ? 'Speak replies: on — tap to only read them' : 'Speak replies: off — tap to hear them'}
          onClick={() => {
            if (speakOn) live.silence()
            onSpeak(!speakOn)
          }}
          className={cn('size-11 shrink-0 rounded-xl', speakOn && 'text-primary')}
        >
          {speakOn ? <Volume2Icon className="size-5" /> : <VolumeXIcon className="size-5" />}
        </Button>
        <Button variant="ghost" size="icon" aria-label="Leave Live voice" title="Leave Live voice" onClick={onExit} className="size-11 shrink-0 rounded-xl">
          <XIcon className="size-5" />
        </Button>
      </div>
    </div>
  )
}
