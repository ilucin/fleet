/**
 * Scroll `id` to the top of its scroller and keep it there while the page settles: files above it
 * load their lines lazily (a card grows from a placeholder to its full height), which pushes the
 * target down after a one-shot scrollIntoView. Each frame re-aligns it while it drifts, until it
 * has stayed put for `stableMs`, `maxMs` ran out, or the user scrolls (wheel, touch, a key).
 * → a cancel function.
 */
export function settleScroll(id: string, { maxMs = 2500, stableMs = 400, tolerance = 2 }: { maxMs?: number; stableMs?: number; tolerance?: number } = {}): () => void {
  let done = false
  let frame = 0
  const start = performance.now()
  let still = start
  let lastTop: number | null = null
  const stop = () => {
    if (done) return
    done = true
    cancelAnimationFrame(frame)
    for (const ev of USER_EVENTS) window.removeEventListener(ev, stop, true)
  }
  for (const ev of USER_EVENTS) window.addEventListener(ev, stop, { capture: true, passive: true })
  const tick = () => {
    if (done) return
    const el = document.getElementById(id)
    const now = performance.now()
    if (el) {
      const top = el.getBoundingClientRect().top
      if (lastTop == null || Math.abs(top - lastTop) > tolerance) {
        el.scrollIntoView({ block: 'start' })
        lastTop = el.getBoundingClientRect().top
        still = now
      } else if (now - still > stableMs) return stop()
    }
    if (now - start > maxMs) return stop()
    frame = requestAnimationFrame(tick)
  }
  frame = requestAnimationFrame(tick)
  return stop
}

const USER_EVENTS = ['wheel', 'touchstart', 'keydown', 'mousedown'] as const
