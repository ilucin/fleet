import { MessageSquareIcon } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'

import { api } from '@/api/client'
import type { ArchSelection } from '@/components/arch/ArchViewer'
import { NewSessionDialog } from '@/components/NewSessionDrawer'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Textarea } from '@/components/ui/textarea'
import { archAskPrompt, archFocusLine } from '@/lib/archAsk'

/**
 * "Ask Claude" about the box selected on an architecture map: the question goes, with a line that
 * names the box, to `session` (a review's session) or to a new session on the architecture's host.
 */
export function ArchAsk({
  selection,
  ctx,
  session,
  onOpenSession,
}: {
  selection: ArchSelection | null
  ctx: { name: string; host: string; id: string; kind: 'map' | 'diff'; prs?: string[] }
  session?: { host: string; id: string; label: string } | null
  onOpenSession?: (href: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [question, setQuestion] = useState('')
  const [spawnPrompt, setSpawnPrompt] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const sel = selection
  const send = async () => {
    if (!sel || !question.trim()) return
    const prompt = archAskPrompt(sel, question, ctx)
    if (!session) {
      setOpen(false)
      setSpawnPrompt(prompt)
      return
    }
    setSending(true)
    try {
      await api.send(session.host, session.id, prompt)
      toast.success(`Asked ${session.label}`, { description: sel.title })
      setOpen(false)
      setQuestion('')
    } catch (err) {
      toast.error('Could not send the question', { description: (err as Error)?.message })
    } finally {
      setSending(false)
    }
  }
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        className="h-7"
        disabled={!sel}
        title={sel ? `Ask Claude about ${sel.title}` : 'Select a box on the map to ask Claude about it'}
        onClick={() => setOpen(true)}
      >
        <MessageSquareIcon className="size-3.5" />
        <span className="max-w-48 truncate">{sel ? `Ask about ${sel.title}` : 'Ask Claude'}</span>
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Ask Claude about {sel?.title}</DialogTitle>
            <DialogDescription>{session ? `The question goes to ${session.label}, with a line naming the box.` : 'A new session starts with the question and a line naming the box.'}</DialogDescription>
          </DialogHeader>
          {sel ? <p className="rounded-md bg-muted px-2 py-1 font-mono text-[11px] break-all text-muted-foreground">{archFocusLine(sel, ctx)}</p> : null}
          <Textarea
            autoFocus
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="What does it do, who calls it, what would break if…"
            rows={4}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void send()
            }}
          />
          <DialogFooter>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button disabled={!question.trim() || sending} onClick={() => void send()}>
              {session ? 'Ask' : 'Next'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <NewSessionDialog
        open={spawnPrompt != null}
        onOpenChange={(o) => {
          if (!o) setSpawnPrompt(null)
        }}
        onOpenSession={(href) => onOpenSession?.(href)}
        prefill={spawnPrompt != null ? { host: ctx.host, prompt: spawnPrompt, title: `Ask about ${sel?.title ?? 'the map'}` } : null}
      />
    </>
  )
}
