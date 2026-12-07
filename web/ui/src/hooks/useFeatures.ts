import { createContext, useCallback, useContext, useEffect, useState } from 'react'

import { api } from '@/api/client'
import type { Feature, FeatureId, FeaturesResponse } from '@/api/types'

/**
 * The optional features of the server the UI loaded from (lib/features.mjs), shared by Settings'
 * nav (an on/off mark per feature) and the feature pages: what `GET /api/features` answered, the
 * switches flipped in this visit and the restart that applies them.
 */
export interface FeaturesStore {
  data: FeaturesResponse | null
  error: string | null
  /** Switches flipped in this visit: the config's new value (the server still runs the old one). */
  saved: Partial<Record<FeatureId, boolean>>
  busy: FeatureId | null
  restarting: boolean
  /** Something was written in this visit that the server applies when it restarts. */
  pending: boolean
  flip: (f: Feature, on: boolean) => Promise<void>
  configured: (id: FeatureId) => void
  restart: () => Promise<void>
}

const FeaturesContext = createContext<FeaturesStore | null>(null)
export const FeaturesProvider = FeaturesContext.Provider
export const useFeatures = () => useContext(FeaturesContext)

/** The store, held once by the Settings screen so the nav and the open page agree. */
export function useFeaturesStore(): FeaturesStore {
  const [data, setData] = useState<FeaturesResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState<Partial<Record<FeatureId, boolean>>>({})
  const [busy, setBusy] = useState<FeatureId | null>(null)
  // Features whose settings were saved in this visit (they apply after a restart).
  const [configuredIds, setConfigured] = useState<Set<FeatureId>>(() => new Set())
  const [restarting, setRestarting] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    api
      .features({ signal: controller.signal })
      .then(setData)
      .catch((err) => {
        if (!controller.signal.aborted) setError((err as Error)?.message || 'could not load the features')
      })
    return () => controller.abort()
  }, [])

  const flip = useCallback(async (f: Feature, on: boolean) => {
    setBusy(f.id)
    setError(null)
    try {
      await api.setFeature(f.id, on)
      setSaved((s) => ({ ...s, [f.id]: on }))
    } catch (err) {
      setError((err as Error)?.message || 'could not save')
    } finally {
      setBusy(null)
    }
  }, [])

  const configured = useCallback((id: FeatureId) => setConfigured((c) => new Set(c).add(id)), [])

  // Restart this server, wait until it answers again, then reload: the app picks the features up.
  const restart = useCallback(async () => {
    if (!data) return
    setRestarting(true)
    setError(null)
    try {
      await api.restartHostWeb(data.host)
      const until = Date.now() + 60_000
      await new Promise((r) => setTimeout(r, 1500))
      while (Date.now() < until) {
        try {
          await api.features()
          window.location.reload()
          return
        } catch {
          await new Promise((r) => setTimeout(r, 1000))
        }
      }
      setError('the server did not come back within a minute — reload the page')
    } catch (err) {
      setError((err as Error)?.message || 'could not restart')
    }
    setRestarting(false)
  }, [data])

  const pending = configuredIds.size > 0 || (data?.features ?? []).some((f) => saved[f.id] !== undefined && saved[f.id] !== f.enabled)
  return { data, error, saved, busy, restarting, pending, flip, configured, restart }
}
