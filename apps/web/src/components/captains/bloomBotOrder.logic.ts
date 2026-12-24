import * as Schema from "effect/Schema";

/** Shared localStorage key persisting Bloom Bot card order across reloads and tabs. */
export const BLOOM_BOT_ORDER_STORAGE_KEY = "t3code:captains:captain-order:v1";

export const BotOrderSchema = Schema.Array(Schema.String);
export const EMPTY_BOT_ORDER: ReadonlyArray<string> = [];

/** Deduplicates persisted bot keys while preserving first-seen rank and dropping blanks. */
export function normalizeBotOrder(order: ReadonlyArray<string>): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const rawKey of order) {
    const key = rawKey.trim();
    if (key.length === 0 || seen.has(key)) continue;
    seen.add(key);
    normalized.push(key);
  }
  return normalized;
}

/**
 * Orders Bloom bots by persisted user preference.
 * Known bots follow `savedOrder`; bots not yet in `savedOrder` append in deterministic
 * chronological order (`createdAt` ascending, then key ascending).
 */
export function orderBloomBots<T>(
  bots: ReadonlyArray<T>,
  savedOrder: ReadonlyArray<string>,
  getKey: (bot: T) => string,
  getCreatedAt: (bot: T) => string,
): T[] {
  const rank = new Map<string, number>();
  for (const key of normalizeBotOrder(savedOrder)) {
    rank.set(key, rank.size);
  }
  return bots.toSorted((a, b) => {
    const keyA = getKey(a);
    const keyB = getKey(b);
    const rankA = rank.get(keyA);
    const rankB = rank.get(keyB);
    if (rankA !== undefined && rankB !== undefined) return rankA - rankB;
    if (rankA !== undefined) return -1;
    if (rankB !== undefined) return 1;
    return getCreatedAt(a).localeCompare(getCreatedAt(b)) || keyA.localeCompare(keyB);
  });
}

/**
 * Merges a newly ordered visible key list into `savedOrder`, keeping any temporarily offline
 * or hidden bots in their previous relative slots so reconnecting a machine preserves order.
 */
function mergeVisibleOrderIntoSaved(
  nextVisible: ReadonlyArray<string>,
  savedOrder: ReadonlyArray<string>,
): string[] {
  const normalizedVisible = normalizeBotOrder(nextVisible);
  const normalizedSaved = normalizeBotOrder(savedOrder);
  if (normalizedSaved.length === 0) return normalizedVisible;

  const visibleSet = new Set(normalizedVisible);
  const merged: string[] = [];
  let visibleCursor = 0;

  for (const savedKey of normalizedSaved) {
    if (visibleSet.has(savedKey)) {
      const replacement = normalizedVisible[visibleCursor];
      if (replacement !== undefined) {
        merged.push(replacement);
        visibleCursor += 1;
      }
    } else {
      merged.push(savedKey);
    }
  }

  while (visibleCursor < normalizedVisible.length) {
    merged.push(normalizedVisible[visibleCursor]!);
    visibleCursor += 1;
  }

  return merged;
}

function moveKeyToIndex(
  keys: ReadonlyArray<string>,
  fromIndex: number,
  toIndex: number,
): string[] {
  const next = [...keys];
  const [moved] = next.splice(fromIndex, 1);
  if (moved === undefined) return next;
  next.splice(toIndex, 0, moved);
  return next;
}

/**
 * Moves `activeKey` to the slot currently occupied by `overKey` within `visibleKeys` and merges
 * the new sequence into `savedOrder`. Returns `null` when no effective reorder occurs.
 */
export function reorderBloomBotKeys(
  visibleKeys: ReadonlyArray<string>,
  savedOrder: ReadonlyArray<string>,
  activeKey: string,
  overKey: string,
): string[] | null {
  if (activeKey === overKey) return null;
  const visible = normalizeBotOrder(visibleKeys);
  const fromIndex = visible.indexOf(activeKey);
  const toIndex = visible.indexOf(overKey);
  if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return null;

  const nextVisible = moveKeyToIndex(visible, fromIndex, toIndex);
  return mergeVisibleOrderIntoSaved(nextVisible, savedOrder);
}

/**
 * Moves `activeKey` by `delta` (-1 earlier, +1 later) within `visibleKeys` for keyboard
 * accessibility, preserving offline bot slots in `savedOrder`. Returns `null` at boundaries.
 */
export function moveBloomBotByStep(
  visibleKeys: ReadonlyArray<string>,
  savedOrder: ReadonlyArray<string>,
  activeKey: string,
  delta: -1 | 1,
): string[] | null {
  const visible = normalizeBotOrder(visibleKeys);
  const fromIndex = visible.indexOf(activeKey);
  if (fromIndex < 0) return null;
  const toIndex = fromIndex + delta;
  if (toIndex < 0 || toIndex >= visible.length) return null;

  const nextVisible = moveKeyToIndex(visible, fromIndex, toIndex);
  return mergeVisibleOrderIntoSaved(nextVisible, savedOrder);
}
