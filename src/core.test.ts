import { describe, expect, it, vi } from "vitest";

import {
  PRESENCE_AWAY_WINDOW_MS,
  PRESENCE_ONLINE_WINDOW_MS,
  buildPresenceStreamUrl,
  createTypingBroadcaster,
  derivePresenceStatus,
  formatTypingIndicatorText,
  mergePresenceSnapshot,
  pruneExpiredTypers,
  resolveMemberAvatarUrl,
} from "./core";

describe("@kitze/presence-react/core", () => {
  it("derives online, away, and offline presence statuses across windows", () => {
    const now = new Date("2026-12-06T10:00:00.000Z");

    expect(
      derivePresenceStatus(
        { lastSeenAt: new Date(now.getTime() - 10_000) },
        { now },
      ),
    ).toBe("online");

    expect(
      derivePresenceStatus(
        { lastSeenAt: new Date(now.getTime() - 10_000), forcedAway: true },
        { now },
      ),
    ).toBe("away");

    expect(
      derivePresenceStatus(
        { lastSeenAt: new Date(now.getTime() - PRESENCE_ONLINE_WINDOW_MS - 1_000) },
        { now },
      ),
    ).toBe("away");

    expect(
      derivePresenceStatus(
        {
          lastSeenAt: new Date(
            now.getTime() - PRESENCE_ONLINE_WINDOW_MS - PRESENCE_AWAY_WINDOW_MS - 1,
          ),
        },
        { now },
      ),
    ).toBe("offline");
  });

  it("merges and stabilizes presence snapshots without unnecessary references", () => {
    const first = mergePresenceSnapshot(
      [],
      [
        { id: "2", name: "Sam", status: "online" },
        { id: "1", name: "Alex", status: "online" },
      ],
    );
    expect(first.map((m) => m.name)).toEqual(["Alex", "Sam"]);

    const identical = mergePresenceSnapshot(first, [
      { id: "1", name: "Alex", status: "online" },
      { id: "2", name: "Sam", status: "online" },
    ]);
    expect(identical).toBe(first);

    const changed = mergePresenceSnapshot(first, [
      { id: "1", name: "Alex", status: "away" },
      { id: "2", name: "Sam", status: "online" },
    ]);
    expect(changed).not.toBe(first);
    expect(changed[0]?.status).toBe("away");
  });

  it("prunes expired typers, deduplicates, excludes self, and formats text", () => {
    const now = 100_000;
    const pruned = pruneExpiredTypers(
      [
        { userId: "u1", userName: "Alex", expiresAt: now + 5_000 },
        { userId: "u1", userName: "Alex", expiresAt: now + 2_000 },
        { userId: "u2", userName: "Sam", typingAt: now - 2_000 },
        { userId: "u3", userName: "Expired", expiresAt: now - 1 },
        { userId: "me", userName: "Me", expiresAt: now + 5_000 },
      ],
      { now, ttlMs: 7_000, excludeUserIds: ["me"] },
    );

    expect(pruned.map((t) => t.userId)).toEqual(["u1", "u2"]);
    expect(formatTypingIndicatorText([])).toBe("");
    expect(formatTypingIndicatorText([{ userId: "1", userName: "Alex" }])).toBe(
      "Alex is typing...",
    );
    expect(
      formatTypingIndicatorText([
        { userId: "1", userName: "Alex" },
        { userId: "2", userName: "Sam" },
      ]),
    ).toBe("Alex and Sam are typing...");
    expect(
      formatTypingIndicatorText([
        { userId: "1", userName: "Alex" },
        { userId: "2", userName: "Sam" },
        { userId: "3", userName: "Taylor" },
      ]),
    ).toBe("Alex, Sam, and Taylor are typing...");
    expect(
      formatTypingIndicatorText([
        { userId: "1", userName: "Alex" },
        { userId: "2", userName: "Sam" },
        { userId: "3", userName: "Taylor" },
        { userId: "4", userName: "Jordan" },
      ]),
    ).toBe("Alex, Sam, and 2 others are typing...");
  });

  it("builds laravel-go-presence SSE stream URLs and resolves avatars", () => {
    expect(
      buildPresenceStreamUrl("/api/presence/stream", {
        channels: ["dm-1", "room-2"],
        channelOnly: true,
        exclude: ["u9", "u10"],
      }),
    ).toBe(
      "/api/presence/stream?channel=dm-1&channel=room-2&channelOnly=true&exclude=u9%2Cu10",
    );

    expect(
      resolveMemberAvatarUrl({
        avatarImageUrl: null,
        image: "https://cdn.example.com/a.png",
        gravatarUrl: "https://gravatar.com/a",
      }),
    ).toBe("https://cdn.example.com/a.png");
  });

  it("throttles and auto-stops typing broadcasts in order", async () => {
    vi.useFakeTimers();
    const events: boolean[] = [];
    const broadcaster = createTypingBroadcaster(
      (typing) => {
        events.push(typing);
      },
      { throttleMs: 4_000, idleStopMs: 2_500 },
    );

    broadcaster.update(true);
    broadcaster.update(true);
    await vi.advanceTimersByTimeAsync(1_000);
    broadcaster.update(true);
    expect(events).toEqual([true]);

    await vi.advanceTimersByTimeAsync(2_600);
    expect(events).toEqual([true, false]);

    vi.useRealTimers();
  });

  it("detects changes to lastSeenAt, meta, and custom fields while preserving frozen readonly refs", () => {
    interface ExtendedMember {
      id: string;
      name: string;
      lastSeenAt?: number;
      meta?: Record<string, unknown>;
      role?: string;
    }
    const meta1 = { plan: "pro" };
    const frozen = Object.freeze([
      { id: "1", name: "Alex", lastSeenAt: 1000, meta: meta1, role: "admin" },
    ]) as readonly ExtendedMember[];

    const same = mergePresenceSnapshot(frozen, [
      { id: "1", name: "Alex", lastSeenAt: 1000, meta: meta1, role: "admin" },
    ]);
    expect(same).toBe(frozen);

    const updatedSeen = mergePresenceSnapshot(frozen, [
      { id: "1", name: "Alex", lastSeenAt: 2000, meta: meta1, role: "admin" },
    ]);
    expect(updatedSeen).not.toBe(frozen);
    expect(updatedSeen[0]?.lastSeenAt).toBe(2000);

    const updatedRole = mergePresenceSnapshot(frozen, [
      { id: "1", name: "Alex", lastSeenAt: 1000, meta: meta1, role: "member" },
    ]);
    expect(updatedRole).not.toBe(frozen);
    expect(updatedRole[0]?.role).toBe("member");
  });

  it("places query parameters before URL fragments in buildPresenceStreamUrl", () => {
    expect(
      buildPresenceStreamUrl("/stream#section", { channels: ["room-1"] }),
    ).toBe("/stream?channel=room-1#section");
    expect(
      buildPresenceStreamUrl("https://example.com/stream?foo=1#top", {
        channels: ["room-1"],
        channelOnly: true,
      }),
    ).toBe("https://example.com/stream?foo=1&channel=room-1&channelOnly=true#top");
  });

  it("respects maxNames for two-person typing indicators and normalizes invalid limits", () => {
    const two = [
      { userId: "1", userName: "Alex" },
      { userId: "2", userName: "Sam" },
    ];
    expect(formatTypingIndicatorText(two, { maxNames: 1 })).toBe(
      "Alex, and 1 other are typing...",
    );
    expect(formatTypingIndicatorText(two, { maxNames: 0 })).toBe(
      "Alex, and 1 other are typing...",
    );
    expect(formatTypingIndicatorText(two, { maxNames: 1.9 })).toBe(
      "Alex, and 1 other are typing...",
    );
  });

  it("coalesces updates and recovers from a stalled sender in createTypingBroadcaster", async () => {
    vi.useFakeTimers();
    const sent: boolean[] = [];
    let callCount = 0;

    const broadcaster = createTypingBroadcaster(
      (typing, ctx) => {
        callCount += 1;
        sent.push(typing);
        if (callCount === 1) {
          return new Promise<void>((resolve) => {
            ctx?.signal.addEventListener("abort", () => resolve());
          });
        }
        return Promise.resolve();
      },
      { throttleMs: 1_000, idleStopMs: 2_000, requestTimeoutMs: 500 },
    );

    broadcaster.update(true);
    expect(sent).toEqual([true]);

    // Multiple renewals while stalled coalesce; stop() aborts the stalled start and sends false.
    broadcaster.stop();
    await vi.advanceTimersByTimeAsync(10);
    expect(sent).toEqual([true, false]);

    vi.useRealTimers();
  });
});
