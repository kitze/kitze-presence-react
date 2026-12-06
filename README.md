# @kitze/presence-react

Zero-dependency React 19 SSE and heartbeat presence hooks, online/away/offline status dots, overlapping live member avatar piles, and channel/DM typing indicators.

Pairs 1:1 with [`kitze/laravel-go-presence`](https://github.com/kitze/laravel-go-presence) and works cleanly with any SSE/HTTP backend (Laravel PHP, Go, Rust, Next.js, TanStack Start, Hono).

## Features

- **Zero runtime dependencies:** Native `EventSource`, `fetch`, `navigator.sendBeacon`, and clean TypeScript. Zero lock-in to Next.js, tRPC, Inertia, TanStack, or UI libraries.
- **Pure core utilities (`@kitze/presence-react/core`):** `derivePresenceStatus` (`online` / `away` / `offline`), `mergePresenceSnapshot` (deterministic sorting + structural stabilization), `pruneExpiredTypers`, `formatTypingIndicatorText`, and `createTypingBroadcaster`.
- **Presence heartbeat (`usePresenceHeartbeat`):** Periodic heartbeats, window focus + `visibilitychange` + optional inactivity idle away detection, and `navigator.sendBeacon` / `keepalive` leave beacons on `pagehide` and unmount.
- **SSE stream (`usePresenceStream`):** Pure `EventSource` client with exponential backoff reconnects, snapshot stabilization, and built-in handlers for `presence`, `channel_presence`, `typing`, and unnamed `message` events.
- **Typing indicators (`useTypingIndicator`):** Serialized throttled typing broadcaster (prevents out-of-order start/stop races) paired with auto-expiring active typers state.
- **Drop-in UI primitives:** `<PresenceDot />`, `<OnlineAvatarPile />` (with `+N` overflow and custom `renderAvatar`), and `<TypingIndicatorText />`.

## Install

```bash
pnpm add @kitze/presence-react
```

Peer dependencies: `react >= 19`, `react-dom >= 19`.

## Quick Start

### 1. Live online members and heartbeats

```tsx
import {
  OnlineAvatarPile,
  PresenceDot,
  usePresenceHeartbeat,
  usePresenceStream,
} from "@kitze/presence-react";

export function WorkspacePresenceBar() {
  usePresenceHeartbeat({
    url: "/api/presence",
    intervalMs: 20_000,
    idleTimeoutMs: 60_000,
  });

  const { members, connected } = usePresenceStream({
    url: "/api/presence/stream",
    channels: ["general"],
  });

  return (
    <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
      <PresenceDot status={connected ? "online" : "offline"} />
      <OnlineAvatarPile members={members} max={6} />
    </div>
  );
}
```

### 2. Channel or DM typing indicator

```tsx
import {
  TypingIndicatorText,
  usePresenceStream,
  useTypingIndicator,
} from "@kitze/presence-react";

export function ChatComposer({
  channelId,
  currentUserId,
}: {
  channelId: string;
  currentUserId: string;
}) {
  const { typingByChannel } = usePresenceStream({
    url: "/api/presence/stream",
    channels: [channelId],
    channelOnly: true,
  });

  const { typers, notifyTyping, stopTyping } = useTypingIndicator({
    channelId,
    currentUserId,
    url: "/api/presence/typing",
    incomingTypers: typingByChannel[channelId],
  });

  return (
    <div>
      <TypingIndicatorText typers={typers} />
      <input
        type="text"
        placeholder="Write a message..."
        onChange={(e) => notifyTyping(e.target.value.trim().length > 0)}
        onBlur={stopTyping}
      />
    </div>
  );
}
```

### 3. Pairing with `kitze/laravel-go-presence`

Register `presence.New(...)` in your Laravel for Go `bootstrap/app.go` with `RoutePrefix = "/presence"`:

```go
presence.New(func(c *presence.Config) {
    c.RoutePrefix = "/presence"
})
```

`usePresenceStream` automatically formats `?channel=...&channelOnly=true&exclude=...` query parameters and consumes `event: presence`, `event: channel_presence`, and `event: typing` frames emitted by `Hub.Stream` / `Hub.ServeSSE`.

## API Reference

### `@kitze/presence-react/core`

- `PresenceStatus`: `"online" | "away" | "offline"`.
- `derivePresenceStatus(input, options?)`: Computes `"online" | "away" | "offline"` from `lastSeenAt` and window durations (defaults: 60s online, 60s away).
- `mergePresenceSnapshot(previous, incoming)`: Sorts and structurally stabilizes member arrays to avoid redundant React re-renders.
- `pruneExpiredTypers(typers, options?)`: Filters expired/excluded typers and deduplicates by `userId`.
- `formatTypingIndicatorText(typers, options?)`: Formats `"Alex is typing..."`, `"Alex and Sam are typing..."`, `"Alex, Sam, and 2 others are typing..."`.
- `createTypingBroadcaster(send, options?)`: Serialized, throttled typing broadcaster with idle stop timer.
- `buildPresenceStreamUrl(baseUrl, params?)` and `resolveMemberAvatarUrl(member)`.

### `@kitze/presence-react` & `@kitze/presence-react/react`

- `usePresenceHeartbeat(options?)`: Returns `{ status, isFocused, isIdle, beat }`.
- `usePresenceStream(options?)`: Returns `{ members, presence, count, channels, typingByChannel, status, connected, retryCount, error, reconnect }`.
- `useTypingIndicator(options?)`: Returns `{ typers, activeNames, isAnyoneTyping, text, notifyTyping, stopTyping, setTypers, pushTyper }`.
- `<PresenceDot status mobile? size? label? />`
- `<OnlineAvatarPile members max? size? showStatusDot? renderAvatar? renderOverflow? onMemberClick? />`
- `<TypingIndicatorText typers maxNames? fallbackName? empty? />`

## Verification

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
npm pack --dry-run
```

## License

MIT. See [LICENSE](LICENSE).
