import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  buildPresenceStreamUrl,
  mergePresenceSnapshot,
  stabilizePresenceEntries,
  type ChannelPresenceSnapshot,
  type PresenceEntry,
  type PresenceMember,
  type PresenceSnapshot,
  type TypingEntry,
  type TypingUpdate,
} from "../core";

export type PresenceStreamStatus =
  | "idle"
  | "connecting"
  | "open"
  | "reconnecting"
  | "closed";

export interface UsePresenceStreamOptions<
  TMember extends PresenceMember = PresenceMember,
> {
  /** SSE stream URL. Default: `"/api/presence/stream"`. */
  url?: string;
  /** Enable or pause the stream connection. Default: `true`. */
  enabled?: boolean;
  /** Optional channel IDs passed via `?channel=...` (matches `laravel-go-presence`). */
  channels?: readonly string[];
  /** Suppress global presence snapshots when watching only channels (`?channelOnly=true`). */
  channelOnly?: boolean;
  /** User IDs to exclude via `?exclude=...`. */
  exclude?: readonly string[];
  /** Pass cookies across origins. Default: `false`. */
  withCredentials?: boolean;
  /** Reconnect with exponential backoff when EventSource errors or closes. Default: `true`. */
  reconnect?: boolean;
  /** Initial reconnect delay in ms. Default: `1000`. */
  initialRetryMs?: number;
  /** Maximum reconnect backoff in ms. Default: `30000`. */
  maxRetryMs?: number;
  /** Maximum reconnect attempts (`Infinity` for unlimited). Default: `Infinity`. */
  maxRetries?: number;
  /** Optional factory override for unit tests or polyfills. */
  eventSourceFactory?: (url: string, init?: EventSourceInit) => EventSource;
  onSnapshot?: (snapshot: PresenceSnapshot<TMember>) => void;
  onChannelSnapshot?: (snapshot: ChannelPresenceSnapshot<TMember>) => void;
  onTypingUpdate?: (update: TypingUpdate) => void;
  onError?: (event: Event) => void;
}

export interface UsePresenceStreamReturn<
  TMember extends PresenceMember = PresenceMember,
> {
  members: TMember[];
  presence: PresenceEntry[];
  count: number;
  channels: Record<string, TMember[]>;
  typingByChannel: Record<string, TypingEntry[]>;
  status: PresenceStreamStatus;
  connected: boolean;
  retryCount: number;
  error: Event | null;
  /** Force an immediate reconnect. */
  reconnect: () => void;
}

interface StreamSnapshotState<TMember extends PresenceMember> {
  key: string;
  members: TMember[];
  presence: PresenceEntry[];
  count: number;
  channelMap: Record<string, TMember[]>;
  typingByChannel: Record<string, TypingEntry[]>;
}

const EMPTY_MEMBERS: never[] = [];
const EMPTY_PRESENCE: PresenceEntry[] = [];
const EMPTY_CHANNELS: Record<string, never[]> = {};
const EMPTY_TYPING: Record<string, TypingEntry[]> = {};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function createEmptySnapshotState<TMember extends PresenceMember>(
  key: string,
): StreamSnapshotState<TMember> {
  return {
    key,
    members: [],
    presence: [],
    count: 0,
    channelMap: {},
    typingByChannel: {},
  };
}

/**
 * Pure `EventSource` SSE presence stream hook with exponential backoff
 * reconnects and structural snapshot merging. Pairs 1:1 with
 * `kitze/laravel-go-presence` (`presence`, `channel_presence`, `typing`,
 * and unnamed `message` events).
 */
export function usePresenceStream<
  TMember extends PresenceMember = PresenceMember,
>(
  options: UsePresenceStreamOptions<TMember> = {},
): UsePresenceStreamReturn<TMember> {
  const {
    url = "/api/presence/stream",
    enabled = true,
    channels,
    channelOnly = false,
    exclude,
    withCredentials = false,
    reconnect: shouldReconnect = true,
    initialRetryMs = 1_000,
    maxRetryMs = 30_000,
    maxRetries = Number.POSITIVE_INFINITY,
    eventSourceFactory,
    onSnapshot,
    onChannelSnapshot,
    onTypingUpdate,
    onError,
  } = options;

  const channelsKey = channels?.join("\0") ?? "";
  const excludeKey = exclude?.join("\0") ?? "";

  const streamUrl = useMemo(
    () =>
      buildPresenceStreamUrl(url, {
        channels: channelsKey ? channelsKey.split("\0") : undefined,
        channelOnly,
        exclude: excludeKey ? excludeKey.split("\0") : undefined,
      }),
    [url, channelsKey, channelOnly, excludeKey],
  );

  const subscriptionKey = enabled
    ? `${streamUrl}\0${withCredentials ? "1" : "0"}`
    : "";

  const [snapshotState, setSnapshotState] = useState<
    StreamSnapshotState<TMember>
  >(() => createEmptySnapshotState<TMember>(subscriptionKey));
  const snapshotStateRef = useRef(snapshotState);
  snapshotStateRef.current = snapshotState;
  const [status, setStatus] = useState<PresenceStreamStatus>(
    enabled ? "connecting" : "idle",
  );
  const [retryCount, setRetryCount] = useState(0);
  const [error, setError] = useState<Event | null>(null);
  const [generation, setGeneration] = useState(0);

  const callbacksRef = useRef({
    onSnapshot,
    onChannelSnapshot,
    onTypingUpdate,
    onError,
    eventSourceFactory,
  });
  callbacksRef.current = {
    onSnapshot,
    onChannelSnapshot,
    onTypingUpdate,
    onError,
    eventSourceFactory,
  };

  const hasFactory =
    Boolean(eventSourceFactory) || typeof EventSource !== "undefined";

  const reconnectNow = useCallback(() => {
    setRetryCount(0);
    setGeneration((value) => value + 1);
  }, []);

  // Reset stored state when subscription identity changes or hook is disabled
  // (preserving snapshots across intentional reconnects of the same subscription).
  useEffect(() => {
    setSnapshotState((current) =>
      current.key === subscriptionKey
        ? current
        : createEmptySnapshotState<TMember>(subscriptionKey),
    );
  }, [subscriptionKey]);

  useEffect(() => {
    if (!enabled) {
      setStatus("idle");
      setRetryCount(0);
      setError(null);
      return;
    }

    const factory =
      callbacksRef.current.eventSourceFactory ??
      (typeof EventSource !== "undefined"
        ? (u: string, init?: EventSourceInit) => new EventSource(u, init)
        : null);

    if (!factory) {
      setStatus("closed");
      setError(new Event("error"));
      return;
    }

    let disposed = false;
    let activeSource: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let stabilityTimer: ReturnType<typeof setTimeout> | undefined;
    let backoffAttempts = 0;

    const clearStabilityTimer = () => {
      if (stabilityTimer !== undefined) {
        clearTimeout(stabilityTimer);
        stabilityTimer = undefined;
      }
    };

    const markStable = () => {
      clearStabilityTimer();
      backoffAttempts = 0;
    };

    const handlePresencePayload = (rawData: string) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawData);
      } catch {
        return;
      }
      if (!isPlainRecord(parsed)) {
        return;
      }
      const payload = isPlainRecord(parsed.snapshot) ? parsed.snapshot : parsed;
      const hasMembers = Array.isArray(payload.members);
      const hasPresence = Array.isArray(payload.presence);
      if (!hasMembers && !hasPresence) {
        return;
      }

      markStable();

      const incomingMembers = hasMembers
        ? (payload.members as TMember[])
        : undefined;
      const incomingPresence = hasPresence
        ? (payload.presence as PresenceEntry[])
        : undefined;
      const explicitCount =
        typeof payload.count === "number" ? payload.count : undefined;

      const baseRef =
        snapshotStateRef.current.key === subscriptionKey
          ? snapshotStateRef.current
          : createEmptySnapshotState<TMember>(subscriptionKey);
      const callbackMembers = incomingMembers ?? baseRef.members;
      const callbackPresence = incomingPresence ?? baseRef.presence;
      const callbackCount =
        explicitCount !== undefined
          ? explicitCount
          : incomingMembers
            ? incomingMembers.length
            : baseRef.count;

      setSnapshotState((current) => {
        const base =
          current.key === subscriptionKey
            ? current
            : createEmptySnapshotState<TMember>(subscriptionKey);
        const nextMembers = incomingMembers
          ? mergePresenceSnapshot(base.members, incomingMembers)
          : base.members;
        const nextPresence = incomingPresence
          ? stabilizePresenceEntries(base.presence, incomingPresence)
          : base.presence;
        const nextCount =
          explicitCount !== undefined
            ? explicitCount
            : incomingMembers
              ? incomingMembers.length
              : base.count;

        if (
          current.key === subscriptionKey &&
          nextMembers === base.members &&
          nextPresence === base.presence &&
          nextCount === base.count
        ) {
          return current;
        }
        return {
          ...base,
          members: nextMembers,
          presence: nextPresence,
          count: nextCount,
        };
      });

      callbacksRef.current.onSnapshot?.({
        members: callbackMembers,
        presence: callbackPresence,
        count: callbackCount,
      });
    };

    const handleChannelPresencePayload = (rawData: string) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawData);
      } catch {
        return;
      }
      if (
        !isPlainRecord(parsed) ||
        typeof parsed.channelId !== "string" ||
        parsed.channelId.length === 0 ||
        !Array.isArray(parsed.members)
      ) {
        return;
      }

      markStable();

      const channelId = parsed.channelId;
      const incomingMembers = parsed.members as TMember[];
      const nextCount =
        typeof parsed.count === "number"
          ? parsed.count
          : incomingMembers.length;

      setSnapshotState((current) => {
        const base =
          current.key === subscriptionKey
            ? current
            : createEmptySnapshotState<TMember>(subscriptionKey);
        const prev = base.channelMap[channelId] ?? [];
        const next = mergePresenceSnapshot(prev, incomingMembers);
        if (
          current.key === subscriptionKey &&
          next === prev &&
          base.channelMap[channelId] !== undefined
        ) {
          return current;
        }
        return {
          ...base,
          channelMap: { ...base.channelMap, [channelId]: next },
        };
      });

      callbacksRef.current.onChannelSnapshot?.({
        channelId,
        members: incomingMembers,
        count: nextCount,
      });
    };

    const handleTypingPayload = (rawData: string) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawData);
      } catch {
        return;
      }
      if (
        !isPlainRecord(parsed) ||
        typeof parsed.channelId !== "string" ||
        parsed.channelId.length === 0 ||
        !Array.isArray(parsed.typing)
      ) {
        return;
      }

      markStable();

      const channelId = parsed.channelId;
      const entries = parsed.typing as TypingEntry[];

      setSnapshotState((current) => {
        const base =
          current.key === subscriptionKey
            ? current
            : createEmptySnapshotState<TMember>(subscriptionKey);
        return {
          ...base,
          typingByChannel: {
            ...base.typingByChannel,
            [channelId]: entries,
          },
        };
      });

      callbacksRef.current.onTypingUpdate?.({
        channelId,
        typing: entries,
      });
    };

    const handleConnectionFailure = (event: Event, source: EventSource | null) => {
      clearStabilityTimer();
      if (source) {
        try {
          source.close();
        } catch {
          // ignore close errors
        }
      }
      activeSource = null;
      setError(event);

      if (!shouldReconnect || backoffAttempts >= maxRetries) {
        setStatus("closed");
      } else {
        backoffAttempts += 1;
        setRetryCount(backoffAttempts);
        setStatus("reconnecting");
        const delay = Math.min(
          maxRetryMs,
          initialRetryMs * Math.pow(2, backoffAttempts - 1),
        );
        retryTimer = setTimeout(connect, delay);
      }

      callbacksRef.current.onError?.(event);
    };

    const connect = () => {
      if (disposed) {
        return;
      }
      setStatus(backoffAttempts > 0 ? "reconnecting" : "connecting");

      let source: EventSource;
      try {
        source = factory(streamUrl, { withCredentials });
      } catch {
        handleConnectionFailure(new Event("error"), null);
        return;
      }
      activeSource = source;

      const onOpen = () => {
        if (disposed || activeSource !== source) {
          return;
        }
        setRetryCount(0);
        setError(null);
        setStatus("open");
        clearStabilityTimer();
        // Reset backoff only after the stream remains open long enough to prove stability
        // (or upon receiving a valid snapshot).
        const stabilityWindowMs = Math.max(1_000, initialRetryMs);
        stabilityTimer = setTimeout(() => {
          if (!disposed && activeSource === source) {
            backoffAttempts = 0;
          }
        }, stabilityWindowMs);
      };

      const onPresenceEvent = (event: Event) => {
        if (disposed || activeSource !== source) {
          return;
        }
        const data = (event as MessageEvent<string>).data;
        if (typeof data === "string") {
          handlePresencePayload(data);
        }
      };

      const onChannelEvent = (event: Event) => {
        if (disposed || activeSource !== source) {
          return;
        }
        const data = (event as MessageEvent<string>).data;
        if (typeof data === "string") {
          handleChannelPresencePayload(data);
        }
      };

      const onTypingEvent = (event: Event) => {
        if (disposed || activeSource !== source) {
          return;
        }
        const data = (event as MessageEvent<string>).data;
        if (typeof data === "string") {
          handleTypingPayload(data);
        }
      };

      const onSourceError = (event: Event) => {
        if (disposed || activeSource !== source) {
          return;
        }
        handleConnectionFailure(event, source);
      };

      source.addEventListener("open", onOpen);
      source.addEventListener("message", onPresenceEvent);
      source.addEventListener("presence", onPresenceEvent);
      source.addEventListener("channel_presence", onChannelEvent);
      source.addEventListener("typing", onTypingEvent);
      source.addEventListener("error", onSourceError);
    };

    connect();

    return () => {
      disposed = true;
      clearStabilityTimer();
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer);
      }
      if (activeSource) {
        try {
          activeSource.close();
        } catch {
          // ignore
        }
        activeSource = null;
      }
    };
  }, [
    enabled,
    streamUrl,
    subscriptionKey,
    withCredentials,
    shouldReconnect,
    initialRetryMs,
    maxRetryMs,
    maxRetries,
    generation,
    hasFactory,
  ]);

  const activeData =
    enabled && snapshotState.key === subscriptionKey ? snapshotState : null;

  return {
    members: activeData ? activeData.members : (EMPTY_MEMBERS as TMember[]),
    presence: activeData ? activeData.presence : EMPTY_PRESENCE,
    count: activeData ? activeData.count : 0,
    channels: activeData
      ? activeData.channelMap
      : (EMPTY_CHANNELS as Record<string, TMember[]>),
    typingByChannel: activeData ? activeData.typingByChannel : EMPTY_TYPING,
    status,
    connected: enabled && status === "open",
    retryCount,
    error,
    reconnect: reconnectNow,
  };
}
