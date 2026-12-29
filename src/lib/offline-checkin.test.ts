import { beforeEach, describe, expect, it, vi } from "vitest";
import { type Roster, checkInOffline, clearRoster, loadQueue, loadProblems, syncQueue } from "./offline-checkin";

// node test env: a tiny localStorage
const store = new Map<string, string>();
vi.stubGlobal("window", {
  localStorage: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  },
});

const STAFF = "staff-1";
const roster: Roster = {
  eventId: "e1",
  eventName: "Test",
  window: { date: "2026-12-01" },
  captureOverride: null,
  fetchedAt: "2026-12-01T10:00:00.000Z",
  guests: [
    { r: "AAAA-1111", n: "Ada", s: "registered", t: "VIP", c: null },
    { r: "BBBB-2222", n: "Bayo", s: "checked_in", t: null, c: "2026-12-01T09:00:00.000Z" },
    { r: "CCCC-3333", n: "Chi", s: "cancelled", t: null, c: null },
    { r: "DDDD-4444", n: "Dami", s: "waitlisted", t: null, c: null },
  ],
};

beforeEach(() => {
  store.clear();
  vi.unstubAllGlobals();
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    },
  });
});

describe("checkInOffline", () => {
  it("checks in a registered guest once, case-insensitively, and queues it", () => {
    expect(checkInOffline(STAFF, roster, " aaaa-1111 ")).toMatchObject({ kind: "success", name: "Ada", ticket: "VIP" });
    expect(loadQueue(STAFF)).toHaveLength(1);
    expect(checkInOffline(STAFF, roster, "AAAA-1111")).toMatchObject({ kind: "already", name: "Ada" });
    expect(loadQueue(STAFF)).toHaveLength(1);
  });

  it("reports already-checked-in, cancelled, waitlisted and unknown tickets without queuing", () => {
    expect(checkInOffline(STAFF, roster, "BBBB-2222")).toMatchObject({ kind: "already", at: "2026-12-01T09:00:00.000Z" });
    expect(checkInOffline(STAFF, roster, "CCCC-3333").kind).toBe("error");
    expect(checkInOffline(STAFF, roster, "DDDD-4444").kind).toBe("error");
    expect(checkInOffline(STAFF, roster, "ZZZZ-9999").kind).toBe("error");
    expect(loadQueue(STAFF)).toHaveLength(0);
  });

  it("keeps queued check-ins when the guest list is cleared on sign-out", () => {
    checkInOffline(STAFF, roster, "AAAA-1111");
    clearRoster(STAFF);
    expect(loadQueue(STAFF)).toHaveLength(1);
  });
});

describe("syncQueue", () => {
  it("keeps everything queued when there's no connection", async () => {
    checkInOffline(STAFF, roster, "AAAA-1111");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("NetworkError")));
    const out = await syncQueue(STAFF);
    expect(out).toEqual({ uploaded: 0, problems: [], reachedServer: false });
    expect(loadQueue(STAFF)).toHaveLength(1);
  });

  it("removes answered items and keeps problems for staff to see", async () => {
    checkInOffline(STAFF, roster, "AAAA-1111");
    const queue = JSON.parse(store.get(`eventbuddy:checkin-queue:v1:${STAFF}`)!);
    queue.push({ referenceId: "EEEE-5555", checkedInAt: new Date().toISOString(), name: "Eze", ticket: null });
    store.set(`eventbuddy:checkin-queue:v1:${STAFF}`, JSON.stringify(queue));
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        status: 200,
        json: async () => ({
          results: [
            { referenceId: "AAAA-1111", outcome: "ok" },
            { referenceId: "EEEE-5555", outcome: "duplicate", fullName: "Eze", checkedInAt: "2026-12-01T10:05:00.000Z" },
          ],
        }),
      })
    );
    const out = await syncQueue(STAFF);
    expect(out.uploaded).toBe(1);
    expect(out.problems).toHaveLength(1);
    expect(loadQueue(STAFF)).toHaveLength(0);
    expect(loadProblems(STAFF)[0]).toMatchObject({ referenceId: "EEEE-5555", outcome: "duplicate" });
  });

  it("keeps items the server didn't answer for (partial failure)", async () => {
    checkInOffline(STAFF, roster, "AAAA-1111");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ status: 503, json: async () => ({ error: "x", results: [] }) }));
    await syncQueue(STAFF);
    expect(loadQueue(STAFF)).toHaveLength(1);
  });
});
