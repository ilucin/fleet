import type { ArchSelection } from '@/components/arch/ArchViewer'

/**
 * The line that names a selected box ahead of a question about it (like the spec map's focus
 * line): what it is, where it sits, where it is stated, and where the whole model can be read.
 */
export function archFocusLine(sel: ArchSelection, ctx: { name: string; host: string; id: string; kind: 'map' | 'diff'; prs?: string[] }): string {
  const parts = [
    `${sel.type === 'node' ? sel.kind : 'relations'} "${sel.title}"`,
    `id ${sel.id}`,
    sel.path.length ? `in ${sel.path.join(' › ')}` : null,
    sel.repo ? `repo ${sel.repo}` : null,
    sel.file ? `stated in ${sel.file}${sel.line ? `:${sel.line}` : ''}` : null,
    sel.diff ? `${sel.diff} by this change` : null,
  ].filter(Boolean)
  const where = ctx.kind === 'diff' ? `the architecture diff of ${(ctx.prs ?? []).join(' + ')}` : 'the architecture map'
  return `[architecture focus: ${parts.join(' · ')} · on ${where} of ${ctx.name}]`
}

/** The whole prompt: the focus line, how to read the model, the question. */
export function archAskPrompt(sel: ArchSelection, question: string, ctx: Parameters<typeof archFocusLine>[1]): string {
  const q = new URLSearchParams({ kind: ctx.kind })
  for (const p of ctx.prs ?? []) q.append('pr', p)
  const model = `/api/hosts/${encodeURIComponent(ctx.host)}/architectures/${encodeURIComponent(ctx.id)}/model?${q}`
  return [
    archFocusLine(sel, ctx),
    `(The whole model is architecture model JSON, docs/architecture-model.md in Fleet: GET ${model} on the Fleet web server. Read the statement's file in its repo for the details. Answer about the system; change nothing unless asked.)`,
    '',
    question.trim(),
  ].join('\n')
}
