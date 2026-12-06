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

  const [isFocused, setIsFocused] = useState<boolean>(() =>
    enabled ? isDocumentFocused() : false,
  );
  const [isIdle, setIsIdle] = useState(false);

  const focusedRef = useRef(isFocused);
  const idleRef = useRef(isIdle);
  const optsRef = useRef({
    url,
    channelId,
    headers,
    credentials,
    extraBody,
    sendHeartbeat,
    sendLeave,
    fetchFn,
  });
  optsRef.current = {
    url,
    channelId,
    headers,
    credentials,
    extraBody,
    sendHeartbeat,
    sendLeave,
    fetchFn,
  };

  const buildPayload = useCallback(
    (leaving = false): PresenceHeartbeatPayload => {
      const active = !leaving && focusedRef.current && !idleRef.current;
      return {
        focused: active,
        status: leaving ? "offline" : active ? "online" : "away",
        isMobile: detectIsMobile(),
        ...(optsRef.current.channelId
          ? { channelId: optsRef.current.channelId }
          : {}),
        ...(leaving ? { leaving: true } : {}),
      };
    },
    [],
  );

  const postHeartbeat = useCallback(
    async (payload: PresenceHeartbeatPayload) => {
      if (optsRef.current.sendHeartbeat) {
        try {
          await optsRef.current.sendHeartbeat(payload);
        } catch {
          // Best-effort heartbeat; next interval retries.
        }
        return;
      }
      const f = optsRef.current.fetchFn ?? globalThis.fetch;
      if (typeof f !== "function") {
        return;
      }
      const resolvedHeaders =
        typeof optsRef.current.headers === "function"
          ? optsRef.current.headers()
          : (optsRef.current.headers ?? {});
      try {
        await f(optsRef.current.url, {
          method: "POST",
          credentials: optsRef.current.credentials,
          keepalive: true,
          headers: {
            "Content-Type": "application/json",
            ...resolvedHeaders,
          },
          body: JSON.stringify({
            ...(optsRef.current.extraBody ?? {}),
            ...payload,
          }),
        });
      } catch {
        // Best-effort heartbeat; next interval retries.
      }
    },
    [],
  );

  const beaconLeave = useCallback(() => {
    const payload = buildPayload(true);
    if (optsRef.current.sendLeave) {
      try {
        optsRef.current.sendLeave(payload);
      } catch {
        // ignore
      }
      return;
    }

    const bodyJson = JSON.stringify({
      ...(optsRef.current.extraBody ?? {}),
      ...payload,
    });

    if (
      typeof navigator !== "undefined" &&
      typeof navigator.sendBeacon === "function" &&
      !optsRef.current.headers
    ) {
      try {
        const blob = new Blob([bodyJson], { type: "application/json" });
        if (navigator.sendBeacon(optsRef.current.url, blob)) {
          return;
        }
      } catch {
        // Fallback to keepalive fetch below.
      }
    }

    void postHeartbeat(payload);
  }, [buildPayload, postHeartbeat]);

  const beat = useCallback(async () => {
    await postHeartbeat(buildPayload(false));
  }, [buildPayload, postHeartbeat]);

  useEffect(() => {
    if (!enabled || typeof window === "undefined" || typeof document === "undefined") {
      return;
    }

    let idleTimer: ReturnType<typeof setTimeout> | undefined;

    const armIdleTimer = () => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      if (idleTimeoutMs > 0) {
        idleTimer = setTimeout(() => {
          if (!idleRef.current) {
            idleRef.current = true;
            setIsIdle(true);
            void postHeartbeat(buildPayload(false));
          }
        }, idleTimeoutMs);
      }
    };

    const handleActivity = () => {
      const wasIdle = idleRef.current;
      idleRef.current = false;
      if (wasIdle) {
        setIsIdle(false);
        if (focusedRef.current) {
          void postHeartbeat(buildPayload(false));
        }
      }
      armIdleTimer();
    };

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
        void postHeartbeat(buildPayload(false));
      }
    };

    focusedRef.current = isDocumentFocused();
    idleRef.current = false;
    setIsFocused(focusedRef.current);
    setIsIdle(false);
    armIdleTimer();
    void postHeartbeat(buildPayload(false));

    const timer = window.setInterval(() => {
      if (focusedRef.current && !idleRef.current) {
        void postHeartbeat(buildPayload(false));
      }
    }, Math.max(1_000, intervalMs));

    window.addEventListener("focus", syncFocus);
    window.addEventListener("blur", syncFocus);
    document.addEventListener("visibilitychange", syncFocus);
    window.addEventListener("pagehide", beaconLeave);

    if (idleTimeoutMs > 0) {
      for (const evt of IDLE_ACTIVITY_EVENTS) {
        window.addEventListener(evt, handleActivity, { passive: true });
      }
    }

    return () => {
      window.clearInterval(timer);
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
      }
      window.removeEventListener("focus", syncFocus);
      window.removeEventListener("blur", syncFocus);
      document.removeEventListener("visibilitychange", syncFocus);
      window.removeEventListener("pagehide", beaconLeave);
      if (idleTimeoutMs > 0) {
        for (const evt of IDLE_ACTIVITY_EVENTS) {
          window.removeEventListener(evt, handleActivity);
        }
      }
      beaconLeave();
    };
  }, [enabled, intervalMs, idleTimeoutMs, channelId, buildPayload, postHeartbeat, beaconLeave]);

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
