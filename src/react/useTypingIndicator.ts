import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  TYPING_IDLE_STOP_MS,
  TYPING_THROTTLE_MS,
  TYPING_TTL_MS,
  createTypingBroadcaster,
  formatTypingIndicatorText,
  getTyperExpiryMs,
  pruneExpiredTypers,
  type TypingEntry,
} from "../core";

export interface UseTypingIndicatorOptions {
  /** Channel or DM conversation identifier. */
  channelId?: string;
  /** Current user's ID (automatically excluded from `typers`). */
  currentUserId?: string;
  /** Additional user IDs to exclude from `typers`. */
  excludeUserIds?: readonly string[];
  /** Controlled incoming typers (for example from `usePresenceStream().typingByChannel[channelId]`). */
  incomingTypers?: readonly TypingEntry[];
  /** Custom typing state sender (receives `true` when typing starts/renews, `false` when stopped). */
  onTypingChange?: (typing: boolean) => Promise<unknown> | unknown;
  /** Optional HTTP endpoint used if `onTypingChange` is not provided (`POST { channelId, typing }`). */
  url?: string;
  /** Extra headers for HTTP typing updates. */
  headers?: Record<string, string> | (() => Record<string, string>);
  /** Fetch credentials mode. Default: `"same-origin"`. */
  credentials?: RequestCredentials;
  /** Optional custom `fetch` implementation. */
  fetchFn?: typeof fetch;
  /** Minimum interval between `typing: true` broadcasts in ms. Default: `4000`. */
  throttleMs?: number;
  /** Inactivity delay before auto-sending `typing: false` in ms. Default: `2500`. */
  idleStopMs?: number;
  /** Expiry window for received typing indicators in ms. Default: `7000`. */
  ttlMs?: number;
  /** Disable typing broadcasts. Default: `true`. */
  enabled?: boolean;
}

export interface UseTypingIndicatorReturn {
  /** Active non-expired typers (excluding `currentUserId`). */
  typers: TypingEntry[];
  /** Display names of active typers. */
  activeNames: string[];
  /** `true` when at least one non-expired typer is present. */
  isAnyoneTyping: boolean;
  /** Formatted string such as `"Alex is typing..."` or `""`. */
  text: string;
  /** Call when the user edits input (`notifyTyping(true)` or `notifyTyping(text.length > 0)`). */
  notifyTyping: (hasText?: boolean) => void;
  /** Immediately send `typing: false` if currently active. */
  stopTyping: () => void;
  /** Replace uncontrolled typers list manually. */
  setTypers: (entries: TypingEntry[]) => void;
  /** Upsert a single incoming typer into uncontrolled state. */
  pushTyper: (entry: TypingEntry) => void;
}

interface SenderConfig {
  readonly channelId?: string;
  readonly url?: string;
  onTypingChange?: (typing: boolean) => Promise<unknown> | unknown;
  headers?: Record<string, string> | (() => Record<string, string>);
  credentials: RequestCredentials;
  fetchFn?: typeof fetch;
}

const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Throttled typing broadcaster + auto-expiring active typers state for DMs and channels.
 */
export function useTypingIndicator(
  options: UseTypingIndicatorOptions = {},
): UseTypingIndicatorReturn {
  const {
    channelId,
    currentUserId,
    excludeUserIds,
    incomingTypers,
    onTypingChange,
    url,
    headers,
    credentials = "same-origin",
    fetchFn,
    throttleMs = TYPING_THROTTLE_MS,
    idleStopMs = TYPING_IDLE_STOP_MS,
    ttlMs = TYPING_TTL_MS,
    enabled = true,
  } = options;

  // Scope uncontrolled state to channelId so switching conversations clears immediately.
  const [internalState, setInternalState] = useState<{
    channelId: string | undefined;
    entries: TypingEntry[];
  }>({ channelId, entries: [] });
  const [, setTick] = useState(0);

  // Track stable synthetic receipt expiries for timestamp-less entries (both controlled & uncontrolled).
  const syntheticExpiryRef = useRef<{
    channelId: string | undefined;
    map: Map<string, number>;
  }>({ channelId, map: new Map() });

  if (syntheticExpiryRef.current.channelId !== channelId) {
    syntheticExpiryRef.current = { channelId, map: new Map() };
  }

  const internalTypers =
    internalState.channelId === channelId ? internalState.entries : [];

  useEffect(() => {
    setInternalState((prev) =>
      prev.channelId === channelId ? prev : { channelId, entries: [] },
    );
  }, [channelId]);

  const initialSenderRef = useRef({
    onTypingChange,
    headers,
    credentials,
    fetchFn,
  });
  initialSenderRef.current = {
    onTypingChange,
    headers,
    credentials,
    fetchFn,
  };

  // Each broadcaster owns its own generation-local sender config locked to (channelId, url),
  // so a retired broadcaster flushing stop() can never deliver to a newly selected conversation.
  const broadcasterBundle = useMemo(() => {
    const config: SenderConfig = {
      channelId,
      url,
      onTypingChange: initialSenderRef.current.onTypingChange,
      headers: initialSenderRef.current.headers,
      credentials: initialSenderRef.current.credentials,
      fetchFn: initialSenderRef.current.fetchFn,
    };

    const broadcaster = createTypingBroadcaster(
      async (typing, context) => {
        if (config.onTypingChange) {
          await config.onTypingChange(typing);
          return;
        }
        if (!config.url) {
          return;
        }
        const f = config.fetchFn ?? globalThis.fetch;
        if (typeof f !== "function") {
          return;
        }
        const resolvedHeaders =
          typeof config.headers === "function"
            ? config.headers()
            : (config.headers ?? {});
        await f(config.url, {
          method: "POST",
          credentials: config.credentials,
          signal: context?.signal,
          headers: {
            "Content-Type": "application/json",
            ...resolvedHeaders,
          },
          body: JSON.stringify({
            ...(config.channelId ? { channelId: config.channelId } : {}),
            typing,
          }),
        });
      },
      { throttleMs, idleStopMs },
    );

    return { broadcaster, config };
  }, [channelId, url, throttleMs, idleStopMs]);

  const { broadcaster } = broadcasterBundle;

  // Update callbacks/headers on the active broadcaster ONLY inside an effect
  // (after any previous broadcaster's cleanup has already executed).
  useEffect(() => {
    broadcasterBundle.config.onTypingChange = onTypingChange;
    broadcasterBundle.config.headers = headers;
    broadcasterBundle.config.credentials = credentials;
    broadcasterBundle.config.fetchFn = fetchFn;
  }, [broadcasterBundle, onTypingChange, headers, credentials, fetchFn]);

  useEffect(() => {
    if (!enabled) {
      broadcaster.stop();
    }
  }, [enabled, broadcaster]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") {
      return () => broadcaster.stop();
    }
    const handleVisibility = () => {
      if (document.hidden) {
        broadcaster.stop();
      }
    };
    window.addEventListener("blur", broadcaster.stop);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      broadcaster.stop();
      window.removeEventListener("blur", broadcaster.stop);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [broadcaster]);

  const notifyTyping = useCallback(
    (hasText = true) => {
      if (!enabled) {
        return;
      }
      if (typeof document !== "undefined" && document.hidden && hasText) {
        return;
      }
      broadcaster.update(hasText);
    },
    [enabled, broadcaster],
  );

  const stopTyping = useCallback(() => {
    broadcaster.stop();
  }, [broadcaster]);

  const stampEntryIfNeeded = useCallback(
    (entry: TypingEntry, nowMs: number): TypingEntry => {
      if (getTyperExpiryMs(entry, ttlMs) !== null) {
        return entry;
      }
      return { ...entry, expiresAt: nowMs + ttlMs };
    },
    [ttlMs],
  );

  const setTypers = useCallback(
    (entries: TypingEntry[]) => {
      const nowMs = Date.now();
      const stamped = entries.map((entry) => stampEntryIfNeeded(entry, nowMs));
      setInternalState({ channelId, entries: stamped });
    },
    [channelId, stampEntryIfNeeded],
  );

  const pushTyper = useCallback(
    (entry: TypingEntry) => {
      const nowMs = Date.now();
      const stamped = stampEntryIfNeeded(entry, nowMs);
      setInternalState((previous) => {
        const base = previous.channelId === channelId ? previous.entries : [];
        const filtered = base.filter((item) => {
          if (item.userId === stamped.userId) {
            return false;
          }
          const expiry = getTyperExpiryMs(item, ttlMs);
          return expiry === null || expiry > nowMs;
        });
        return { channelId, entries: [...filtered, stamped] };
      });
    },
    [channelId, stampEntryIfNeeded, ttlMs],
  );

  const allExcluded = useMemo(() => {
    const ids: string[] = [];
    if (currentUserId) {
      ids.push(currentUserId);
    }
    if (excludeUserIds) {
      ids.push(...excludeUserIds);
    }
    return ids;
  }, [currentUserId, excludeUserIds]);

  const nowMs = Date.now();
  const rawSourceTypers = incomingTypers ?? internalTypers;

  // Assign and preserve stable receipt deadlines for timestamp-less controlled entries.
  const presentUserIds = new Set<string>();
  const normalizedSourceTypers: TypingEntry[] = rawSourceTypers.map((entry) => {
    if (!entry || !entry.userId) {
      return entry;
    }
    presentUserIds.add(entry.userId);
    const explicitExpiry = getTyperExpiryMs(entry, ttlMs);
    if (explicitExpiry !== null) {
      syntheticExpiryRef.current.map.delete(entry.userId);
      return entry;
    }
    let synthetic = syntheticExpiryRef.current.map.get(entry.userId);
    if (synthetic === undefined) {
      synthetic = nowMs + ttlMs;
      syntheticExpiryRef.current.map.set(entry.userId, synthetic);
    }
    return { ...entry, expiresAt: synthetic };
  });

  // Remove synthetic deadlines only when the user is no longer present in the input.
  for (const userId of Array.from(syntheticExpiryRef.current.map.keys())) {
    if (!presentUserIds.has(userId)) {
      syntheticExpiryRef.current.map.delete(userId);
    }
  }

  const activeTypers = pruneExpiredTypers(normalizedSourceTypers, {
    now: nowMs,
    ttlMs,
    excludeUserIds: allExcluded,
  });

  // Schedule a single clamped timer for the earliest expiring active typer,
  // and physically prune expired uncontrolled entries when it fires.
  useEffect(() => {
    if (activeTypers.length === 0) {
      return;
    }
    const currentNow = Date.now();
    let soonestDelay = Number.POSITIVE_INFINITY;
    for (const entry of activeTypers) {
      const expiry = getTyperExpiryMs(entry, ttlMs);
      if (expiry !== null) {
        soonestDelay = Math.min(soonestDelay, Math.max(0, expiry - currentNow));
      }
    }
    if (!Number.isFinite(soonestDelay)) {
      return;
    }
    const delay = Math.min(MAX_TIMEOUT_MS, soonestDelay + 10);
    const timer = setTimeout(() => {
      if (incomingTypers === undefined) {
        const pruneNow = Date.now();
        setInternalState((prev) => {
          if (prev.channelId !== channelId) {
            return prev;
          }
          const remaining = prev.entries.filter((item) => {
            const expiry = getTyperExpiryMs(item, ttlMs);
            return expiry === null || expiry > pruneNow;
          });
          if (remaining.length === prev.entries.length) {
            return prev;
          }
          return { channelId, entries: remaining };
        });
      }
      setTick((value) => value + 1);
    }, delay);
    return () => clearTimeout(timer);
  }, [activeTypers, ttlMs, incomingTypers, channelId]);

  const activeNames = activeTypers.map(
    (entry) => entry.userName?.trim() || entry.userId,
  );
  const text = formatTypingIndicatorText(activeTypers);

  return {
    typers: activeTypers,
    activeNames,
    isAnyoneTyping: activeTypers.length > 0,
    text,
    notifyTyping,
    stopTyping,
    setTypers,
    pushTyper,
  };
}
