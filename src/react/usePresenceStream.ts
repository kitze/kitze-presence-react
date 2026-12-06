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

  const [members, setMembers] = useState<TMember[]>([]);
  const [presence, setPresence] = useState<PresenceEntry[]>([]);
  const [count, setCount] = useState(0);
  const [channelMap, setChannelMap] = useState<Record<string, TMember[]>>({});
  const [typingByChannel, setTypingByChannel] = useState<
    Record<string, TypingEntry[]>
  >({});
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

  const reconnectNow = useCallback(() => {
    setRetryCount(0);
    setGeneration((value) => value + 1);
  }, []);

  useEffect(() => {
    if (!enabled) {
      setStatus("idle");
      setError(null);
      return;
    }

    const factory =
      callbacksRef.current.eventSourceFactory ??
      (typeof EventSource !== "undefined"
        ? (u: string, init?: EventSourceInit) => new EventSource(u, init)
        : null);

    if (!factory) {
      return;
    }

    let disposed = false;
    let activeSource: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;

    const handlePresencePayload = (rawData: string) => {
      try {
        const parsed = JSON.parse(rawData) as Partial<PresenceSnapshot<TMember>> & {
          snapshot?: Partial<PresenceSnapshot<TMember>>;
        };
        const payload = parsed.snapshot ?? parsed;
        const incomingMembers = Array.isArray(payload.members)
          ? payload.members
          : [];
        const incomingPresence = Array.isArray(payload.presence)
          ? payload.presence
          : [];
        const nextCount =
          typeof payload.count === "number"
            ? payload.count
            : incomingMembers.length;

        setMembers((current) => mergePresenceSnapshot(current, incomingMembers));
        setPresence((current) =>
          stabilizePresenceEntries(current, incomingPresence),
        );
        setCount(nextCount);

        callbacksRef.current.onSnapshot?.({
          members: incomingMembers,
          presence: incomingPresence,
          count: nextCount,
        });
      } catch {
        // Ignore malformed single frame; next snapshot reconciles cleanly.
      }
    };

    const handleChannelPresencePayload = (rawData: string) => {
      try {
        const parsed = JSON.parse(rawData) as Partial<
          ChannelPresenceSnapshot<TMember>
        >;
        if (!parsed.channelId) {
          return;
        }
        const incomingMembers = Array.isArray(parsed.members)
          ? parsed.members
          : [];
        const channelId = parsed.channelId;
        setChannelMap((current) => {
          const prev = current[channelId] ?? [];
          const next = mergePresenceSnapshot(prev, incomingMembers);
          if (next === prev && current[channelId] !== undefined) {
            return current;
          }
          return { ...current, [channelId]: next };
        });
        callbacksRef.current.onChannelSnapshot?.({
          channelId,
          members: incomingMembers,
          count:
            typeof parsed.count === "number"
              ? parsed.count
              : incomingMembers.length,
        });
      } catch {
        // Ignore malformed frame.
      }
    };

    const handleTypingPayload = (rawData: string) => {
      try {
        const parsed = JSON.parse(rawData) as Partial<TypingUpdate>;
        if (!parsed.channelId) {
          return;
        }
        const entries = Array.isArray(parsed.typing) ? parsed.typing : [];
        const channelId = parsed.channelId;
        setTypingByChannel((current) => ({
          ...current,
          [channelId]: entries,
        }));
        callbacksRef.current.onTypingUpdate?.({
          channelId,
          typing: entries,
        });
      } catch {
        // Ignore malformed frame.
      }
    };

    const connect = () => {
      if (disposed) {
        return;
      }
      setStatus(attempts > 0 ? "reconnecting" : "connecting");

      const source = factory(streamUrl, { withCredentials });
      activeSource = source;

      const onOpen = () => {
        if (disposed || activeSource !== source) {
          return;
        }
        attempts = 0;
        setRetryCount(0);
        setError(null);
        setStatus("open");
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
        setError(event);
        callbacksRef.current.onError?.(event);

        // Close the current EventSource and manage deterministic backoff.
        source.close();
        activeSource = null;

        if (!shouldReconnect || attempts >= maxRetries) {
          setStatus("closed");
          return;
        }

        attempts += 1;
        setRetryCount(attempts);
        setStatus("reconnecting");
        const delay = Math.min(
          maxRetryMs,
          initialRetryMs * Math.pow(2, attempts - 1),
        );
        retryTimer = setTimeout(connect, delay);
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
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer);
      }
      if (activeSource) {
        activeSource.close();
        activeSource = null;
      }
    };
  }, [
    enabled,
    streamUrl,
    withCredentials,
    shouldReconnect,
    initialRetryMs,
    maxRetryMs,
    maxRetries,
    generation,
  ]);

  return {
    members: enabled ? members : [],
    presence: enabled ? presence : [],
    count: enabled ? count : 0,
    channels: enabled ? channelMap : {},
    typingByChannel: enabled ? typingByChannel : {},
    status,
    connected: enabled && status === "open",
    retryCount,
    error,
    reconnect: reconnectNow,
  };
}
