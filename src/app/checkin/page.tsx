"use client";

import { useEffect, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, Clock3, Lock, ScanLine, Users, CalendarClock, X, UserPlus, Wifi, WifiOff, RefreshCw, UploadCloud } from "lucide-react";
import { Shell } from "@/components/shell";
import { useRequireRole } from "@/lib/auth";
import { useEvents } from "@/lib/store";
import { Role } from "@/lib/types";
import { getCaptureGate, windowFromEvent } from "@/lib/capture-window";
import { formatDate, formatTime } from "@/lib/utils";
import { FastScanStage, type ScanFlash, TicketTag } from "@/components/fast-scan-stage";
import { KioskRegister } from "@/components/kiosk-register";
import { playScanFeedback, unlockScanAudio } from "@/lib/scan-feedback";
import { AuthLoading } from "@/components/auth-loading";
import { useOfflineCheckin } from "@/hooks/useOfflineCheckin";

const STAFF_ONLY: Role[] = ["staff"];

type Result = { kind: "success" | "already" | "error"; name?: string; ticket?: string | null; message: string };

// Big, solid result states: read at arm's length at a bright venue door.
const RESULT: Record<Result["kind"], { icon: React.ReactNode; title: string }> = {
  success: { icon: <CheckCircle2 size={34} strokeWidth={2.4} />, title: "Checked in" },
  already: { icon: <Clock3 size={34} strokeWidth={2.4} />, title: "Already checked in" },
  error: { icon: <AlertCircle size={34} strokeWidth={2.4} />, title: "Can't check in" },
};

export default function CheckinPage() {
  const session = useRequireRole(STAFF_ONLY);
  const [referenceId, setReferenceId] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const [sessionCount, setSessionCount] = useState(0);
  // Kiosk: scan tickets at the door, or register free walk-ups (checked in at once)
  const [mode, setMode] = useState<"scan" | "register">("scan");
  const [flash, setFlash] = useState<ScanFlash | null>(null);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Every outcome gets its own sound, vibration and full-frame colour over the
  // camera (green / amber / red), as well as the banner above it.
  function announce(r: Result) {
    setResult(r);
    playScanFeedback(r.kind);
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    setFlash({ key: Date.now(), outcome: r.kind, title: RESULT[r.kind].title, name: r.name, ticket: r.ticket, message: r.message });
    flashTimerRef.current = setTimeout(() => setFlash(null), 2600);
  }
  const submittingRef = useRef(false);
  const offline = useOfflineCheckin(session?.id);
  const [modeError, setModeError] = useState<string | null>(null);
  const [, forceTick] = useState(0); // re-render so the locked screen unlocks itself, no manual refresh

  const events = useEvents();
  const event = session?.eventId ? events.find((e) => e.id === session.eventId) : null;
  const captureWindow = event ? windowFromEvent(event) : null;
  const gate = captureWindow ? getCaptureGate(captureWindow, event?.timezone, event?.captureOverride) : null;

  useEffect(() => {
    if (!gate || gate.open) return;
    const id = setInterval(() => forceTick((t) => t + 1), 30_000);
    return () => clearInterval(id);
  }, [gate?.open]);

  // Early check-in: before the event's start time the server holds the scan
  // and asks. Staff can check that person in anyway, skip, or stop being asked
  // for the rest of this session (the event's times never change).
  const [earlyPrompt, setEarlyPrompt] = useState<{ code: string; name: string; opensAt: string } | null>(null);
  const [skipEarlyAsk, setSkipEarlyAsk] = useState(false);
  const skipEarlyAskRef = useRef(false);
  const [earlyNoteClosed, setEarlyNoteClosed] = useState(false);
  // Per event, per device: closing the notice keeps it closed across refreshes
  // (localStorage); "check everyone in early" lasts for this tab (sessionStorage).
  const noteKey = `eventbuddy:early-note-closed:${event?.id ?? ""}`;
  const skipKey = `eventbuddy:early-skip-ask:${event?.id ?? ""}`;
  useEffect(() => {
    if (!event?.id) return;
    try {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- browser storage is only readable after mount
      setEarlyNoteClosed(window.localStorage.getItem(noteKey) === "1");
      const skip = window.sessionStorage.getItem(skipKey) === "1";
      setSkipEarlyAsk(skip);
      skipEarlyAskRef.current = skip;
    } catch {
      /* storage blocked: defaults apply */
    }
  }, [event?.id, noteKey, skipKey]);
  const earlyDoneRef = useRef<(() => void) | null>(null);

  function finishEarly() {
    setEarlyPrompt(null);
    setFlash(null);
    earlyDoneRef.current?.();
    earlyDoneRef.current = null;
  }

  async function confirmEarly(code: string) {
    finishEarly();
    await checkIn(code, true);
  }

  function askEarly(code: string, name: string, opensAt: string, ticket?: string | null): Promise<void> {
    playScanFeedback("early");
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    const opens = new Date(opensAt).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
    setEarlyPrompt({ code, name, opensAt });
    setFlash({
      key: Date.now(),
      outcome: "early",
      title: "Event hasn't started",
      name,
      ticket,
      message: `The event starts ${opens}.`,
      actions: {
        primary: { label: "Check in anyway", onClick: () => void confirmEarly(code) },
        secondary: { label: "Not yet", onClick: finishEarly },
      },
    });
    // the camera stays paused until staff decide
    return new Promise((resolve) => {
      earlyDoneRef.current = resolve;
    });
  }

  // Offline: the ticket is checked against the guest list saved on this device
  // and the check-in waits on the device until there's signal.
  async function checkInFromSavedList(code: string, allowEarly: boolean): Promise<void> {
    const ref = code.trim().toUpperCase();
    const roster = offline.roster;
    if (roster) {
      const g = getCaptureGate(roster.window, roster.timezone, roster.captureOverride);
      if (!g.open && g.reason !== "not_started") {
        announce({ kind: "error", message: g.reason === "manually_closed" ? "Check-in for this event was closed by the organizer." : "Check-in for this event has ended." });
        return;
      }
      if (!g.open && !(allowEarly || skipEarlyAskRef.current)) {
        const guest = roster.guests.find((x) => x.r === ref);
        if (guest && guest.s === "registered") {
          setReferenceId("");
          await askEarly(ref, guest.n, g.opensAt.toISOString(), guest.t);
          return;
        }
      }
    }
    const out = offline.checkIn(ref);
    if (out.kind === "success") {
      announce({ kind: "success", name: out.name, ticket: out.ticket, message: "Checked in offline · uploads when you're back online" });
      setSessionCount((c) => c + 1);
      setReferenceId("");
    } else if (out.kind === "already") {
      announce({ kind: "already", name: out.name, ticket: out.ticket, message: out.at ? `Already checked in at ${new Date(out.at).toLocaleTimeString()}` : "Already checked in" });
      setReferenceId("");
    } else {
      announce({ kind: "error", name: out.name, ticket: out.ticket, message: out.message });
    }
  }

  async function checkIn(code: string, allowEarly = false): Promise<void> {
    if (!session || submittingRef.current || !code.trim()) return;
    if (offline.mode === "offline") {
      await checkInFromSavedList(code, allowEarly);
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    setResult(null);
    let early: { name: string; opensAt: string; ticket?: string | null } | null = null;
    let unreachable = false;
    try {
      const res = await fetch("/api/checkin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ staffId: session.id, referenceId: code.trim(), allowEarly: allowEarly || skipEarlyAskRef.current }),
      });
      // not our JSON (a gateway or host error page): treat it like no signal
      const json = await res.json().catch(() => null);
      if (!json) throw new Error("unreachable");
      if (json.early) {
        // handled after the request settles (below), so the prompt can wait for staff
        early = { name: json.registration.fullName, opensAt: json.opensAt, ticket: json.registration.ticketType };
      } else if (!res.ok) {
        announce({ kind: "error", message: json.error || "Couldn't check this attendee in." });
      } else if (json.alreadyCheckedIn) {
        announce({
          kind: "already",
          name: json.registration.fullName,
          ticket: json.registration.ticketType,
          message: `Already checked in at ${new Date(json.registration.checkedInAt).toLocaleTimeString()}`,
        });
      } else {
        announce({ kind: "success", name: json.registration.fullName, ticket: json.registration.ticketType, message: allowEarly || skipEarlyAskRef.current ? "Checked in early" : "Checked in successfully" });
        setSessionCount((c) => c + 1);
      }
      // keep a mistyped code in the box so it can be corrected
      if (res.ok) setReferenceId("");
    } catch {
      // no signal: carry on from the saved guest list if this device has one
      if (offline.fallBackToOffline()) unreachable = true;
      else announce({ kind: "error", message: "Couldn't reach the server, and there's no guest list saved on this device for offline check-in. Check your connection and try again." });
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
    if (unreachable) {
      await checkInFromSavedList(code, allowEarly);
      return;
    }
    if (early) {
      setReferenceId("");
      await askEarly(code.trim(), early.name, early.opensAt, early.ticket);
    }
  }

  function handleManualSubmit(e: React.FormEvent) {
    e.preventDefault();
    unlockScanAudio();
    checkIn(referenceId);
  }

  if (!session) return <AuthLoading />;

  // Before the start the page stays usable (early check-in, see above); only a
  // finished or organizer-closed check-in locks it.
  if (event && gate && !gate.open && gate.reason !== "not_started") {
    return (
      <Shell>
        <div className="min-h-screen flex items-center justify-center p-6">
          <div className="text-center max-w-sm">
            <div className="w-20 h-20 rounded-full bg-amber-500/15 flex items-center justify-center mx-auto mb-5">
              <Lock size={32} className="text-amber-400" />
            </div>
            <h2 className="font-display text-2xl text-fg mb-2">
              {gate.reason === "manually_closed" ? "Check-in is closed" : "Check-in has ended"}
            </h2>
            <p className="text-muted">
              {gate.reason === "manually_closed"
                ? `Check-in for ${event.name} has been closed by the event organizer.`
                : `Check-in for ${event.name} closed ${formatDate(captureWindow!.endDate || captureWindow!.date)}${captureWindow!.endTime ? ` at ${formatTime(captureWindow!.endTime)}` : ""}.`}
            </p>
            {gate.reason === "manually_closed" && <p className="text-subtle text-sm mt-4">This page unlocks automatically if the organizer reopens it.</p>}
          </div>
        </div>
      </Shell>
    );
  }

  return (
    <Shell>
      <div className="eb-staff p-4 sm:p-8 max-w-6xl mx-auto">
        <div className="flex items-start justify-between gap-4 mb-5">
          <div>
            <h1 className="eb-app-title flex items-center gap-2.5">
              <ScanLine size={26} className="text-[var(--pt-a)]" aria-hidden="true" />
              Kiosk
            </h1>
            <p className="eb-app-sub">Scan tickets at the door, or register walk-ups and let them straight in.</p>
          </div>
          <div className="eb-staff-count" aria-live="polite">
            <Users size={15} aria-hidden="true" />
            <span>
              <b>{sessionCount}</b> checked in
            </span>
          </div>
        </div>

        {event && gate && !gate.open && gate.reason === "not_started" && !earlyNoteClosed && (
          <div className="eb-early-note" role="note">
            <CalendarClock size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <p className="font-semibold text-amber-100">
                {event.name} hasn&apos;t started yet. It starts {formatDate(captureWindow!.date)}
                {captureWindow!.startTime ? ` at ${formatTime(captureWindow!.startTime)}` : ""}.
              </p>
              <p className="mt-0.5">Check-in is open for early arrivals: each scan asks you to confirm.</p>
              <label className="mt-2 flex cursor-pointer items-center gap-2 text-amber-100">
                <input
                  type="checkbox"
                  className="h-4 w-4"
                  checked={skipEarlyAsk}
                  onChange={(e) => {
                    setSkipEarlyAsk(e.target.checked);
                    skipEarlyAskRef.current = e.target.checked;
                    try {
                      window.sessionStorage.setItem(skipKey, e.target.checked ? "1" : "0");
                    } catch {
                      /* storage blocked: still applies until refresh */
                    }
                  }}
                />
                Check everyone in early without asking (this session only)
              </label>
            </div>
            <button
              type="button"
              className="eb-early-note-close"
              aria-label="Close this notice"
              onClick={() => {
                setEarlyNoteClosed(true);
                try {
                  window.localStorage.setItem(noteKey, "1");
                } catch {
                  /* storage blocked: stays closed until refresh */
                }
              }}
            >
              <X size={16} />
            </button>
          </div>
        )}

        <ConnectionPanel
          offline={offline}
          error={modeError}
          onChoose={async (m) => {
            setModeError(await offline.chooseMode(m));
          }}
        />

        <div className="eb-seg mb-4" role="tablist" aria-label="Kiosk mode">
          <button type="button" role="tab" aria-selected={mode === "scan"} aria-pressed={mode === "scan"} onClick={() => setMode("scan")}>
            <ScanLine size={15} aria-hidden="true" /> Scan tickets
          </button>
          <button type="button" role="tab" aria-selected={mode === "register"} aria-pressed={mode === "register"} onClick={() => setMode("register")}>
            <UserPlus size={15} aria-hidden="true" /> Register walk-up
          </button>
        </div>

        {mode === "scan" ? (
          <div className="mb-4">
            <FastScanStage onScan={checkIn} flash={flash} />
          </div>
        ) : offline.mode === "offline" ? (
          <div className="eb-card p-5 mb-4 max-w-2xl text-muted">
            Registering walk-ups needs a connection: their ticket is created on the server. Switch to Online to register someone.
          </div>
        ) : (
          <div className="mb-4">
            <KioskRegister
              staffId={session.id}
              onResult={(r) => {
                if (r.outcome === "already") {
                  announce({ kind: "already", name: r.fullName, message: `Already checked in${r.checkedInAt ? ` at ${new Date(r.checkedInAt).toLocaleTimeString()}` : ""}` });
                  return;
                }
                announce({
                  kind: "success",
                  name: r.fullName,
                  ticket: r.ticket,
                  message: r.paid
                    ? "Paid, registered and checked in · ticket emailed"
                    : r.outcome === "existing"
                      ? "Already registered, checked in now"
                      : `Registered and checked in${r.emailSent ? " · ticket emailed" : ""}`,
                });
                setSessionCount((c) => c + 1);
              }}
              onError={(message) => announce({ kind: "error", message })}
            />
          </div>
        )}

        {earlyPrompt && (
          <div className="eb-scan-result" data-kind="early" role="alertdialog" aria-label="Event hasn't started">
            <span className="eb-scan-result-icon" aria-hidden="true">
              <CalendarClock size={34} strokeWidth={2.4} />
            </span>
            <div className="min-w-0 flex-1">
              <p className="eb-scan-result-title">Event hasn&apos;t started</p>
              <p className="eb-scan-result-name">{earlyPrompt.name}</p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button type="button" className="eb-scanflash-btn" data-primary onClick={() => void confirmEarly(earlyPrompt.code)}>
                  Check in anyway
                </button>
                <button type="button" className="eb-scanflash-btn" onClick={finishEarly}>
                  Not yet
                </button>
              </div>
            </div>
          </div>
        )}

        {/* last result, under the camera so the picture never jumps */}
        {result && (
          // key re-mounts it so the pop plays again for every scan
          <div key={`${result.kind}-${result.name}-${sessionCount}-${result.message}`} className="eb-scan-result" data-kind={result.kind} role="status" aria-live="assertive">
            <span className="eb-scan-result-icon" aria-hidden="true">{RESULT[result.kind].icon}</span>
            <div className="min-w-0">
              <p className="eb-scan-result-title">{RESULT[result.kind].title}</p>
              {result.name && <p className="eb-scan-result-name">{result.name}</p>}
              {result.ticket && <TicketTag name={result.ticket} />}
              <p className="eb-scan-result-msg">{result.message}</p>
            </div>
          </div>
        )}

        {mode === "scan" && (
        <form onSubmit={handleManualSubmit} className="eb-card p-5 max-w-2xl">
          <label htmlFor="ck-ref" className="eb-label">Or enter the reference ID</label>
          <div className="flex flex-col gap-2.5 sm:flex-row">
            <input
              id="ck-ref"
              value={referenceId}
              onChange={(e) => setReferenceId(e.target.value)}
              placeholder="e.g. K7QX-4R2M"
              autoCapitalize="characters"
              autoComplete="off"
              spellCheck={false}
              className="eb-input eb-ref-input"
            />
            <button type="submit" disabled={submitting || !referenceId.trim()} className="eb-portal-cta sm:w-auto sm:px-7">
              {submitting ? "Checking…" : "Check in"}
            </button>
          </div>
        </form>
        )}
      </div>
    </Shell>
  );
}

function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** Online / Offline switch, what the device has saved, and anything from an
 *  offline upload that staff should look at. */
function ConnectionPanel({
  offline,
  error,
  onChoose,
}: {
  offline: ReturnType<typeof useOfflineCheckin>;
  error: string | null;
  onChoose: (m: "online" | "offline") => void;
}) {
  const { mode, auto, roster, downloading, rosterError, queued, problems, lastUpload } = offline;
  const guests = roster ? `${roster.guests.length.toLocaleString()} ${roster.guests.length === 1 ? "guest" : "guests"}` : "";
  const waiting = queued > 0 ? `${queued} ${queued === 1 ? "check-in is" : "check-ins are"} waiting to upload.` : "";

  let status: React.ReactNode;
  if (mode === "offline") {
    status = (
      <>
        {auto ? "Connection lost, so this kiosk switched to offline. It switches back by itself when the connection returns. " : "Offline: "}
        Checking tickets against the guest list saved at {roster ? clock(roster.fetchedAt) : "—"} ({guests}). {waiting}
      </>
    );
  } else if (downloading && !roster) {
    status = "Saving the guest list on this device for offline check-in…";
  } else if (roster) {
    status = (
      <>
        Guest list saved for offline: {guests}, updated {clock(roster.fetchedAt)}.{" "}
        {queued > 0 ? `Uploading ${queued} offline ${queued === 1 ? "check-in" : "check-ins"}…` : lastUpload ? `Uploaded ${lastUpload.count} offline ${lastUpload.count === 1 ? "check-in" : "check-ins"} at ${clock(lastUpload.at)}.` : ""}
      </>
    );
  } else {
    status = rosterError ?? "No guest list saved on this device yet.";
  }

  return (
    <div className="eb-conn mb-4" data-mode={mode}>
      <div className="flex flex-wrap items-center gap-3">
        <div className="eb-seg" role="group" aria-label="Check-in connection">
          <button type="button" aria-pressed={mode === "online"} onClick={() => onChoose("online")}>
            <Wifi size={15} aria-hidden="true" /> Online
          </button>
          <button type="button" aria-pressed={mode === "offline"} disabled={downloading && !roster} onClick={() => onChoose("offline")}>
            <WifiOff size={15} aria-hidden="true" /> Offline
          </button>
        </div>
        {mode === "online" && (
          <button type="button" className="eb-conn-action" onClick={() => void offline.refreshRoster()} disabled={downloading}>
            <RefreshCw size={14} aria-hidden="true" className={downloading ? "animate-spin" : undefined} /> {downloading ? "Updating…" : "Update guest list"}
          </button>
        )}
        {mode === "online" && queued > 0 && (
          <button type="button" className="eb-conn-action" onClick={() => void offline.uploadNow()}>
            <UploadCloud size={14} aria-hidden="true" /> Upload now
          </button>
        )}
      </div>
      <p className="eb-conn-status" aria-live="polite">{status}</p>
      {error && <p className="eb-conn-error" role="alert">{error}</p>}

      {problems.length > 0 && (
        <div className="eb-conn-problems" role="alert">
          <div className="flex items-start justify-between gap-3">
            <p className="font-semibold">
              {problems.length} offline {problems.length === 1 ? "check-in needs" : "check-ins need"} a look
            </p>
            <button type="button" className="eb-early-note-close" aria-label="Dismiss" onClick={offline.dismissProblems}>
              <X size={16} />
            </button>
          </div>
          <ul className="mt-2 space-y-1.5">
            {problems.map((p, i) => (
              <li key={`${p.referenceId}-${i}`} className="text-sm">
                <b>{p.fullName || p.referenceId}</b> <span className="opacity-70">({p.referenceId})</span>:{" "}
                {p.outcome === "duplicate"
                  ? `ticket used twice, already checked in by another device${p.checkedInAt ? ` at ${clock(p.checkedInAt)}` : ""}.`
                  : p.message}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
