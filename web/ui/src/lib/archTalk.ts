/**
 * Talking with an agent about an architecture map (plain/internal/core/architecture-maps.plain): the
 * conversation's events folded into messages, and the viewer side — what the person sees, read
 * through the viewer's `window.__map` hook, and the map commands the agent sends, run through it.
 */

export type TalkStatus = 'starting' | 'warming' | 'ready' | 'busy' | 'closed' | 'error'

export interface TalkAgent {
  id: 'claude' | 'codex' | 'pi'
  label: string
  available: boolean
  model: string | null
}

export interface TalkTurnMs {
  ttft: number | null
  firstTool: number | null
  total: number
}

export interface TalkSession {
  host: string
  id: string
  archId: string
  agent: TalkAgent['id']
  label: string
  model: string | null
  status: TalkStatus
  error: string | null
  startedAt: number
  warmMs: number | null
  turns: TalkTurnMs[]
  last: number
}

export type TalkEvent = { seq: number; at: number } & (
  | { type: 'status'; status: TalkStatus; error?: string; why?: string }
  | { type: 'warm'; ms: number }
  | { type: 'turn'; turn: number; phase: 'start'; text: string }
  | { type: 'turn'; turn: number; phase: 'end'; text: string; error?: string; ms: TalkTurnMs }
  | { type: 'delta'; turn: number; text: string }
  | { type: 'tool'; turn: number; name: string; args: Record<string, unknown> }
  | { type: 'map'; cmd: number; name: 'show' | 'flow' | 'persp'; args: Record<string, unknown> }
)

/** What the viewer shows, as the server's tools read it (lib/arch-talk.mjs viewSummary). */
export interface MapView {
  sel: { type: string; id?: string; edgeIds?: string[] } | null
  persp: string
  flowId: string | null
  step: number
  drill: string | null
  k: number
  onScreen: string[]
}

export interface TalkMove {
  /** the tool: show, play_flow, set_perspective (map moves) or a lookup */
  name: string
  label: string
}

export interface TalkMessage {
  key: string
  role: 'user' | 'agent'
  turn: number
  text: string
  /** the [map: …] line the server put ahead of the person's words */
  context: string | null
  moves: TalkMove[]
  done: boolean
  error: string | null
  ms: TalkTurnMs | null
}

type Title = (id: string) => string
const MOVES: Record<string, (a: Record<string, unknown>, t: Title) => string> = {
  show: (a, t) => `showed ${t(String(a.id ?? ''))}`,
  play_flow: (a, t) => `${t(String(a.id ?? ''))} · step ${String(a.step ?? 1)}`,
  set_perspective: (a) => `${String(a.perspective ?? '')} view`,
  describe: (a, t) => `read ${t(String(a.id ?? ''))}`,
  search: (a) => `searched “${String(a.query ?? '')}”`,
  list_flows: (a) => (a.id ? `read use case ${String(a.id)}` : a.query ? `use cases “${String(a.query)}”` : 'use cases'),
  viewer_state: () => 'looked at the map',
  diff_changes: () => 'read the changes',
}
export const MAP_MOVES = new Set(['show', 'play_flow', 'set_perspective'])
export const moveLabel = (name: string, args: Record<string, unknown>, title: Title = (id) => id) => (MOVES[name] ?? (() => name))(args ?? {}, title)

/** `[map: …]\nquestion` → its two parts. */
export function splitContext(text: string): { context: string | null; text: string } {
  const m = /^(\[map: [^\n]*\])\n([\s\S]*)$/.exec(text)
  return m ? { context: m[1], text: m[2] } : { context: null, text }
}

/** Folds events into the conversation's messages (pure: the previous list is not changed). */
export function applyTalkEvents(messages: TalkMessage[], events: TalkEvent[], title?: Title): TalkMessage[] {
  let out = messages
  const agentOf = (turn: number) => out.findIndex((m) => m.role === 'agent' && m.turn === turn)
  const patch = (i: number, p: Partial<TalkMessage>) => {
    out = out.map((m, j) => (j === i ? { ...m, ...p } : m))
  }
  for (const e of events) {
    if (e.type === 'turn' && e.phase === 'start') {
      if (out.some((m) => m.role === 'user' && m.turn === e.turn)) continue
      const { context, text } = splitContext(e.text)
      out = [
        ...out,
        { key: `u${e.turn}`, role: 'user', turn: e.turn, text, context, moves: [], done: true, error: null, ms: null },
        { key: `a${e.turn}`, role: 'agent', turn: e.turn, text: '', context: null, moves: [], done: false, error: null, ms: null },
      ]
    } else if (e.type === 'delta') {
      const i = agentOf(e.turn)
      if (i >= 0) patch(i, { text: out[i].text + e.text })
    } else if (e.type === 'tool') {
      const i = agentOf(e.turn)
      if (i >= 0) patch(i, { moves: [...out[i].moves, { name: e.name, label: moveLabel(e.name, e.args, title) }] })
    } else if (e.type === 'turn' && e.phase === 'end') {
      const i = agentOf(e.turn)
      if (i >= 0) patch(i, { done: true, error: e.error ?? null, ms: e.ms, text: out[i].text || e.text })
    } else if (e.type === 'status' && (e.status === 'closed' || e.status === 'error')) {
      // a turn the agent never finished
      out = out.map((m) => (m.role === 'agent' && !m.done ? { ...m, done: true, error: m.error ?? e.error ?? 'the conversation ended' } : m))
    }
  }
  return out
}

// ---- the viewer frame (same origin) ------------------------------------------------------------

interface MapNode {
  id: string
  title?: string
  kind?: string
  children: string[]
  _vis?: number
}
interface MapHook {
  S: { sel: { type: string; id?: string; edgeIds?: string[] } | null; persp: string; flowId: string | null; step: number; drill: string | null }
  T: { x: number; y: number; k: number }
  L: unknown
  M: { byId: Map<string, MapNode>; pre: MapNode[]; root: MapNode; containers?: MapNode[]; flows: { id: string; title?: string; steps: unknown[] }[] } | null
  rectOf: (id: string) => { x: number; y: number; w: number; h: number } | null
  select: (id: string | null) => void
  setPersp: (p: string, o?: { camera?: boolean }) => void
  goStep: (i: number) => void
  focusNode: (id: string, o?: { open?: boolean }) => void
  idle: () => Promise<void>
}

export function mapHook(win: Window | null | undefined): MapHook | null {
  try {
    const m = (win as unknown as { __map?: MapHook } | null)?.__map
    return m?.M && m.L ? m : null
  } catch {
    return null
  }
}

/** What the person sees: selection, perspective, use case step, zoom, the biggest boxes on screen. */
export function readMapView(win: Window | null | undefined): MapView | null {
  const m = mapHook(win)
  if (!m?.M) return null
  const { S, T } = m
  const cv = win?.document.getElementById('cv')?.getBoundingClientRect()
  let onScreen: string[] = []
  if (cv) {
    const view = { x: -T.x / T.k, y: -T.y / T.k, w: cv.width / T.k, h: cv.height / T.k }
    onScreen = m.M.pre
      .filter((n) => n !== m.M!.root && (n._vis ?? 0) > 0.01)
      .map((n) => [n.id, m.rectOf(n.id)] as const)
      .filter(([, r]) => r && r.x < view.x + view.w && r.x + r.w > view.x && r.y < view.y + view.h && r.y + r.h > view.y && r.w * T.k > 40)
      .sort((a, b) => b[1]!.w * b[1]!.h - a[1]!.w * a[1]!.h)
      .slice(0, 25)
      .map(([id]) => id)
  }
  return { sel: S.sel ? { type: S.sel.type, id: S.sel.id, edgeIds: S.sel.edgeIds } : null, persp: S.persp, flowId: S.flowId, step: S.step, drill: S.drill, k: Math.round(T.k * 100) / 100, onScreen }
}

/** A cheap signature: the view changed enough to tell the server. */
export const viewSig = (v: MapView | null) => (v ? JSON.stringify([v.sel?.type, v.sel?.id, v.persp, v.flowId, v.step, v.drill, v.onScreen.slice(0, 8)]) : '')

/** Runs a map command from the agent in the viewer; resolves when the camera has settled. */
export async function runMapCommand(win: Window | null | undefined, cmd: { name: string; args: Record<string, unknown> }): Promise<void> {
  const m = mapHook(win)
  if (!m?.M) throw new Error('the map is not loaded')
  const a = cmd.args ?? {}
  if (cmd.name === 'show') {
    const id = String(a.id ?? '')
    const n = m.M.byId.get(id)
    if (!n) throw new Error(`no box ${id} on this map`)
    if (m.S.persp === 'flows') m.setPersp('structure', { camera: false })
    m.select(id)
    m.focusNode(id, { open: n.children.length > 0 && n.kind !== 'group' })
  } else if (cmd.name === 'flow') {
    const id = String(a.id ?? '')
    if (!m.M.flows.some((f) => f.id === id)) throw new Error(`no use case ${id} on this map`)
    const step = Math.max(0, Number(a.step) || 0)
    if (m.S.persp === 'flows' && m.S.flowId === id) m.goStep(step)
    else {
      m.S.flowId = id
      m.S.step = step
      m.setPersp('flows')
    }
  } else if (cmd.name === 'persp') m.setPersp(String(a.p ?? 'structure'))
  else throw new Error(`unknown map command ${cmd.name}`)
  await Promise.race([m.idle(), new Promise((r) => setTimeout(r, 2500))])
}

/** A box's or a use case's title on the map in `win`, else the id. */
export function mapTitle(win: Window | null | undefined, id: string): string {
  const m = mapHook(win)
  return m?.M?.byId.get(id)?.title ?? m?.M?.flows.find((f) => f.id === id)?.title ?? id
}

/** Words the transcriber should expect on this map: its name and its repos' boxes (`pay-api`, not "pay API key"). */
export function mapVoiceHint(win: Window | null | undefined, name: string): string {
  const titles = (mapHook(win)?.M?.containers ?? []).map((c) => c.title).filter(Boolean)
  return [`architecture map of ${name}`, ...titles].join(', ').slice(0, 800)
}
