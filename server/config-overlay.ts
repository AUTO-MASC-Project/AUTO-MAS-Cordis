/**
 * Template and override (docs/contracts/isolation.md §7): the script's own config is the template, MASuzuran settings are
 * overrides merged key by key. Shared with plugins through the SDK, so this module must not import node:*.
 */
import type { KeyPath } from './managed-files.ts'

// Keys that would reach an object's prototype when assigned.
const unsafeKeys = new Set(['__proto__', 'constructor', 'prototype'])

function plain(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function copy<T>(value: T): T {
  return value === null || typeof value !== 'object' ? value : structuredClone(value)
}

function entries(value: Record<string, unknown>) {
  return Object.entries(value).filter(([key]) => !unsafeKeys.has(key))
}

function same(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((item, index) => same(item, right[index]))
  }
  if (!plain(left) || !plain(right)) return false
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length && keys.every(key => Object.hasOwn(right, key) && same(left[key], right[key]))
}

/** Whether an override value means "keep the template": undefined, null or ''. An empty list is a value. */
export function inheritsTemplate(value: unknown): boolean {
  return value === undefined || value === null || value === ''
}

/**
 * Merges `override` onto `template` key by key: plain objects merge recursively, lists and scalars replace, and values
 * that inherit keep the template. Neither argument is changed; __proto__ / constructor / prototype are skipped.
 * An override that is not a plain object returns a copy of the template when it inherits, otherwise a copy of itself.
 */
export function overlay<T>(template: T, override: unknown): T {
  if (!plain(override)) return copy((inheritsTemplate(override) ? template : override) as T)
  return merge(plain(template) ? copy(template) : {}, override) as T
}

/** Merges a plain override into `target`, which the caller owns. */
function merge(target: Record<string, unknown>, override: Record<string, unknown>) {
  for (const [key, value] of entries(override)) {
    if (Object.hasOwn(target, key) && plain(target[key]) && plain(value)) {
      merge(target[key], value)
      continue
    }
    const pruned = pruneOverride(value)
    if (pruned !== undefined) target[key] = copy(pruned)
  }
  return target
}

/** Drops values that inherit, recursively through plain objects; returns undefined when nothing is left. */
export function pruneOverride(override: unknown): unknown {
  if (inheritsTemplate(override)) return undefined
  if (!plain(override)) return override
  const result: Record<string, unknown> = {}
  for (const [key, value] of entries(override)) {
    const pruned = pruneOverride(value)
    if (pruned !== undefined) result[key] = pruned
  }
  return Object.keys(result).length ? result : undefined
}

/**
 * The leaves `overlay` changes, ready for ManagedFiles.patch. Only leaves that differ from the template are listed;
 * an object the template lacks is one leaf (with inheriting values dropped) and a list is always one leaf.
 * `base` is where the subtree sits in its file, e.g. ['instances', 2, 'tasks'].
 */
export function overlayLeaves(template: unknown, override: unknown, base: KeyPath = []): [KeyPath, unknown][] {
  if (!plain(override)) {
    return inheritsTemplate(override) || same(template, override) ? [] : [[base, copy(override)]]
  }
  if (!plain(template)) {
    const pruned = pruneOverride(override)
    return pruned === undefined ? [] : [[base, copy(pruned)]]
  }
  return entries(override).flatMap(([key, value]) =>
    overlayLeaves(Object.hasOwn(template, key) ? template[key] : undefined, value, [...base, key]))
}
