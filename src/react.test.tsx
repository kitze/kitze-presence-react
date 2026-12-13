import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  OnlineAvatarPile,
  PresenceDot,
  TypingIndicatorText,
  usePresenceHeartbeat,
  usePresenceStream,
  useTypingIndicator,
} from "./index";

class MockEventSource {
  readonly url: string;
  readonly init?: EventSourceInit;
  closed = false;
  private listeners = new Map<string, Set<EventListener>>();

  constructor(url: string, init?: EventSourceInit) {
    this.url = url;
    this.init = init;
  }

  addEventListener(type: string, listener: EventListener) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: EventListener) {
    this.listeners.get(type)?.delete(listener);
  }

  close() {
    this.closed = true;
  }

  emit(type: string, data?: unknown) {
    const event =
      data !== undefined
        ? new MessageEvent(type, { data: typeof data === "string" ? data : JSON.stringify(data) })
        : new Event(type);
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

describe("@kitze/presence-react/react", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("streams presence, channel_presence, typing events, and reconnects with backoff", () => {
    vi.useFakeTimers();
    const sources: MockEventSource[] = [];

    const { result, unmount } = renderHook(() =>
      usePresenceStream({
        url: "/api/presence/stream",
        channels: ["room-1"],
        initialRetryMs: 500,
        maxRetryMs: 2_000,
        eventSourceFactory: (url, init) => {
          const src = new MockEventSource(url, init);
          sources.push(src);
          return src as unknown as EventSource;
        },
      }),
    );

    expect(sources).toHaveLength(1);
    expect(sources[0]?.url).toBe("/api/presence/stream?channel=room-1");

    act(() => {
      sources[0]?.emit("open");
      sources[0]?.emit("presence", {
        members: [{ id: "1", name: "Alex", status: "online" }],
        presence: [{ id: "1", status: "online", isMobile: false }],
        count: 1,
      });
      sources[0]?.emit("channel_presence", {
        channelId: "room-1",
        members: [{ id: "2", name: "Sam", status: "online" }],
        count: 1,
      });
      sources[0]?.emit("typing", {
        channelId: "room-1",
        typing: [{ channelId: "room-1", userId: "2", userName: "Sam", expiresAt: Date.now() + 5_000 }],
      });
    });

    expect(result.current.connected).toBe(true);
    expect(result.current.members).toHaveLength(1);
    expect(result.current.members[0]?.name).toBe("Alex");
    expect(result.current.channels["room-1"]?.[0]?.name).toBe("Sam");
    expect(result.current.typingByChannel["room-1"]?.[0]?.userName).toBe("Sam");

    // Simulate drop -> triggers exponential backoff reconnect.
    act(() => {
      sources[0]?.emit("error");
    });
    expect(sources[0]?.closed).toBe(true);
    expect(result.current.status).toBe("reconnecting");
    expect(result.current.retryCount).toBe(1);

    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(sources).toHaveLength(2);

    act(() => {
      sources[1]?.emit("open");
    });
    expect(result.current.connected).toBe(true);
    expect(result.current.retryCount).toBe(0);

    unmount();
    expect(sources[1]?.closed).toBe(true);
  });

  it("sends heartbeats, tracks idle away transitions, and beacons leave on unmount", () => {
    vi.useFakeTimers();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);

    const heartbeats: unknown[] = [];
    const leaves: unknown[] = [];

    const { result, unmount } = renderHook(() =>
      usePresenceHeartbeat({
        intervalMs: 10_000,
        idleTimeoutMs: 5_000,
        sendHeartbeat: (payload) => {
          heartbeats.push(payload);
        },
        sendLeave: (payload) => {
          leaves.push(payload);
        },
      }),
    );

    expect(result.current.status).toBe("online");
    expect(heartbeats).toHaveLength(1);

    // Become idle after 5s.
    act(() => {
      vi.advanceTimersByTime(5_100);
    });
    expect(result.current.isIdle).toBe(true);
    expect(result.current.status).toBe("away");

    // Activity resumes online status.
    act(() => {
      window.dispatchEvent(new Event("keydown"));
    });
    expect(result.current.isIdle).toBe(false);
    expect(result.current.status).toBe("online");

    unmount();
    expect(leaves).toHaveLength(1);
    expect(leaves[0]).toMatchObject({ focused: false, status: "offline", leaving: true });
  });

  it("broadcasts typing and auto-expires incoming typers in useTypingIndicator", async () => {
    vi.useFakeTimers();
    const sent: boolean[] = [];

    const { result } = renderHook(() =>
      useTypingIndicator({
        channelId: "dm-1",
        currentUserId: "me",
        onTypingChange: (typing) => {
          sent.push(typing);
        },
        throttleMs: 3_000,
        idleStopMs: 2_000,
        ttlMs: 4_000,
      }),
    );

    act(() => {
      result.current.notifyTyping(true);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(sent).toEqual([true]);

    act(() => {
      result.current.pushTyper({
        userId: "u2",
        userName: "Alex",
        typingAt: Date.now(),
      });
    });

    expect(result.current.isAnyoneTyping).toBe(true);
    expect(result.current.text).toBe("Alex is typing...");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_100);
    });
    expect(sent).toEqual([true, false]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_100);
    });
    expect(result.current.isAnyoneTyping).toBe(false);
    expect(result.current.text).toBe("");
  });

  it("renders PresenceDot, OnlineAvatarPile (+N overflow & renderAvatar), and TypingIndicatorText", () => {
    const onMemberClick = vi.fn();
    const members = [
      { id: "1", name: "Alex Chen", status: "online" as const },
      { id: "2", name: "Sam Patel", status: "away" as const, isMobile: true },
      { id: "3", name: "Taylor Reed", status: "online" as const },
      { id: "4", name: "Jordan Kim", status: "online" as const },
    ];

    render(
      <div>
        <PresenceDot status="online" />
        <PresenceDot status="away" mobile />
        <OnlineAvatarPile
          members={members}
          max={2}
          onMemberClick={onMemberClick}
        />
        <TypingIndicatorText
          typers={[
            { userId: "1", userName: "Alex" },
            { userId: "2", userName: "Sam" },
          ]}
        />
      </div>,
    );

    const awayMobileDots = screen.getAllByLabelText("Away on mobile");
    expect(awayMobileDots).toHaveLength(2);
    expect(awayMobileDots[0]?.getAttribute("data-mobile")).toBe("true");
    expect(screen.getByText("+2")).toBeTruthy();
    expect(screen.getByText("Alex and Sam are typing...")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Alex Chen" }));
    expect(onMemberClick).toHaveBeenCalledWith(members[0]);
  });

  it("supports custom renderAvatar and renderOverflow in OnlineAvatarPile", () => {
    const members = [
      { id: "1", name: "Alex", status: "online" as const },
      { id: "2", name: "Sam", status: "online" as const },
    ];
    render(
      <OnlineAvatarPile
        members={members}
        max={1}
        renderAvatar={(member) => <span data-testid="custom-avatar">{member.name}</span>}
        renderOverflow={(count) => <span data-testid="custom-overflow">{count} more</span>}
      />,
    );
    expect(screen.getByTestId("custom-avatar").textContent).toBe("Alex");
    expect(screen.getByTestId("custom-overflow").textContent).toBe("1 more");
  });

  it("sends heartbeat leave for the previous channel when switching channels and skips leave on interval change", () => {
    vi.useFakeTimers();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);

    const events: Array<{ type: string; channelId?: string; leaving?: boolean }> = [];
    const { rerender, unmount } = renderHook(
      ({ channelId, intervalMs }: { channelId: string; intervalMs: number }) =>
        usePresenceHeartbeat({
          channelId,
          intervalMs,
          sendHeartbeat: (p) => {
            events.push({ type: "beat", channelId: p.channelId });
          },
          sendLeave: (p) => {
            events.push({ type: "leave", channelId: p.channelId, leaving: p.leaving });
          },
        }),
      { initialProps: { channelId: "chan-a", intervalMs: 10_000 } },
    );

    // Changing intervalMs must NOT emit leave.
    rerender({ channelId: "chan-a", intervalMs: 20_000 });
    expect(events).toEqual([{ type: "beat", channelId: "chan-a" }]);

    // Switching channel A -> B must leave A, then beat B.
    rerender({ channelId: "chan-b", intervalMs: 20_000 });
    expect(events).toEqual([
      { type: "beat", channelId: "chan-a" },
      { type: "leave", channelId: "chan-a", leaving: true },
      { type: "beat", channelId: "chan-b" },
    ]);

    unmount();
    expect(events).toEqual([
      { type: "beat", channelId: "chan-a" },
      { type: "leave", channelId: "chan-a", leaving: true },
      { type: "beat", channelId: "chan-b" },
      { type: "leave", channelId: "chan-b", leaving: true },
    ]);
  });

  it("does not throw when heartbeat headers resolver throws or extraBody is circular", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    const { unmount } = renderHook(() =>
      usePresenceHeartbeat({
        headers: () => {
          throw new Error("header failure");
        },
        extraBody: circular,
        fetchFn: vi.fn(),
      }),
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(() => unmount()).not.toThrow();
  });

  it("delivers queued typing stop to the original conversation when switching channelId and stops when disabled", async () => {
    vi.useFakeTimers();
    const calls: Array<{ channel: string; typing: boolean }> = [];
    let resolveFirst!: () => void;

    const { result, rerender } = renderHook(
      ({ channelId, enabled }: { channelId: string; enabled: boolean }) =>
        useTypingIndicator({
          channelId,
          enabled,
          onTypingChange: (typing) => {
            calls.push({ channel: channelId, typing });
            if (calls.length === 1) {
              return new Promise<void>((resolve) => {
                resolveFirst = resolve;
              });
            }
            return Promise.resolve();
          },
          throttleMs: 3_000,
          idleStopMs: 2_000,
        }),
      { initialProps: { channelId: "conv-a", enabled: true } },
    );

    act(() => {
      result.current.notifyTyping(true);
    });
    expect(calls).toEqual([{ channel: "conv-a", typing: true }]);

    // Switch conversation while first send is still pending.
    rerender({ channelId: "conv-b", enabled: true });

    await act(async () => {
      resolveFirst();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(calls).toEqual([
      { channel: "conv-a", typing: true },
      { channel: "conv-a", typing: false },
    ]);

    // Start typing in conv-b then disable -> immediately stops conv-b.
    act(() => {
      result.current.notifyTyping(true);
    });
    await act(async () => {
      await Promise.resolve();
    });
    rerender({ channelId: "conv-b", enabled: false });
    await act(async () => {
      await Promise.resolve();
    });
    expect(calls).toEqual([
      { channel: "conv-a", typing: true },
      { channel: "conv-a", typing: false },
      { channel: "conv-b", typing: true },
      { channel: "conv-b", typing: false },
    ]);
  });

  it("expires timestamp-less typing entries after one TTL and resets uncontrolled typers across channel switches", async () => {
    vi.useFakeTimers();

    const { result, rerender } = renderHook(
      ({
        channelId,
        incomingTypers,
      }: {
        channelId: string;
        incomingTypers?: { userId: string; userName: string }[];
      }) =>
        useTypingIndicator({
          channelId,
          incomingTypers,
          ttlMs: 3_000,
        }),
      {
        initialProps: {
          channelId: "room-1",
          incomingTypers: undefined as
            | { userId: string; userName: string }[]
            | undefined,
        },
      },
    );

    // Uncontrolled pushTyper without timestamps expires after one TTL.
    act(() => {
      result.current.pushTyper({ userId: "u2", userName: "Alex" });
    });
    expect(result.current.isAnyoneTyping).toBe(true);

    // Switching rooms clears uncontrolled typers immediately.
    rerender({ channelId: "room-2", incomingTypers: undefined });
    expect(result.current.isAnyoneTyping).toBe(false);

    // Push in room-2 and let it expire after 3s despite intermediate rerender.
    act(() => {
      result.current.pushTyper({ userId: "u3", userName: "Sam" });
    });
    expect(result.current.isAnyoneTyping).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
    });
    rerender({ channelId: "room-2", incomingTypers: undefined });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    expect(result.current.isAnyoneTyping).toBe(false);

    // Controlled timestamp-less entry also expires after one TTL despite rerenders.
    const controlled = [{ userId: "u4", userName: "Taylor" }];
    rerender({ channelId: "room-2", incomingTypers: controlled });
    expect(result.current.isAnyoneTyping).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
    });
    rerender({ channelId: "room-2", incomingTypers: [...controlled] });
    expect(result.current.isAnyoneTyping).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    expect(result.current.isAnyoneTyping).toBe(false);
  });

  it("resets stream state on subscription changes, ignores unrelated messages, and enforces backoff on flapping open/error", () => {
    vi.useFakeTimers();
    const sources: MockEventSource[] = [];
    let factoryFailCount = 0;

    const { result, rerender } = renderHook(
      ({ channels, enabled }: { channels: string[]; enabled: boolean }) =>
        usePresenceStream({
          url: "/api/presence/stream",
          channels,
          enabled,
          initialRetryMs: 100,
          maxRetryMs: 1_000,
          maxRetries: 2,
          eventSourceFactory: (url, init) => {
            if (factoryFailCount > 0) {
              factoryFailCount -= 1;
              throw new Error("init failed");
            }
            const src = new MockEventSource(url, init);
            sources.push(src);
            return src as unknown as EventSource;
          },
        }),
      { initialProps: { channels: ["room-1"], enabled: true } },
    );

    act(() => {
      sources[0]?.emit("open");
      sources[0]?.emit("presence", {
        members: [{ id: "1", name: "Alex", status: "online" }],
        presence: [{ id: "1", status: "online" }],
        count: 1,
      });
      // Unrelated keepalive message must NOT wipe valid snapshot.
      sources[0]?.emit("message", { type: "keepalive" });
    });
    expect(result.current.members).toHaveLength(1);
    expect(result.current.count).toBe(1);

    // Changing channels resets stale snapshot immediately.
    rerender({ channels: ["room-2"], enabled: true });
    expect(result.current.members).toHaveLength(0);
    expect(result.current.count).toBe(0);

    // Flapping open -> immediate error must respect exponential backoff and maxRetries (2).
    const startLen = sources.length;
    act(() => {
      sources[startLen - 1]?.emit("open");
      sources[startLen - 1]?.emit("error");
    });
    expect(result.current.status).toBe("reconnecting");
    expect(result.current.retryCount).toBe(1);

    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(sources.length).toBe(startLen + 1);
    act(() => {
      sources[startLen]?.emit("open");
      sources[startLen]?.emit("error");
    });
    expect(result.current.retryCount).toBe(2);

    // Second retry waits 200ms (exponential backoff).
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(sources.length).toBe(startLen + 1);
    act(() => {
      vi.advanceTimersByTime(50);
    });
    expect(sources.length).toBe(startLen + 2);
    act(() => {
      sources[startLen + 1]?.emit("open");
      sources[startLen + 1]?.emit("error");
    });
    expect(result.current.status).toBe("closed");

    // Disable and re-enable with a throwing factory recovers via retry.
    factoryFailCount = 1;
    rerender({ channels: ["room-2"], enabled: false });
    expect(result.current.status).toBe("idle");
    rerender({ channels: ["room-2"], enabled: true });
    expect(result.current.status).toBe("reconnecting");
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(sources.length).toBe(startLen + 3);
  });
});
