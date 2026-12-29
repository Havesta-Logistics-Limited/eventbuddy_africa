"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  type CheckinMode,
  type OfflineResult,
  type Roster,
  type SyncProblem,
  checkInOffline,
  clearProblems,
  downloadRoster,
  loadMode,
  loadProblems,
  loadQueue,
  loadRoster,
  saveMode,
  syncQueue,
} from "@/lib/offline-checkin";

const ROSTER_REFRESH_MS = 3 * 60 * 1000;
const SYNC_EVERY_MS = 20 * 1000;

/**
 * The kiosk's online/offline check-in state.
 *
 * Staff pick Online or Offline by hand. Online also falls back to Offline by
 * itself when the connection drops mid-scan (if a guest list is saved), and
 * goes back to Online once the server answers again. A choice staff made by
 * hand is never undone automatically.
 */
export function useOfflineCheckin(staffId: string | undefined) {
  const [mode, setModeState] = useState<CheckinMode>("online");
  // "auto": offline because the connection dropped, so it can switch back by itself
  const [auto, setAuto] = useState(false);
  const [roster, setRoster] = useState<Roster | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [rosterError, setRosterError] = useState<string | null>(null);
  const [queued, setQueued] = useState(0);
  const [problems, setProblems] = useState<SyncProblem[]>([]);
  const [lastUpload, setLastUpload] = useState<{ at: string; count: number } | null>(null);
  // timers and browser events read the current mode without re-subscribing
  const modeRef = useRef(mode);
  const autoRef = useRef(auto);
  useEffect(() => {
    modeRef.current = mode;
    autoRef.current = auto;
  }, [mode, auto]);

  const refreshCounts = useCallback(() => {
    if (!staffId) return;
    setQueued(loadQueue(staffId).length);
    setProblems(loadProblems(staffId));
  }, [staffId]);

  const fetchRoster = useCallback(async (): Promise<Roster | null> => {
    if (!staffId) return null;
    setDownloading(true);
    try {
      const r = await downloadRoster(staffId);
      setRoster(r);
      setRosterError(null);
      return r;
    } catch (e) {
      setRosterError(e instanceof Error ? e.message : "Couldn't download the guest list.");
      return null;
    } finally {
      setDownloading(false);
    }
  }, [staffId]);

  const upload = useCallback(async () => {
    if (!staffId) return false;
    const out = await syncQueue(staffId);
    if (out.uploaded > 0) setLastUpload({ at: new Date().toISOString(), count: out.uploaded });
    refreshCounts();
    return out.reachedServer;
  }, [staffId, refreshCounts]);

  // The server answers again: upload, and leave an automatic offline.
  const backOnline = useCallback(async () => {
    const reached = (await upload()) || (await fetchRoster()) !== null;
    if (reached && modeRef.current === "offline" && autoRef.current) {
      setModeState("online");
      setAuto(false);
      if (staffId) saveMode(staffId, "online");
    }
  }, [upload, fetchRoster, staffId]);

  // first load: what this device already has, then a fresh list if online
  useEffect(() => {
    if (!staffId) return;
    const saved = loadMode(staffId);
    const r = loadRoster(staffId);
    /* eslint-disable react-hooks/set-state-in-effect -- browser storage is only readable after mount */
    setRoster(r);
    setModeState(saved === "offline" && r ? "offline" : "online");
    refreshCounts();
    /* eslint-enable react-hooks/set-state-in-effect */
    if (saved !== "offline") void fetchRoster();
    void upload();
  }, [staffId, fetchRoster, upload, refreshCounts]);

  // keep the list fresh while online; keep trying to upload; probe while auto-offline
  useEffect(() => {
    if (!staffId) return;
    const sync = setInterval(() => {
      if (modeRef.current === "offline" && autoRef.current) void backOnline();
      else if (loadQueue(staffId).length) void upload();
    }, SYNC_EVERY_MS);
    const refresh = setInterval(() => {
      if (modeRef.current === "online") void fetchRoster();
    }, ROSTER_REFRESH_MS);
    return () => {
      clearInterval(sync);
      clearInterval(refresh);
    };
  }, [staffId, upload, fetchRoster, backOnline]);

  // the browser's own signal: helpful, though venue WiFi with no internet still says "online"
  useEffect(() => {
    if (!staffId) return;
    const onOnline = () => void backOnline();
    const onOffline = () => {
      if (modeRef.current === "online" && loadRoster(staffId)) {
        setModeState("offline");
        setAuto(true);
      }
    };
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, [staffId, backOnline]);

  /** Staff flip the switch. Offline needs a saved guest list: one is
   *  downloaded first if there isn't one. Returns an error message, or null. */
  const chooseMode = useCallback(
    async (next: CheckinMode): Promise<string | null> => {
      if (!staffId) return null;
      if (next === "offline") {
        let r = roster ?? loadRoster(staffId);
        if (!r) r = await fetchRoster();
        if (!r) return "Offline check-in needs the guest list on this device first, and downloading it needs signal. Connect once, then switch.";
        setRoster(r);
      }
      setModeState(next);
      setAuto(false);
      saveMode(staffId, next);
      if (next === "online") {
        void upload();
        void fetchRoster();
      }
      return null;
    },
    [staffId, roster, fetchRoster, upload]
  );

  /** A live scan couldn't reach the server: switch to offline if we can. */
  const fallBackToOffline = useCallback((): boolean => {
    if (!staffId) return false;
    const r = roster ?? loadRoster(staffId);
    if (!r) return false;
    setRoster(r);
    setModeState("offline");
    setAuto(true);
    return true;
  }, [staffId, roster]);

  const checkIn = useCallback(
    (code: string): OfflineResult => {
      const r = roster ?? (staffId ? loadRoster(staffId) : null);
      if (!staffId || !r) return { kind: "error", message: "No guest list on this device. Switch to Online to check in." };
      const out = checkInOffline(staffId, r, code);
      refreshCounts();
      return out;
    },
    [staffId, roster, refreshCounts]
  );

  const dismissProblems = useCallback(() => {
    if (!staffId) return;
    clearProblems(staffId);
    setProblems([]);
  }, [staffId]);

  return {
    mode,
    auto,
    roster,
    downloading,
    rosterError,
    queued,
    problems,
    lastUpload,
    chooseMode,
    fallBackToOffline,
    checkIn,
    refreshRoster: fetchRoster,
    uploadNow: upload,
    dismissProblems,
  };
}
