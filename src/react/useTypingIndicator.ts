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

  const [internalTypers, setInternalTypers] = useState<TypingEntry[]>([]);
  const [, setTick] = useState(0);

  const senderRef = useRef({
    channelId,
    onTypingChange,
    url,
    headers,
    credentials,
    fetchFn,
  });
  senderRef.current = {
    channelId,
    onTypingChange,
    url,
    headers,
    credentials,
    fetchFn,
  };

  const broadcaster = useMemo(
    () =>
      createTypingBroadcaster(
        async (typing) => {
          if (senderRef.current.onTypingChange) {
            await senderRef.current.onTypingChange(typing);
            return;
          }
          if (!senderRef.current.url) {
            return;
          }
          const f = senderRef.current.fetchFn ?? globalThis.fetch;
          if (typeof f !== "function") {
            return;
          }
          const resolvedHeaders =
            typeof senderRef.current.headers === "function"
              ? senderRef.current.headers()
              : (senderRef.current.headers ?? {});
          await f(senderRef.current.url, {
            method: "POST",
            credentials: senderRef.current.credentials,
            headers: {
              "Content-Type": "application/json",
              ...resolvedHeaders,
            },
            body: JSON.stringify({
              ...(senderRef.current.channelId
                ? { channelId: senderRef.current.channelId }
                : {}),
              typing,
            }),
          });
        },
        { throttleMs, idleStopMs },
      ),
    [channelId, throttleMs, idleStopMs],
  );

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

  const pushTyper = useCallback((entry: TypingEntry) => {
    setInternalTypers((previous) => {
      const filtered = previous.filter((item) => item.userId !== entry.userId);
      return [...filtered, entry];
    });
  }, []);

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

  const sourceTypers = incomingTypers ?? internalTypers;

  const activeTypers = pruneExpiredTypers(sourceTypers, {
    now: Date.now(),
    ttlMs,
    excludeUserIds: allExcluded,
  });

  // Schedule a single timer for the earliest expiring active typer.
  useEffect(() => {
    if (activeTypers.length === 0) {
      return;
    }
    const nowMs = Date.now();
    let soonestDelay = Number.POSITIVE_INFINITY;
    for (const entry of activeTypers) {
      const expiry = getTyperExpiryMs(entry, ttlMs);
      if (expiry !== null) {
        soonestDelay = Math.min(soonestDelay, Math.max(0, expiry - nowMs));
      }
    }
    if (!Number.isFinite(soonestDelay)) {
      return;
    }
    const timer = setTimeout(() => {
      setTick((value) => value + 1);
    }, soonestDelay + 10);
    return () => clearTimeout(timer);
  }, [activeTypers, ttlMs]);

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
    setTypers: setInternalTypers,
    pushTyper,
  };
}
