import { useCallback, useEffect, useRef, useState } from "react";

import { PRESENCE_HEARTBEAT_MS, type PresenceStatus } from "../core";

export interface PresenceHeartbeatPayload {
  focused: boolean;
  status: Exclude<PresenceStatus, "offline"> | "offline";
  isMobile: boolean;
  channelId?: string;
  leaving?: boolean;
}

export interface UsePresenceHeartbeatOptions {
  /** Enable or disable heartbeats. Default: `true`. */
  enabled?: boolean;
  /** Endpoint receiving JSON POST heartbeats. Default: `"/api/presence"`. */
  url?: string;
  /** Optional channel/room ID included in heartbeat payloads. */
  channelId?: string;
  /** Heartbeat interval in ms while active. Default: `20000`. */
  intervalMs?: number;
  /** Optional inactivity timeout in ms after which the user is marked `"away"`. Default: `0` (disabled). */
  idleTimeoutMs?: number;
  /** Extra headers merged into `fetch` heartbeats. */
  headers?: Record<string, string> | (() => Record<string, string>);
  /** Fetch credentials mode. Default: `"same-origin"`. */
  credentials?: RequestCredentials;
  /** Extra JSON fields merged into the heartbeat body. */
  extraBody?: Record<string, unknown>;
  /** Custom heartbeat sender replacing default `fetch`. */
  sendHeartbeat?: (payload: PresenceHeartbeatPayload) => Promise<unknown> | unknown;
  /** Custom leave sender replacing `navigator.sendBeacon` / keepalive `fetch`. */
  sendLeave?: (payload: PresenceHeartbeatPayload) => void;
  /** Optional custom `fetch` implementation. */
  fetchFn?: typeof fetch;
}

export interface UsePresenceHeartbeatReturn {
  status: PresenceStatus;
  isFocused: boolean;
  isIdle: boolean;
  /** Trigger an immediate heartbeat manually. */
  beat: () => Promise<void>;
}

interface HeartbeatTarget {
  url: string;
  channelId?: string;
  headers?: Record<string, string> | (() => Record<string, string>);
  credentials: RequestCredentials;
  extraBody?: Record<string, unknown>;
  sendHeartbeat?: (payload: PresenceHeartbeatPayload) => Promise<unknown> | unknown;
  sendLeave?: (payload: PresenceHeartbeatPayload) => void;
  fetchFn?: typeof fetch;
}

interface HeartbeatSubscription {
  readonly url: string;
  readonly channelId?: string;
  target: HeartbeatTarget;
  disposed: boolean;
  inFlight: boolean;
  inFlightPromise: Promise<void>;
  queuedPayload: PresenceHeartbeatPayload | null;
  enqueue: (payload: PresenceHeartbeatPayload) => Promise<void>;
  leave: (immediate?: boolean) => void;
}

const IDLE_ACTIVITY_EVENTS = [
  "pointerdown",
  "keydown",
  "touchstart",
  "scroll",
] as const;

function detectIsMobile(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  try {
    return window.matchMedia("(max-width: 767px)").matches;
  } catch {
    return false;
  }
}

function isDocumentFocused(): boolean {
  if (typeof document === "undefined") {
    return false;
  }
  return (
    document.visibilityState === "visible" &&
    (typeof document.hasFocus === "function" ? document.hasFocus() : true)
  );
}

async function postHeartbeatWithTarget(
  target: HeartbeatTarget,
  payload: PresenceHeartbeatPayload,
): Promise<void> {
  if (target.sendHeartbeat) {
    try {
      await target.sendHeartbeat(payload);
    } catch {
      // Best-effort heartbeat; next interval retries.
    }
    return;
  }
  const f = target.fetchFn ?? globalThis.fetch;
  if (typeof f !== "function") {
    return;
  }
  try {
    const resolvedHeaders =
      typeof target.headers === "function"
        ? target.headers()
        : (target.headers ?? {});
    const body = JSON.stringify({
      ...(target.extraBody ?? {}),
      ...payload,
    });
    await f(target.url, {
      method: "POST",
      credentials: target.credentials,
      keepalive: true,
      headers: {
        "Content-Type": "application/json",
        ...resolvedHeaders,
      },
      body,
    });
  } catch {
    // Best-effort heartbeat; next interval retries.
  }
}

/**
 * Maintains user presence via periodic heartbeats, tab focus/visibility and
 * optional idle away detection, and `navigator.sendBeacon` / keepalive leave.
 */
export function usePresenceHeartbeat(
  options: UsePresenceHeartbeatOptions = {},
): UsePresenceHeartbeatReturn {
  const {
    enabled = true,
    url = "/api/presence",
    channelId,
    intervalMs = PRESENCE_HEARTBEAT_MS,
    idleTimeoutMs = 0,
    headers,
    credentials = "same-origin",
    extraBody,
    sendHeartbeat,
    sendLeave,
    fetchFn,
  } = options;

  // Always initialize deterministically so SSR and initial client hydration match.
  const [isFocused, setIsFocused] = useState<boolean>(false);
  const [isIdle, setIsIdle] = useState(false);

  const focusedRef = useRef(false);
  const idleRef = useRef(false);
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const idleTimeoutMsRef = useRef(idleTimeoutMs);
  idleTimeoutMsRef.current = idleTimeoutMs;

  const latestTargetRef = useRef<HeartbeatTarget>({
    url,
    channelId,
    headers,
    credentials,
    extraBody,
    sendHeartbeat,
    sendLeave,
    fetchFn,
  });
  latestTargetRef.current = {
    url,
    channelId,
    headers,
    credentials,
    extraBody,
    sendHeartbeat,
    sendLeave,
    fetchFn,
  };

  const activeSubRef = useRef<HeartbeatSubscription | null>(null);

  const buildPayloadFor = useCallback(
    (targetChannelId: string | undefined, leaving = false): PresenceHeartbeatPayload => {
      const active = !leaving && focusedRef.current && !idleRef.current;
      return {
        focused: active,
        status: leaving ? "offline" : active ? "online" : "away",
        isMobile: detectIsMobile(),
        ...(targetChannelId ? { channelId: targetChannelId } : {}),
        ...(leaving ? { leaving: true } : {}),
      };
    },
    [],
  );

  const enqueueActiveHeartbeat = useCallback((): Promise<void> => {
    const sub = activeSubRef.current;
    if (sub && !sub.disposed) {
      return sub.enqueue(buildPayloadFor(sub.channelId, false));
    }
    return postHeartbeatWithTarget(
      latestTargetRef.current,
      buildPayloadFor(latestTargetRef.current.channelId, false),
    );
  }, [buildPayloadFor]);

  const armIdleTimer = useCallback(() => {
    if (idleTimerRef.current !== undefined) {
      clearTimeout(idleTimerRef.current);
      idleTimerRef.current = undefined;
    }
    const timeout = idleTimeoutMsRef.current;
    if (timeout > 0) {
      idleTimerRef.current = setTimeout(() => {
        if (!idleRef.current) {
          idleRef.current = true;
          setIsIdle(true);
          void enqueueActiveHeartbeat();
        }
      }, timeout);
    }
  }, [enqueueActiveHeartbeat]);

  const beat = useCallback(async () => {
    await enqueueActiveHeartbeat();
  }, [enqueueActiveHeartbeat]);

  // Keep mutable sender options in sync for the currently active subscription only
  // (never mutating a retired subscription whose cleanup is about to send leave).
  useEffect(() => {
    const sub = activeSubRef.current;
    if (sub && !sub.disposed && sub.url === url && sub.channelId === channelId) {
      sub.target = {
        url,
        channelId,
        headers,
        credentials,
        extraBody,
        sendHeartbeat,
        sendLeave,
        fetchFn,
      };
    }
  }, [url, channelId, headers, credentials, extraBody, sendHeartbeat, sendLeave, fetchFn]);

  // Subscription lifecycle effect: scoped strictly to (enabled, url, channelId).
  // Reconfiguring intervalMs or idleTimeoutMs does NOT emit leave or restart the subscription.
  useEffect(() => {
    if (!enabled || typeof window === "undefined" || typeof document === "undefined") {
      activeSubRef.current = null;
      return;
    }

    const subTarget: HeartbeatTarget = {
      ...latestTargetRef.current,
      url,
      channelId,
    };

    const sub: HeartbeatSubscription = {
      url,
      channelId,
      target: subTarget,
      disposed: false,
      inFlight: false,
      inFlightPromise: Promise.resolve(),
      queuedPayload: null,
      enqueue(payload) {
        if (sub.disposed) {
          return sub.inFlightPromise;
        }
        if (sub.inFlight) {
          sub.queuedPayload = payload;
          return sub.inFlightPromise;
        }
        sub.inFlight = true;
        const run = async (initial: PresenceHeartbeatPayload) => {
          let next: PresenceHeartbeatPayload | null = initial;
          while (next !== null) {
            await postHeartbeatWithTarget(sub.target, next);
            if (sub.disposed) {
              sub.queuedPayload = null;
              break;
            }
            next = sub.queuedPayload;
            sub.queuedPayload = null;
          }
          sub.inFlight = false;
        };
        sub.inFlightPromise = run(payload);
        return sub.inFlightPromise;
      },
      leave(immediate = false) {
        if (sub.disposed) {
          return;
        }
        sub.disposed = true;
        sub.queuedPayload = null;
        const target = sub.target;
        const payload = buildPayloadFor(sub.channelId, true);

        if (target.sendLeave) {
          try {
            target.sendLeave(payload);
          } catch {
            // ignore
          }
          return;
        }

        const sendLeaveNow = () => {
          if (
            typeof navigator !== "undefined" &&
            typeof navigator.sendBeacon === "function" &&
            !target.headers &&
            !target.sendHeartbeat
          ) {
            try {
              const bodyJson = JSON.stringify({
                ...(target.extraBody ?? {}),
                ...payload,
              });
              const blob = new Blob([bodyJson], { type: "application/json" });
              if (navigator.sendBeacon(target.url, blob)) {
                return;
              }
            } catch {
              // Fallback to keepalive fetch below.
            }
          }
          void postHeartbeatWithTarget(target, payload);
        };

        if (immediate || !sub.inFlight) {
          sendLeaveNow();
        } else {
          void sub.inFlightPromise.finally(() => {
            sendLeaveNow();
          });
        }
      },
    };

    activeSubRef.current = sub;

    const syncFocus = () => {
      const nextFocused = isDocumentFocused();
      const changed = nextFocused !== focusedRef.current;
      focusedRef.current = nextFocused;
      setIsFocused(nextFocused);
      if (changed || nextFocused) {
        if (nextFocused) {
          idleRef.current = false;
          setIsIdle(false);
          armIdleTimer();
        }
        void sub.enqueue(buildPayloadFor(sub.channelId, false));
      }
    };

    const handlePageHide = () => {
      sub.leave(true);
    };

    focusedRef.current = isDocumentFocused();
    idleRef.current = false;
    setIsFocused(focusedRef.current);
    setIsIdle(false);
    armIdleTimer();
    void sub.enqueue(buildPayloadFor(sub.channelId, false));

    window.addEventListener("focus", syncFocus);
    window.addEventListener("blur", syncFocus);
    document.addEventListener("visibilitychange", syncFocus);
    window.addEventListener("pagehide", handlePageHide);

    return () => {
      window.removeEventListener("focus", syncFocus);
      window.removeEventListener("blur", syncFocus);
      document.removeEventListener("visibilitychange", syncFocus);
      window.removeEventListener("pagehide", handlePageHide);
      if (activeSubRef.current === sub) {
        activeSubRef.current = null;
      }
      sub.leave(false);
    };
  }, [enabled, url, channelId, armIdleTimer, buildPayloadFor]);

  // Periodic heartbeat timer effect (independent of subscription teardown).
  useEffect(() => {
    if (!enabled || typeof window === "undefined") {
      return;
    }
    const timer = window.setInterval(() => {
      if (focusedRef.current && !idleRef.current) {
        void enqueueActiveHeartbeat();
      }
    }, Math.max(1_000, intervalMs));

    return () => {
      window.clearInterval(timer);
    };
  }, [enabled, intervalMs, enqueueActiveHeartbeat]);

  // Idle timeout & activity tracking effect (independent of subscription teardown).
  useEffect(() => {
    if (!enabled || typeof window === "undefined") {
      if (idleTimerRef.current !== undefined) {
        clearTimeout(idleTimerRef.current);
        idleTimerRef.current = undefined;
      }
      return;
    }

    const handleActivity = () => {
      const wasIdle = idleRef.current;
      idleRef.current = false;
      if (wasIdle) {
        setIsIdle(false);
        if (focusedRef.current) {
          void enqueueActiveHeartbeat();
        }
      }
      armIdleTimer();
    };

    armIdleTimer();

    if (idleTimeoutMs > 0) {
      for (const evt of IDLE_ACTIVITY_EVENTS) {
        window.addEventListener(evt, handleActivity, { passive: true });
      }
    }

    return () => {
      if (idleTimerRef.current !== undefined) {
        clearTimeout(idleTimerRef.current);
        idleTimerRef.current = undefined;
      }
      if (idleTimeoutMs > 0) {
        for (const evt of IDLE_ACTIVITY_EVENTS) {
          window.removeEventListener(evt, handleActivity);
        }
      }
    };
  }, [enabled, idleTimeoutMs, armIdleTimer, enqueueActiveHeartbeat]);

  const status: PresenceStatus = !enabled
    ? "offline"
    : isFocused && !isIdle
      ? "online"
      : "away";

  return {
    status,
    isFocused,
    isIdle,
    beat,
  };
}
