import { useSyncExternalStore } from 'react'

import { liveStore, type LiveSnapshot } from '@/lib/liveRecorder'

/** This device's Live voice (lib/liveRecorder.ts). */
export function useLive(): LiveSnapshot {
  return useSyncExternalStore(liveStore.subscribe, liveStore.get, liveStore.get)
}
