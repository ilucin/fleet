import { useState, type ReactNode } from 'react'
import { CheckIcon, CopyIcon } from 'lucide-react'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import { usePersistentState } from '@/hooks/usePersistentState'
import { useSettings } from '@/hooks/useSettings'
import { copyText } from '@/lib/clipboard'
import { SETUP_SKIP_KEY, setupSummary, showSetupScreen, type SetupInfo } from '@/lib/setup'

/**
 * The setup gate: while this server says something is missing (no config), the whole app is the
 * setup screen, until this browser continues without setup (`fleet.setupSkipped`).
 */
export function SetupGate({ children }: { children: ReactNode }) {
  const { setup, loaded } = useSettings()
  const [skipped, setSkipped] = usePersistentState(SETUP_SKIP_KEY, false, (raw) => raw === 'true')
  if (!showSetupScreen(setup, { loaded, skipped })) return <>{children}</>
  return <SetupScreen setup={setup} onContinue={() => setSkipped(true)} />
}

/** "Fleet isn't set up yet": what is wrong, a prompt to copy for a coding agent, and a way on without setup. */
export function SetupScreen({ setup, onContinue }: { setup: SetupInfo; onContinue: () => void }) {
  const [copied, setCopied] = useState(false)
  const prompt = setup.prompt ?? ''

  async function copy() {
    if (await copyText(prompt)) {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } else {
      toast('Select the prompt and copy it')
    }
  }

  return (
    <div className="flex min-h-app items-center justify-center bg-background px-safe pt-safe pb-safe text-foreground">
      <main className="flex w-full max-w-xl flex-col gap-4 px-4 py-8">
        <h1 className="text-xl font-semibold">Fleet isn't set up yet</h1>
        <p className="text-[15px] leading-relaxed">{setupSummary(setup.problems)}</p>
        <p className="text-[15px] leading-relaxed">
          Your coding agent can fix this. Copy the prompt below and paste it into Claude Code (or another coding agent) on the machine that runs Fleet.
        </p>
        <pre className="rounded-lg border border-border bg-card p-3 font-mono text-[13px] leading-relaxed break-words whitespace-pre-wrap text-card-foreground select-all">
          {prompt}
        </pre>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="lg" onClick={copy}>
            {copied ? <CheckIcon /> : <CopyIcon />}
            {copied ? 'Copied' : 'Copy prompt'}
          </Button>
          <Button size="lg" variant="outline" onClick={onContinue}>
            Continue without setup
          </Button>
        </div>
        <p className="text-sm text-muted-foreground">
          When your agent is done, reload this page. Without setup, Fleet works on this machine alone; this browser won't ask again.
        </p>
      </main>
    </div>
  )
}
