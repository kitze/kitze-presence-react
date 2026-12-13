export const PRESENCE_ONLINE_WINDOW_MS = 60_000;
export const PRESENCE_AWAY_WINDOW_MS = 60_000;
export const PRESENCE_VISIBLE_WINDOW_MS =
  PRESENCE_ONLINE_WINDOW_MS + PRESENCE_AWAY_WINDOW_MS;
export const PRESENCE_HEARTBEAT_MS = 20_000;
export const TYPING_TTL_MS = 7_000;
export const TYPING_THROTTLE_MS = 4_000;
export const TYPING_IDLE_STOP_MS = 2_500;

export type PresenceStatus = "online" | "away" | "offline";
export type ActivePresenceStatus = Exclude<PresenceStatus, "offline">;

export interface PresenceMember {
  id: string;
  name: string;
  username?: string | null;
  image?: string | null;
  avatarImageUrl?: string | null;
  gravatarUrl?: string | null;
  isMobile?: boolean;
  lastSeenAt?: string | Date | number;
  status?: PresenceStatus;
  meta?: Record<string, unknown>;
}

export interface PresenceEntry {
  id: string;
  status: ActivePresenceStatus;
  isMobile?: boolean;
}

export interface PresenceSnapshot<TMember extends PresenceMember = PresenceMember> {
  members: TMember[];
  presence: PresenceEntry[];
  count: number;
}

export interface ChannelPresenceSnapshot<
  TMember extends PresenceMember = PresenceMember,
> {
  channelId: string;
  members: TMember[];
  count: number;
}

export interface TypingEntry {
  channelId?: string;
  userId: string;
  userName?: string;
  typingAt?: string | Date | number;
  expiresAt?: string | Date | number;
}

export interface TypingUpdate {
  channelId: string;
  typing: TypingEntry[];
}

export interface DerivePresenceStatusOptions {
  now?: Date | number;
  onlineWindowMs?: number;
  awayWindowMs?: number;
}

function toTimestampMs(value: Date | string | number | null | undefined): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Derives `"online" | "away" | "offline"` from a member's `lastSeenAt`
 * timestamp and optional explicit `forcedAway` / `status` hint.
 */
export function derivePresenceStatus(
  input: {
    lastSeenAt?: Date | string | number | null;
    forcedAway?: boolean;
    status?: PresenceStatus;
  },
  options: DerivePresenceStatusOptions = {},
): PresenceStatus {
  const {
    now = Date.now(),
    onlineWindowMs = PRESENCE_ONLINE_WINDOW_MS,
    awayWindowMs = PRESENCE_AWAY_WINDOW_MS,
  } = options;

  const nowMs = toTimestampMs(now) ?? Date.now();
  const seenMs = toTimestampMs(input.lastSeenAt);

  if (seenMs === null) {
    return input.status ?? "offline";
  }

  const age = Math.max(0, nowMs - seenMs);
  const visibleWindowMs = onlineWindowMs + Math.max(0, awayWindowMs);

  if (age >= visibleWindowMs) {
    return "offline";
  }

  if (input.forcedAway || input.status === "away") {
    return "away";
  }

  if (age < onlineWindowMs) {
    return "online";
  }

  return awayWindowMs > 0 ? "away" : "offline";
}

function compareMembers(a: PresenceMember, b: PresenceMember): number {
  return (
    a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
    a.id.localeCompare(b.id)
  );
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (a instanceof Date && b instanceof Date) {
    return Object.is(a.getTime(), b.getTime());
  }
  return false;
}

function sameShallowRecord(a: object, b: object): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  const recA = a as Record<string, unknown>;
  const recB = b as Record<string, unknown>;
  const keysA = Object.keys(recA);
  const keysB = Object.keys(recB);
  if (keysA.length !== keysB.length) {
    return false;
  }
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(recB, key)) {
      return false;
    }
    if (!valuesEqual(recA[key], recB[key])) {
      return false;
    }
  }
  return true;
}

/**
 * Deterministically sorts and structurally stabilizes a member presence
 * snapshot so React consumers keep referential equality when nothing changed.
 */
export function mergePresenceSnapshot<T extends PresenceMember>(
  previous: T[],
  incoming: readonly T[],
): T[];
export function mergePresenceSnapshot<T extends PresenceMember>(
  previous: readonly T[],
  incoming: readonly T[],
): readonly T[];
export function mergePresenceSnapshot<T extends PresenceMember>(
  previous: readonly T[],
  incoming: readonly T[],
): readonly T[] {
  const byId = new Map<string, T>();
  for (const member of incoming) {
    if (!member || !member.id) {
      continue;
    }
    byId.set(member.id, member);
  }

  const sorted = Array.from(byId.values()).sort(compareMembers);

  if (
    previous.length === sorted.length &&
    previous.every((prevMember, index) => {
      const nextMember = sorted[index];
      return nextMember !== undefined && sameShallowRecord(prevMember, nextMember);
    })
  ) {
    return previous;
  }

  return sorted;
}

/**
 * Stabilizes compact presence entry arrays (`{ id, status, isMobile }`).
 */
export function stabilizePresenceEntries<T extends PresenceEntry>(
  previous: T[],
  incoming: readonly T[],
): T[];
export function stabilizePresenceEntries<T extends PresenceEntry>(
  previous: readonly T[],
  incoming: readonly T[],
): readonly T[];
export function stabilizePresenceEntries<T extends PresenceEntry>(
  previous: readonly T[],
  incoming: readonly T[],
): readonly T[] {
  const byId = new Map<string, T>();
  for (const entry of incoming) {
    if (!entry || !entry.id) {
      continue;
    }
    byId.set(entry.id, entry);
  }
  const sorted = Array.from(byId.values()).sort((a, b) =>
    a.id.localeCompare(b.id),
  );

  if (
    previous.length === sorted.length &&
    previous.every((prev, index) => {
      const next = sorted[index];
      return next !== undefined && sameShallowRecord(prev, next);
    })
  ) {
    return previous;
  }
  return sorted;
}

export interface PruneExpiredTypersOptions {
  now?: Date | number;
  ttlMs?: number;
  excludeUserIds?: readonly string[];
}

export function getTyperExpiryMs(
  entry: Pick<TypingEntry, "typingAt" | "expiresAt">,
  ttlMs: number = TYPING_TTL_MS,
): number | null {
  const explicit = toTimestampMs(entry.expiresAt);
  if (explicit !== null) {
    return explicit;
  }
  const started = toTimestampMs(entry.typingAt);
  if (started !== null) {
    return started + ttlMs;
  }
  return null;
}

/**
 * Removes expired and excluded typing entries and deduplicates by `userId`,
 * preserving the freshest expiry per user.
 */
export function pruneExpiredTypers<T extends TypingEntry>(
  typers: readonly T[],
  options: PruneExpiredTypersOptions = {},
): T[] {
  const { now = Date.now(), ttlMs = TYPING_TTL_MS, excludeUserIds } = options;
  const nowMs = toTimestampMs(now) ?? Date.now();
  const excluded = excludeUserIds ? new Set(excludeUserIds) : null;
  const freshest = new Map<string, { entry: T; expiry: number }>();

  for (const entry of typers) {
    if (!entry || !entry.userId) {
      continue;
    }
    if (excluded?.has(entry.userId)) {
      continue;
    }
    const expiry = getTyperExpiryMs(entry, ttlMs);
    // Keep entries with no timestamp only if explicitly passed without TTL metadata.
    const effectiveExpiry = expiry ?? nowMs + ttlMs;
    if (effectiveExpiry <= nowMs) {
      continue;
    }
    const existing = freshest.get(entry.userId);
    if (!existing || effectiveExpiry > existing.expiry) {
      freshest.set(entry.userId, { entry, expiry: effectiveExpiry });
    }
  }

  return Array.from(freshest.values())
    .map((item) => item.entry)
    .sort((a, b) =>
      (a.userName ?? a.userId).localeCompare(b.userName ?? b.userId, undefined, {
        sensitivity: "base",
      }),
    );
}

export interface FormatTypingTextOptions {
  maxNames?: number;
  fallbackName?: string;
}

export function formatTypingIndicatorText(
  typers: readonly Pick<TypingEntry, "userId" | "userName">[],
  options: FormatTypingTextOptions = {},
): string {
  const { maxNames = 3, fallbackName = "Someone" } = options;
  if (typers.length === 0) {
    return "";
  }

  const names = typers.map((t) => {
    const trimmed = t.userName?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : fallbackName;
  });

  const limit =
    typeof maxNames === "number" && Number.isFinite(maxNames)
      ? Math.max(1, Math.floor(maxNames))
      : 3;

  if (names.length === 1) {
    return `${names[0]} is typing...`;
  }
  if (names.length === 2 && limit >= 2) {
    return `${names[0]} and ${names[1]} are typing...`;
  }
  if (names.length <= limit) {
    const head = names.slice(0, -1).join(", ");
    const tail = names[names.length - 1];
    return `${head}, and ${tail} are typing...`;
  }
  const visibleCount = Math.max(1, limit - 1);
  const shown = names.slice(0, visibleCount).join(", ");
  const remaining = names.length - visibleCount;
  return `${shown}, and ${remaining} ${remaining === 1 ? "other" : "others"} are typing...`;
}

export function resolveMemberAvatarUrl(
  member: Pick<PresenceMember, "avatarImageUrl" | "image" | "gravatarUrl">,
): string | null {
  const candidates = [member.avatarImageUrl, member.image, member.gravatarUrl];
  for (const url of candidates) {
    if (typeof url === "string" && url.trim().length > 0) {
      return url.trim();
    }
  }
  return null;
}

/**
 * Builds a stream URL compatible with `laravel-go-presence` query parameters:
 * `?channel=...&channelOnly=true&exclude=a,b`.
 */
export function buildPresenceStreamUrl(
  baseUrl: string,
  params: {
    channels?: readonly string[];
    channelOnly?: boolean;
    exclude?: readonly string[];
  } = {},
): string {
  const queryParts: string[] = [];
  if (params.channels) {
    for (const ch of params.channels) {
      if (ch.trim()) {
        queryParts.push(`channel=${encodeURIComponent(ch.trim())}`);
      }
    }
  }
  if (params.channelOnly) {
    queryParts.push("channelOnly=true");
  }
  if (params.exclude && params.exclude.length > 0) {
    const cleaned = params.exclude.map((id) => id.trim()).filter(Boolean);
    if (cleaned.length > 0) {
      queryParts.push(`exclude=${encodeURIComponent(cleaned.join(","))}`);
    }
  }
  if (queryParts.length === 0) {
    return baseUrl;
  }
  const hashIndex = baseUrl.indexOf("#");
  const base = hashIndex < 0 ? baseUrl : baseUrl.slice(0, hashIndex);
  const hash = hashIndex < 0 ? "" : baseUrl.slice(hashIndex);
  const separator = base.includes("?") ? "&" : "?";
  return `${base}${separator}${queryParts.join("&")}${hash}`;
}

export interface TypingBroadcaster {
  update: (hasText: boolean) => void;
  stop: () => void;
}

export interface TypingBroadcasterOptions {
  throttleMs?: number;
  idleStopMs?: number;
  /** Maximum time in ms to wait for a single send call before unblocking queued updates. Default: `10000`. */
  requestTimeoutMs?: number;
}

/**
 * Serialized, throttled typing broadcaster. Ensures an older `typing: true`
 * network request cannot resolve after a subsequent `typing: false`, while
 * coalescing pending updates and recovering from stalled senders.
 */
export function createTypingBroadcaster(
  send: (
    typing: boolean,
    context?: { signal: AbortSignal },
  ) => Promise<unknown> | unknown,
  options: TypingBroadcasterOptions = {},
): TypingBroadcaster {
  const {
    throttleMs = TYPING_THROTTLE_MS,
    idleStopMs = TYPING_IDLE_STOP_MS,
    requestTimeoutMs = 10_000,
  } = options;

  let active = false;
  let throttleTimer: ReturnType<typeof setTimeout> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let inFlight = false;
  let inFlightValue: boolean | null = null;
  let queuedValue: boolean | null = null;
  let activeController: AbortController | null = null;

  const runSend = async (typing: boolean) => {
    const controller = new AbortController();
    activeController = controller;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

    try {
      const result = send(typing, { signal: controller.signal });
      if (result && typeof (result as PromiseLike<unknown>).then === "function") {
        if (requestTimeoutMs > 0 && Number.isFinite(requestTimeoutMs)) {
          await Promise.race([
            Promise.resolve(result).catch(() => {}),
            new Promise<void>((resolve) => {
              timeoutHandle = setTimeout(() => {
                controller.abort();
                resolve();
              }, requestTimeoutMs);
            }),
          ]);
        } else {
          await result;
        }
      }
    } catch {
      // Typing indicators are best-effort; server TTL cleans up stale state.
    } finally {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
      }
      if (activeController === controller) {
        activeController = null;
      }
    }
  };

  const drain = async () => {
    while (queuedValue !== null) {
      const next = queuedValue;
      queuedValue = null;
      inFlightValue = next;
      await runSend(next);
      inFlightValue = null;
    }
    inFlight = false;
  };

  const publish = (typing: boolean) => {
    if (inFlight) {
      queuedValue = typing;
      // If stopping while a start request is stalled, abort the in-flight start.
      if (!typing && inFlightValue === true && activeController) {
        activeController.abort();
      }
      return;
    }
    inFlight = true;
    queuedValue = typing;
    void drain();
  };

  const stop = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    if (throttleTimer !== undefined) {
      clearTimeout(throttleTimer);
      throttleTimer = undefined;
    }
    if (active) {
      active = false;
      publish(false);
    }
  };

  const update = (hasText: boolean) => {
    if (!hasText) {
      stop();
      return;
    }
    if (throttleTimer === undefined) {
      active = true;
      publish(true);
      throttleTimer = setTimeout(() => {
        throttleTimer = undefined;
      }, throttleMs);
    }
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
    }
    idleTimer = setTimeout(stop, idleStopMs);
  };

  return { update, stop };
}
