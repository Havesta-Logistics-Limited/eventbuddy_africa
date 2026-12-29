"use client";

import type { CaptureWindow } from "./capture-window";

/**
 * Offline check-in, on the staff device.
 *
 * Before doors open the device saves the event's guest list (/api/checkin/roster).
 * With no signal, a scan is checked against that list and the check-in is kept
 * in a queue on the device, which uploads by itself once there's signal again
 * (/api/checkin/sync).
 *
 * Kept in localStorage, per staff session: a guest list is a few dozen bytes a
 * guest, so even a 20,000-guest event fits, and it survives a reload or a
 * locked phone. Every read and write is guarded: blocked storage means offline
 * check-in can't be used, never that the page breaks.
 *
 * The one thing offline can't know: two offline devices can't see each other,
 * so the same ticket can get in at two doors. The upload reports it.
 */

export type RosterGuest = {
  /** reference code, upper case */
  r: string;
  /** full name */
  n: string;
  /** registration status when the list was saved */
  s: string;
  /** ticket category */
  t: string | null;
  /** checked in at, when the list was saved */
  c: string | null;
};

export type Roster = {
  eventId: string;
  eventName: string;
  window: CaptureWindow;
  timezone?: string;
  captureOverride: "open" | "closed" | null;
  fetchedAt: string;
  guests: RosterGuest[];
};

export type QueuedCheckin = { referenceId: string; checkedInAt: string; name: string; ticket: string | null };

export type SyncProblem = {
  referenceId: string;
  outcome: "duplicate" | "rejected" | "not_found";
  fullName?: string;
  message?: string;
  checkedInAt?: string | null;
};

export type CheckinMode = "online" | "offline";

const key = (kind: string, staffId: string) => `eventbuddy:checkin-${kind}:v1:${staffId}`;

function read<T>(k: string): T | null {
  try {
    const raw = window.localStorage.getItem(k);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function write(k: string, value: unknown): boolean {
  try {
    if (value === null) window.localStorage.removeItem(k);
    else window.localStorage.setItem(k, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

// ---- guest list -------------------------------------------------------------

export function loadRoster(staffId: string): Roster | null {
  return read<Roster>(key("roster", staffId));
}

/** Downloads and saves the guest list. Throws when there's no connection. */
export async function downloadRoster(staffId: string): Promise<Roster> {
  const res = await fetch("/api/checkin/roster", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ staffId }),
    cache: "no-store",
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.guests) throw new Error(json?.error || "Couldn't download the guest list.");
  const roster = json as Roster;
  if (!write(key("roster", staffId), roster)) throw new Error("This browser won't save the guest list (private mode or storage full).");
  return roster;
}

/** Removes the saved guest list (names on a shared phone), on sign-out.
 *  Check-ins still waiting to upload are kept: losing them would be worse. */
export function clearRoster(staffId: string): void {
  write(key("roster", staffId), null);
  write(key("mode", staffId), null);
}

// ---- mode -------------------------------------------------------------------

export function loadMode(staffId: string): CheckinMode {
  return read<CheckinMode>(key("mode", staffId)) === "offline" ? "offline" : "online";
}

export function saveMode(staffId: string, mode: CheckinMode): void {
  write(key("mode", staffId), mode);
}

// ---- queue ------------------------------------------------------------------

export function loadQueue(staffId: string): QueuedCheckin[] {
  return read<QueuedCheckin[]>(key("queue", staffId)) ?? [];
}

function saveQueue(staffId: string, queue: QueuedCheckin[]): boolean {
  return write(key("queue", staffId), queue.length ? queue : null);
}

export function loadProblems(staffId: string): SyncProblem[] {
  return read<SyncProblem[]>(key("problems", staffId)) ?? [];
}

export function clearProblems(staffId: string): void {
  write(key("problems", staffId), null);
}

// ---- checking in offline ------------------------------------------------------

export type OfflineResult =
  | { kind: "success"; name: string; ticket: string | null }
  | { kind: "already"; name: string; ticket: string | null; at: string | null }
  | { kind: "error"; name?: string; ticket?: string | null; message: string };

/** Checks a ticket against the saved guest list and, if it may go in, queues
 *  the check-in. The caller handles the event-hasn't-started prompt first. */
export function checkInOffline(staffId: string, roster: Roster, code: string): OfflineResult {
  const ref = code.trim().toUpperCase();
  const guest = roster.guests.find((g) => g.r === ref);
  if (!guest) {
    return { kind: "error", message: "Not on the saved guest list. They may have registered after it was downloaded: check again once you're online." };
  }
  if (guest.s === "cancelled" || guest.s === "declined") {
    return { kind: "error", name: guest.n, ticket: guest.t, message: `This ticket for ${guest.n} was cancelled or refunded.` };
  }
  if (guest.s === "pending" || guest.s === "waitlisted") {
    return { kind: "error", name: guest.n, ticket: guest.t, message: `${guest.n} is ${guest.s === "pending" ? "still waiting for approval" : "on the waitlist"}, not registered.` };
  }
  const queue = loadQueue(staffId);
  const queued = queue.find((q) => q.referenceId === ref);
  if (queued) return { kind: "already", name: guest.n, ticket: guest.t, at: queued.checkedInAt };
  if (guest.s === "checked_in") return { kind: "already", name: guest.n, ticket: guest.t, at: guest.c };

  if (!saveQueue(staffId, [...queue, { referenceId: ref, checkedInAt: new Date().toISOString(), name: guest.n, ticket: guest.t }])) {
    return { kind: "error", name: guest.n, ticket: guest.t, message: "Couldn't save this check-in on the device (storage full or blocked)." };
  }
  return { kind: "success", name: guest.n, ticket: guest.t };
}

// ---- upload -----------------------------------------------------------------

let syncing: Promise<SyncOutcome> | null = null;

export type SyncOutcome = { uploaded: number; problems: SyncProblem[]; reachedServer: boolean };

/** Uploads queued check-ins. Anything the server didn't answer for stays
 *  queued; problems (a ticket used twice, cancelled since) are kept for staff
 *  to see. Never throws. */
export function syncQueue(staffId: string): Promise<SyncOutcome> {
  if (syncing) return syncing;
  syncing = (async (): Promise<SyncOutcome> => {
    const batch = loadQueue(staffId).slice(0, 500);
    if (batch.length === 0) return { uploaded: 0, problems: [], reachedServer: false };
    let json: { results?: { referenceId: string; outcome: string; fullName?: string; message?: string; checkedInAt?: string | null }[] } | null = null;
    try {
      const res = await fetch("/api/checkin/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ staffId, items: batch.map(({ referenceId, checkedInAt }) => ({ referenceId, checkedInAt })) }),
        cache: "no-store",
      });
      json = await res.json().catch(() => null);
      // a session that no longer exists will never sync: keep the queue so
      // nothing is lost, and stop retrying until staff sign in again
      if (!json?.results) return { uploaded: 0, problems: [], reachedServer: res.status < 500 };
    } catch {
      return { uploaded: 0, problems: [], reachedServer: false };
    }

    const answered = new Set(json.results.map((r) => r.referenceId));
    const problems: SyncProblem[] = json.results
      .filter((r) => r.outcome !== "ok")
      .map((r) => ({ referenceId: r.referenceId, outcome: r.outcome as SyncProblem["outcome"], fullName: r.fullName, message: r.message, checkedInAt: r.checkedInAt }));

    // re-read: more may have been queued while this was uploading
    saveQueue(staffId, loadQueue(staffId).filter((q) => !answered.has(q.referenceId)));
    if (problems.length) write(key("problems", staffId), [...loadProblems(staffId), ...problems]);
    return { uploaded: json.results.length - problems.length, problems, reachedServer: true };
  })().finally(() => {
    syncing = null;
  });
  return syncing;
}
