import { useEffect, useState, type ReactNode } from 'react'

import { api } from '@/api/client'
import { DEFAULT_SETTINGS, SettingsContext, featureActive, type SettingsState } from '@/hooks/useSettings'
import { normalizeModels } from '@/lib/models'
import { parseSetup } from '@/lib/setup'

/** Loads /api/settings once; the app renders with defaults until (or if never) it answers. */
export function SettingsProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<SettingsState>(DEFAULT_SETTINGS)

  useEffect(() => {
    const controller = new AbortController()
    api
      .settings({ signal: controller.signal })
      .then((data) => {
        const quickReplies = Array.isArray(data?.quickReplies)
          ? data.quickReplies.filter((q) => q && typeof q.text === 'string' && q.text)
          : DEFAULT_SETTINGS.quickReplies
        const features = Array.isArray(data?.features) ? data.features : undefined
        const voice = data?.transcribe?.enabled === true
        setSettings({
          self: typeof data?.self === 'string' ? data.self : null,
          hosts: Array.isArray(data?.hosts) ? data.hosts : [],
          quickReplies,
          uploadMaxMB: typeof data?.uploads?.maxMB === 'number' ? data.uploads.maxMB : null,
          models: normalizeModels(data?.models),
          voice,
          dictation: voice && featureActive(features, 'dictation', true),
          features: features ?? [],
          speak: data?.speak?.enabled === true,
          operator: featureActive(features, 'operator', data?.operator?.enabled === true),
          memos: featureActive(features, 'memos', data?.memos?.enabled === true),
          // Opt-in and newer than the switches: an older server has no Live voice.
          live: featureActive(features, 'live', false),
          // Before the switches, the Inbox was always listed and VS Code always offered.
          inbox: featureActive(features, 'inbox', true),
          code: featureActive(features, 'code', true),
          // Lanes came before their switch: an older server has them on.
          lanes: featureActive(features, 'lanes', true),
          // So did Architectures, Session stacks, Slack and GitHub.
          architectures: featureActive(features, 'architectures', true),
          stacks: featureActive(features, 'stacks', true),
          slack: featureActive(features, 'slack', true),
          github: featureActive(features, 'github', true),
          focusHost: typeof data?.focus?.host === 'string' ? data.focus.host : null,
          setup: parseSetup(data?.setup),
          loaded: true,
        })
      })
      .catch(() => {
        if (!controller.signal.aborted) setSettings((s) => ({ ...s, loaded: true }))
      })
    return () => controller.abort()
  }, [])

  return <SettingsContext.Provider value={settings}>{children}</SettingsContext.Provider>
}
