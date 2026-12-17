export const accountSelectionId = 'manual:selection:accounts'
export type SchedulerTarget = { kind: 'queue' | 'script' | 'selection'; targetId: string; itemId?: string; accountId?: string }

export function schedulerTargetId(target: SchedulerTarget) {
  if (target.kind === 'selection') return accountSelectionId
  const base = target.kind === 'script' ? `manual:${target.targetId}` : target.targetId
  return target.itemId || target.accountId
    ? `scope:${JSON.stringify([base, target.itemId ?? '', target.accountId ?? ''])}`
    : base
}

/** The stored queue behind a scheduler target id, or undefined for manual script runs and selections. */
export function sourceQueueId(id: string): string | undefined {
  if (id === accountSelectionId || id.startsWith('manual:')) return undefined
  if (!id.startsWith('scope:')) return id
  try {
    const [base] = JSON.parse(id.slice('scope:'.length)) as unknown[]
    return typeof base === 'string' && !base.startsWith('manual:') ? base : undefined
  } catch { return undefined }
}
