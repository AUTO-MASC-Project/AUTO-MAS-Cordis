export const accountSelectionId = 'manual:selection:accounts'
export type SchedulerTarget = { kind: 'queue' | 'script' | 'selection'; targetId: string; itemId?: string; accountId?: string }

export function schedulerTargetId(target: SchedulerTarget) {
  if (target.kind === 'selection') return accountSelectionId
  const base = target.kind === 'script' ? `manual:${target.targetId}` : target.targetId
  return target.itemId || target.accountId
    ? `scope:${JSON.stringify([base, target.itemId ?? '', target.accountId ?? ''])}`
    : base
}
