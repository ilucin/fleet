import { useState, type ReactNode } from 'react'
import {
  ClockPlusIcon,
  CopyIcon,
  ExternalLinkIcon,
  GitPullRequestIcon,
  KeyRoundIcon,
  Link2Icon,
  ListTodoIcon,
  Loader2Icon,
  type LucideIcon,
  MessagesSquareIcon,
  PencilIcon,
  PlusIcon,
  UnlinkIcon,
  UsersRoundIcon,
  XIcon,
} from 'lucide-react'
import { toast } from 'sonner'

import { api } from '@/api/client'
import type { GithubLink, GithubStatus, ProductiveLink, ProductiveStatus, Session, SlackLink, SlackMinutes, VerandaLink } from '@/api/types'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { refreshGithub, useGithub } from '@/hooks/useGithub'
import { useNow } from '@/hooks/useNow'
import { refreshProductive, useProductive } from '@/hooks/useProductive'
import { refreshSlack, SLACK_DURATIONS, slackDuration, slackLeft, toSlackMinutes, useSessionSlackLinks, useSlack } from '@/hooks/useSlack'
import { refreshVeranda, useSessionVerandaLink, useVeranda } from '@/hooks/useVeranda'
import { copyText } from '@/lib/clipboard'
import { detectConnectionKind, KEEP_OPTIONS, keepLabel, keepValue, CONNECTION_KINDS, CONNECTION_LABEL, ROOM_RE } from '@/lib/connections'
import type { ConnectionKind } from '@/lib/sessions'

const ICON: Record<ConnectionKind, LucideIcon> = { slack: MessagesSquareIcon, github: GitPullRequestIcon, productive: ListTodoIcon, veranda: UsersRoundIcon }

const PLACEHOLDER: Record<ConnectionKind, string> = {
  slack: 'Slack thread or channel, @person',
  github: 'GitHub PR',
  productive: 'Productive task',
  veranda: 'Veranda room',
}

/** Veranda rooms always expire (at most 30 days). */
const VERANDA_DURATIONS = [
  { label: '1h', minutes: 60 },
  { label: '2h', minutes: 120 },
  { label: '4h', minutes: 240 },
  { label: '1d', minutes: 24 * 60 },
  { label: '1w', minutes: 7 * 24 * 60 },
]

const VERANDA_STATE = { busy: 'working', idle: 'idle', waiting: 'waiting on you' } as const

const END_LABEL: Record<string, string> = {
  expired: 'expired',
  unlinked: 'disconnected',
  'room-closed': 'room closed',
  'session-gone': 'session ended',
  closed: 'closed',
  merged: 'merged',
  'closed-by-owner': 'session closed by you',
}

/** The passphrase of the last Veranda link made here, per session: shown once, kept until dismissed or the page reloads. */
const shown = new Map<string, { room: string; passphrase: string; url: string | null }>()

const chip = 'h-8 rounded-full border border-border bg-card px-3 text-xs data-[state=on]:border-primary/50 data-[state=on]:bg-accent'

/** The form's state: a new link (any kind), or the settings of an active GitHub / Productive link. */
interface Draft {
  kind: ConnectionKind | null
  /** Set by hand: detection no longer changes it. */
  picked: boolean
  url: string
  editing: string | null
  minutes: number
  slackMinutes: SlackMinutes
  mode: 'mention' | 'proactive'
  title: string
  note: string
  keep: string
}

const freshDraft = (): Draft => ({
  kind: null,
  picked: false,
  url: '',
  editing: null,
  minutes: 120,
  slackMinutes: 'forever',
  mode: 'mention',
  title: '',
  note: '',
  keep: 'default',
})

/** Button size: the Details panel's one size (xs on desktop, sm in the mobile drawer). */
type Size = 'xs' | 'sm'

/**
 * Details → Connections: every connection of the session in one place — Slack threads, a Veranda room, GitHub
 * PRs and Productive tasks it follows — with what each allows (Disconnect, +1h, Edit), the ones it had
 * before ("Reconnect"), and "Connect": paste a Slack link or @person, a PR, a task or a room name,
 * and the form shows that kind's settings. A kind this fleet has no bridge for is not offered; each
 * bridge reaches sessions on the other hosts through their web servers.
 */
export function ConnectionsSection({ host, session: s, size = 'sm' }: { host: string; session: Session | null; size?: Size }) {
  const slack = useSlack()
  const veranda = useVeranda()
  const github = useGithub()
  const productive = useProductive()
  const slackLinks = useSessionSlackLinks(host, s?.session_id)
  const verandaLink = useSessionVerandaLink(host, s?.session_id)
  const now = useNow(30 * 1000)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [, setTick] = useState(0)

  const sid = s?.session_id ?? null
  const available = CONNECTION_KINDS.filter((k) =>
    k === 'slack'
      ? Boolean(slack?.enabled)
      : k === 'veranda'
        ? Boolean(veranda?.configured && veranda.enabled)
        : k === 'github'
          ? Boolean(github?.enabled)
          : Boolean(productive?.enabled),
  )
  const mine = <L extends { host: string | null; session: string }>(ls: L[] | undefined, bridge: string | null | undefined) =>
    (ls ?? []).filter((l) => (l.host ?? bridge) === host && l.session === sid)
  const ghLinks = mine(github?.links, github?.host)
  const ptLinks = mine(productive?.links, productive?.host)

  if (!sid || (!available.length && !slackLinks.length && !verandaLink && !ghLinks.length && !ptLinks.length)) return null
  const key = `${host}/${sid}`
  const secret = shown.get(key) ?? null

  // Ended links (newest first), one per place, none it is linked to again already.
  const pastOf = <L extends { host: string | null; session: string }>(ended: L[] | undefined, bridge: string | null | undefined, place: (l: L) => string, active: L[]) => {
    const seen = new Set(active.map(place))
    const out: L[] = []
    for (const l of mine(ended, bridge)) {
      if (seen.has(place(l))) continue
      seen.add(place(l))
      out.push(l)
    }
    return out
  }
  const slackPlace = (l: SlackLink) => `${l.channel}/${l.threadTs ?? ''}`
  const pastSlack = available.includes('slack') ? pastOf(slack?.ended, slack?.host, slackPlace, slackLinks) : []
  const pastVeranda = available.includes('veranda') && !verandaLink ? pastOf(veranda?.ended, veranda?.host, (l: VerandaLink) => l.room, []) : []
  // A merged or closed PR, a closed task: nothing to link again.
  const pastGithub = available.includes('github') ? pastOf(github?.ended, github?.host, (l: GithubLink) => l.url, ghLinks).filter((l) => l.endReason === 'unlinked') : []
  const pastProductive = available.includes('productive')
    ? pastOf(productive?.ended, productive?.host, (l: ProductiveLink) => l.taskId, ptLinks).filter((l) => l.endReason === 'unlinked')
    : []
  // Veranda: one room per session.
  const addable = available.filter((k) => k !== 'veranda' || !verandaLink)

  /** One action at a time; a failure is a toast. */
  const act = async (id: string, what: string, fn: () => Promise<unknown>) => {
    if (busy) return false
    setBusy(id)
    try {
      await fn()
      return true
    } catch (err) {
      toast.error(`${what} failed`, { description: (err as Error)?.message })
      return false
    } finally {
      setBusy(null)
    }
  }

  const unlink = (kind: ConnectionKind, id: string, room?: string, bridge?: string) =>
    void act(id, 'Disconnect', async () => {
      if (kind === 'slack') await api.slackUnlink(id).then(refreshSlack)
      else if (kind === 'veranda') await api.verandaUnlink(room!).then(refreshVeranda)
      else if (kind === 'github') await api.githubUnlink(id, bridge).then(refreshGithub)
      else await api.productiveUnlink(id, bridge).then(refreshProductive)
      toast.success(`Disconnected from ${CONNECTION_LABEL[kind]}`)
    })

  const linkVeranda = async (body: { room: string; minutes: number; title?: string; note?: string; keep?: string }) => {
    const l = await api.verandaLink({ host, session: sid, ...body })
    if (l.passphrase) {
      shown.set(key, { room: l.room, passphrase: l.passphrase, url: l.url })
      setTick((n) => n + 1)
    }
    toast.success('Connected to Veranda', {
      description: l.passphrase ? `room ${l.room} until ${clock(l.until)} — pass the passphrase on to the guests` : `joined room ${l.room} until ${clock(l.until)} — the passphrase stays as it was`,
    })
    await refreshVeranda()
  }

  const follow = async (kind: 'github' | 'productive', body: { url: string; task?: string; keep?: string }) => {
    const l = kind === 'github' ? await api.githubLink({ host, session: sid, ...body }) : await api.productiveLink({ host, session: sid, ...body })
    const what = kind === 'github' ? `${(l as GithubLink).repo}#${l.number}` : `task #${l.number ?? (l as ProductiveLink).taskId}`
    toast.success(l.renewed ? `${CONNECTION_LABEL[kind]} connection updated` : `Connected to ${CONNECTION_LABEL[kind]}`, { description: [what, l.title].filter(Boolean).join(' · ') })
    await (kind === 'github' ? refreshGithub() : refreshProductive())
  }

  const submit = async () => {
    if (!draft?.kind || busy) return
    const d = draft
    const url = d.url.trim()
    const note = d.note.trim()
    const ok = await act('link', d.editing ? 'Save' : `Connect to ${CONNECTION_LABEL[d.kind!]}`, async () => {
      if (d.kind === 'slack') {
        const l = await api.slackLink({ host, session: sid, url, minutes: d.slackMinutes, mode: d.mode, keep: d.keep, ...(note ? { task: note } : {}) })
        toast.success(l.renewed ? 'Slack connection renewed' : 'Connected to Slack', { description: slackUntil(l.until) })
        await refreshSlack()
      } else if (d.kind === 'veranda') {
        await linkVeranda({ room: url, minutes: d.minutes, keep: d.keep, ...(d.title.trim() ? { title: d.title.trim() } : {}), ...(note ? { note } : {}) })
      } else {
        await follow(d.kind!, { url, keep: d.keep, ...(note || d.editing ? { task: note } : {}) })
      }
    })
    if (ok) setDraft(null)
  }

  const edit = (kind: 'github' | 'productive', l: GithubLink | ProductiveLink) =>
    setDraft({ ...freshDraft(), kind, picked: true, url: l.url, editing: l.id, note: l.task, keep: keepValue(l.keep) })

  const setUrl = (url: string) =>
    setDraft((d) => {
      if (!d) return d
      const found = detectConnectionKind(url, addable)
      return { ...d, url: d.kind === 'veranda' ? url.toLowerCase() : url, kind: d.picked ? d.kind : (found ?? d.kind) }
    })

  const kind = draft?.kind ?? null
  const url = draft?.url.trim() ?? ''
  const valid =
    kind === 'veranda'
      ? ROOM_RE.test(url)
      : kind === 'github'
        ? detectConnectionKind(url, ['github']) === 'github'
        : kind === 'productive'
          ? detectConnectionKind(url, ['productive']) === 'productive' || /^#?\d+$/.test(url)
          : url !== ''

  return (
    <section className="py-1">
      <div className="flex items-center justify-between gap-2 pt-2 pb-1">
        <h3 className="text-[0.6875rem] font-semibold tracking-wider text-dimmer uppercase">Connections</h3>
        {!draft && addable.length ? (
          <Button variant="outline" size={size} title={`Let people talk to this session from ${joinOr(addable.map((k) => CONNECTION_LABEL[k]))}`} onClick={() => setDraft(freshDraft())}>
            <PlusIcon />
            Connect
          </Button>
        ) : null}
      </div>
      <div className="divide-y divide-border/60">
        {secret ? (
          <LinkRow kind="veranda" icon={KeyRoundIcon} title={<code className="font-mono select-all">{secret.passphrase}</code>} sub={`Passphrase of room ${secret.room} — shown only now; pass it on to the guests`}>
            <Button
              variant="outline"
              size={size}
              onClick={() => void copyText(secret.url ? `${secret.url}\nRoom: ${secret.room}\nPassphrase: ${secret.passphrase}` : secret.passphrase).then((ok) => ok && toast.success('Copied'))}
            >
              <CopyIcon />
              Copy
            </Button>
            <Button
              variant="ghost"
              size={size === 'xs' ? 'icon-xs' : 'icon-sm'}
              aria-label="Hide the passphrase"
              onClick={() => {
                shown.delete(key)
                setTick((n) => n + 1)
              }}
            >
              <XIcon />
            </Button>
          </LinkRow>
        ) : null}

        {slackLinks.map((l) => (
          <LinkRow
            key={l.id}
            kind="slack"
            href={l.permalink}
            title={`${slackPlaceName(l)} · ${l.until == null ? 'no end' : `${slackLeft(l.until, now)} left`}`}
            sub={[l.mode === 'proactive' ? 'Proactive' : 'When mentioned', l.task || 'the work of this session', l.asleep ? 'asleep' : keepLabel(l.sleepsAfter), `${l.delivered} in · ${l.replies} out`, l.pending ? `${l.pending} waiting` : null]}
          >
            <UnlinkButton size={size} busy={busy === l.id} disabled={busy != null} onClick={() => unlink('slack', l.id)} />
          </LinkRow>
        ))}

        {ghLinks.map((l) => (
          <LinkRow key={l.id} kind="github" href={l.url} title={`${l.repo}#${l.number}${l.title ? ` · ${l.title}` : ''}`} sub={followSub(l, `@${l.login}`)}>
            <EditButton size={size} disabled={busy != null} onClick={() => edit('github', l)} />
            <UnlinkButton size={size} busy={busy === l.id} disabled={busy != null} onClick={() => unlink('github', l.id, undefined, l.bridge)} />
          </LinkRow>
        ))}

        {ptLinks.map((l) => (
          <LinkRow key={l.id} kind="productive" href={l.url} title={`#${l.number ?? l.taskId}${l.title ? ` · ${l.title}` : ''}`} sub={followSub(l, l.me?.name ?? null)}>
            <EditButton size={size} disabled={busy != null} onClick={() => edit('productive', l)} />
            <UnlinkButton size={size} busy={busy === l.id} disabled={busy != null} onClick={() => unlink('productive', l.id, undefined, l.bridge)} />
          </LinkRow>
        ))}

        {verandaLink ? (
          <LinkRow
            kind="veranda"
            href={verandaLink.url ?? undefined}
            title={`Room ${verandaLink.room} · ${slackLeft(verandaLink.until, now)} left`}
            sub={[
              verandaLink.title,
              verandaLink.asleep ? 'asleep' : verandaLink.state ? VERANDA_STATE[verandaLink.state] : null,
              verandaLink.asleep ? null : keepLabel(verandaLink.sleepsAfter),
              `${verandaLink.delivered} in · ${verandaLink.replies} out`,
              verandaLink.pending ? `${verandaLink.pending} waiting` : null,
              verandaLink.note || null,
            ]}
          >
            <Button
              variant="outline"
              size={size}
              disabled={busy != null}
              onClick={() =>
                void act('extend', 'Extend', async () => {
                  const l = await api.verandaExtend(verandaLink.room, 60)
                  toast.success('Veranda connection extended', { description: `room ${l.room}, ${slackLeft(l.until, Date.now())} left` })
                  await refreshVeranda()
                })
              }
            >
              {busy === 'extend' ? <Loader2Icon className="animate-spin" /> : <ClockPlusIcon />}
              +1h
            </Button>
            <UnlinkButton size={size} busy={busy === verandaLink.id} disabled={busy != null} onClick={() => unlink('veranda', verandaLink.id, verandaLink.room)} />
          </LinkRow>
        ) : null}

        {pastSlack.map((l) => (
          <LinkRow key={l.id} kind="slack" muted href={l.permalink} title={`${slackPlaceName(l)} · ${l.endReason === 'expired' ? 'expired' : 'disconnected'}`} sub={[l.mode === 'proactive' ? 'Proactive' : 'When mentioned', l.task || 'the work of this session']}>
            <AgainButton
              size={size}
              busy={busy === l.id}
              disabled={busy != null}
              label={`Reconnect · ${slackDuration(l.minutes)}`}
              onClick={() =>
                void act(l.id, 'Reconnect', async () => {
                  const n = await api.slackRelink(l.id)
                  toast.success('Reconnected to Slack', { description: slackUntil(n.until) })
                  await refreshSlack()
                })
              }
            />
          </LinkRow>
        ))}

        {pastGithub.map((l) => (
          <LinkRow key={l.id} kind="github" muted href={l.url} title={`${l.repo}#${l.number} · ${endLabel(l.endReason)}`} sub={[l.title, l.task || 'the work of this session']}>
            <AgainButton size={size} busy={busy === l.id} disabled={busy != null} onClick={() => void act(l.id, 'Reconnect', () => follow('github', { url: l.url, task: l.task, keep: keepValue(l.keep) }))} />
          </LinkRow>
        ))}

        {pastProductive.map((l) => (
          <LinkRow key={l.id} kind="productive" muted href={l.url} title={`#${l.number ?? l.taskId} · ${endLabel(l.endReason)}`} sub={[l.title, l.task || 'the work of this session']}>
            <AgainButton size={size} busy={busy === l.id} disabled={busy != null} onClick={() => void act(l.id, 'Reconnect', () => follow('productive', { url: l.url, task: l.task, keep: keepValue(l.keep) }))} />
          </LinkRow>
        ))}

        {pastVeranda.map((l) => (
          <LinkRow key={l.id} kind="veranda" muted title={`Room ${l.room} · ${endLabel(l.endReason)}`} sub={[l.title, l.note || 'no instructions']}>
            <AgainButton
              size={size}
              busy={busy === l.id}
              disabled={busy != null}
              label={`Reconnect · ${slackDuration(l.minutes)}`}
              onClick={() => void act(l.id, 'Connect to Veranda', () => linkVeranda({ room: l.room, minutes: l.minutes, ...(l.title ? { title: l.title } : {}), ...(l.note ? { note: l.note } : {}) }))}
            />
          </LinkRow>
        ))}

        {draft ? (
          <div className="flex flex-col gap-2 py-2">
            {draft.editing ? (
              <div className="truncate text-sm">
                {CONNECTION_LABEL[draft.kind!]} · <span className="text-muted-foreground">{draft.url}</span>
              </div>
            ) : (
              <>
                <Input
                  autoFocus
                  value={draft.url}
                  onChange={(e) => setUrl(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && valid && void submit()}
                  placeholder={addable.map((k) => PLACEHOLDER[k]).join(', ')}
                  aria-invalid={kind != null && url !== '' && !valid}
                  className="h-9 text-sm"
                />
                {addable.length > 1 ? (
                  <ToggleGroup
                    type="single"
                    value={kind ?? ''}
                    onValueChange={(v) => v && setDraft((d) => d && { ...d, kind: v as ConnectionKind, picked: true, url: v === 'veranda' ? d.url.toLowerCase() : d.url })}
                    aria-label="Connect to"
                    className="flex-wrap justify-start"
                  >
                    {addable.map((k) => {
                      const Icon = ICON[k]
                      return (
                        <ToggleGroupItem key={k} value={k} className={chip}>
                          <Icon className="size-3.5" />
                          {CONNECTION_LABEL[k]}
                        </ToggleGroupItem>
                      )
                    })}
                  </ToggleGroup>
                ) : null}
              </>
            )}

            {kind === 'slack' ? (
              <>
                <ToggleGroup type="single" value={String(draft.slackMinutes)} onValueChange={(v) => v && setDraft((d) => d && { ...d, slackMinutes: toSlackMinutes(v) })} aria-label="How long" className="flex-wrap justify-start">
                  {SLACK_DURATIONS.map((o) => (
                    <ToggleGroupItem key={o.minutes} value={String(o.minutes)} className={chip}>
                      {o.label}
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
                <ToggleGroup type="single" value={draft.mode} onValueChange={(v) => v && setDraft((d) => d && { ...d, mode: v as Draft['mode'] })} aria-label="When it speaks" className="flex-wrap justify-start">
                  <ToggleGroupItem value="mention" title="Woken when someone mentions the app or DMs it, and by messages in threads it has posted in; the rest goes along as context" className={chip}>
                    When mentioned
                  </ToggleGroupItem>
                  <ToggleGroupItem value="proactive" title="Sees every message and steps in when it judges it should (your instructions say how much)" className={chip}>
                    Proactive
                  </ToggleGroupItem>
                </ToggleGroup>
              </>
            ) : kind === 'veranda' ? (
              <>
                <ToggleGroup type="single" value={String(draft.minutes)} onValueChange={(v) => v && setDraft((d) => d && { ...d, minutes: Number(v) })} aria-label="How long" className="flex-wrap justify-start">
                  {VERANDA_DURATIONS.map((o) => (
                    <ToggleGroupItem key={o.minutes} value={String(o.minutes)} className={chip}>
                      {o.label}
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
                <Input value={draft.title} onChange={(e) => setDraft((d) => d && { ...d, title: e.target.value })} maxLength={120} placeholder="Title the guests see (optional)" className="h-9 text-sm" />
              </>
            ) : null}

            {kind ? <KeepPicker value={draft.keep} onChange={(keep) => setDraft((d) => d && { ...d, keep })} /> : null}

            {kind ? (
              <Textarea
                value={draft.note}
                onChange={(e) => setDraft((d) => d && { ...d, note: e.target.value })}
                rows={3}
                maxLength={1000}
                placeholder={
                  kind === 'veranda'
                    ? 'Instructions: what it may help the guests with, and what not'
                    : kind === 'slack'
                      ? 'Instructions: what it may help with, tone, when to step in (default: the work of this session)'
                      : 'Instructions: what to do with it (default: the work of this session)'
                }
                className="min-h-0 text-sm"
              />
            ) : null}

            <p className="text-xs text-dimmer">{hint(draft, kind, url, valid, addable, account(kind, host, github, productive))}</p>

            <div className="flex justify-end gap-2">
              <Button variant="ghost" size={size} onClick={() => setDraft(null)}>
                Cancel
              </Button>
              <Button size={size} disabled={!kind || !valid || busy != null} onClick={() => void submit()}>
                {busy === 'link' ? <Loader2Icon className="animate-spin" /> : draft.editing ? <PencilIcon /> : <PlusIcon />}
                {draft.editing ? 'Save' : 'Connect'}
              </Button>
            </div>
          </div>
        ) : !slackLinks.length && !ghLinks.length && !ptLinks.length && !verandaLink && !secret && addable.length ? (
          <p className="py-1 text-xs text-dimmer">None: connect {joinOr(addable.map((k) => CONNECTION_LABEL[k]))} to let people talk to this session</p>
        ) : null}
      </div>
    </section>
  )
}

function LinkRow({
  kind,
  icon,
  title,
  sub,
  href,
  muted = false,
  children,
}: {
  kind: ConnectionKind
  icon?: LucideIcon
  title: ReactNode
  sub: string | (string | null | undefined | false)[]
  href?: string
  muted?: boolean
  children: ReactNode
}) {
  const Icon = icon ?? ICON[kind]
  const subText = Array.isArray(sub) ? sub.filter(Boolean).join(' · ') : sub
  const head = (
    <>
      <Icon className={muted ? 'size-3.5 shrink-0 text-dimmer' : 'size-3.5 shrink-0 text-primary'} aria-label={CONNECTION_LABEL[kind]} />
      <span className="truncate">{title}</span>
      {href ? <ExternalLinkIcon className="size-3 shrink-0 text-dimmer" /> : null}
    </>
  )
  const cls = `inline-flex max-w-full min-w-0 items-center gap-1 text-sm ${muted ? 'text-muted-foreground' : ''}`
  return (
    <div className="flex min-h-9 flex-wrap items-center justify-between gap-x-3 gap-y-1 py-1">
      <div className="min-w-0 flex-1">
        {href ? (
          <a href={href} target="_blank" rel="noreferrer" className={`${cls} hover:underline`}>
            {head}
          </a>
        ) : (
          <div className={cls}>{head}</div>
        )}
        {subText ? <div className="truncate text-xs text-dimmer">{subText}</div> : null}
      </div>
      <div className="flex shrink-0 gap-1.5">{children}</div>
    </div>
  )
}

/** "Sleep after idle": the connection's own keep, the default (Connections → Settings), or never. */
export function KeepPicker({ value, onChange }: { value: string; onChange: (keep: string) => void }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-xs text-dimmer">Sleep after idle</span>
      <ToggleGroup type="single" value={value} onValueChange={(v) => v && onChange(v)} aria-label="Sleep after idle" className="flex-wrap justify-start">
        {KEEP_OPTIONS.map((o) => (
          <ToggleGroupItem
            key={o.value}
            value={o.value}
            title={o.value === 'default' ? 'As set in Connections → Settings' : o.value === 'never' ? 'Never put to sleep' : `Sleeps after ${o.label} idle; the next event wakes it`}
            className={chip}
          >
            {o.label}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
    </div>
  )
}

function UnlinkButton({ busy, disabled, onClick, size }: { busy: boolean; disabled: boolean; onClick: () => void; size: Size }) {
  return (
    <Button variant="outline" size={size} disabled={disabled} onClick={onClick}>
      {busy ? <Loader2Icon className="animate-spin" /> : <UnlinkIcon />}
      Disconnect
    </Button>
  )
}

function EditButton({ disabled, onClick, size }: { disabled: boolean; onClick: () => void; size: Size }) {
  return (
    <Button variant="outline" size={size === 'xs' ? 'icon-xs' : 'icon-sm'} aria-label="Edit the connection" title="Edit" disabled={disabled} onClick={onClick}>
      <PencilIcon />
    </Button>
  )
}

function AgainButton({ busy, disabled, onClick, label = 'Reconnect', size }: { busy: boolean; disabled: boolean; onClick: () => void; label?: string; size: Size }) {
  return (
    <Button variant="outline" size={size} disabled={disabled} onClick={onClick}>
      {busy ? <Loader2Icon className="animate-spin" /> : <Link2Icon />}
      {label}
    </Button>
  )
}

/** A GitHub / Productive link's second line: as whom, instructions, sleep, traffic. */
const followSub = (l: GithubLink | ProductiveLink, as: string | null) => [
  as ? `as ${as}` : null,
  l.task || 'the work of this session',
  l.asleep ? 'asleep' : keepLabel(l.sleepsAfter),
  `${l.delivered} in`,
  l.pending ? `${l.pending} waiting` : null,
]

/** The account a new link on `host` answers as: the bridge on that host when it has its own, else the main one. */
function account(kind: ConnectionKind | null, host: string, github: GithubStatus | null | undefined, productive: ProductiveStatus | null | undefined): string | null {
  if (kind === 'github') {
    const login = github?.bridges?.find((b) => b.host === host)?.login ?? github?.login
    return login ? `@${login}` : null
  }
  return productive?.bridges?.find((b) => b.host === host)?.me?.name ?? productive?.me?.name ?? null
}

function hint(d: Draft, kind: ConnectionKind | null, url: string, valid: boolean, addable: ConnectionKind[], account: string | null) {
  if (!kind) return url ? `Not something this session can connect to — paste ${joinOr(addable.map((k) => PLACEHOLDER[k]))}.` : `Paste ${joinOr(addable.map((k) => PLACEHOLDER[k]))}.`
  if (url && !valid) {
    if (kind === 'veranda') return 'A room is 1–48 lowercase letters, digits or dashes.'
    if (kind === 'github') return 'A pull request: https://github.com/<owner>/<repo>/pull/<n> or <owner>/<repo>#<n>.'
    if (kind === 'productive') return 'A task: its URL from Productive, or its id.'
  }
  if (kind === 'slack') {
    const how = d.mode === 'proactive' ? 'It sees every message there and posts when it has something useful, as the Slack app.' : 'It answers when someone mentions the app or DMs it, or, in a thread it has posted in, talks to it.'
    return `${how} ${url.startsWith('http') ? 'Invite the app first.' : url ? 'A person: the app DMs with them.' : ''}`.trim()
  }
  if (kind === 'veranda') return 'Opens the room with a new passphrase (shown here once). Guests with a Veranda account and the passphrase talk to this session until the connection ends.'
  const who = kind === 'github' ? 'review requests, mentions and replies in its threads on the PR' : 'comments and changes on the task'
  const ends = kind === 'github' ? 'the PR is merged or closed' : 'the task is closed'
  return `${d.editing ? 'New instructions and sleep for this connection. ' : ''}It gets the ${who} (throttled) and answers there as ${account ?? "the bridge's account"}, until ${ends} or you disconnect it.`
}

const slackPlaceName = (l: SlackLink) => (l.dm ? `DM with ${l.dm.name}` : l.threadTs ? 'Thread' : 'Conversation')

const slackUntil = (until: number | null) => (until == null ? 'until you disconnect it' : `until ${clock(until)}`)

const endLabel = (r: string | null | undefined) => END_LABEL[r ?? ''] ?? r ?? 'ended'

const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

const joinOr = (xs: string[]) => (xs.length <= 1 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} or ${xs.at(-1)}`)
