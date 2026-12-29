import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * Offline check-in: uploads check-ins a staff device made with no signal.
 *
 * Each one is applied like a live scan (same event, same status rules), but
 * keeps the time it actually happened at the door. Staff already decided on
 * early arrivals on the device, so the start-time prompt doesn't apply here.
 *
 * Outcomes, per item:
 *   ok        checked in now (or already checked in by this same device: a retry)
 *   duplicate already checked in by someone else: the same ticket used twice
 *   rejected  cancelled, refunded, pending or waitlisted since the list was saved
 *   not_found no such ticket for this event
 */

const MAX_ITEMS = 500;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

type Item = { referenceId?: string; checkedInAt?: string };
type Outcome = "ok" | "duplicate" | "rejected" | "not_found";

/** The device's time, unless its clock is clearly wrong. */
function doorTime(iso: string | undefined): string {
  const now = Date.now();
  const t = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(t) || t > now + 5 * 60 * 1000 || t < now - MAX_AGE_MS) return new Date(now).toISOString();
  return new Date(Math.min(t, now)).toISOString();
}

export async function POST(request: Request) {
  const body = (await request.json().catch(() => ({}))) as { staffId?: string; items?: Item[] };
  if (!body.staffId || !Array.isArray(body.items)) {
    return NextResponse.json({ error: "Missing required fields." }, { status: 400 });
  }
  const items = body.items.slice(0, MAX_ITEMS);

  const supabase = createAdminClient();
  const { data: staffRow } = await supabase.from("staff").select("id, event_id").eq("id", body.staffId).maybeSingle();
  if (!staffRow?.event_id) {
    return NextResponse.json({ error: "Your session has expired — please check in again." }, { status: 401 });
  }

  const results: { referenceId: string; outcome: Outcome; fullName?: string; message?: string; checkedInAt?: string | null }[] = [];

  for (const item of items) {
    const ref = item.referenceId?.trim().toUpperCase();
    if (!ref) continue;

    const { data: reg } = await supabase
      .from("registrations")
      .select("id, reference_id, full_name, status, checked_in_at, checked_in_by")
      .eq("event_id", staffRow.event_id)
      .eq("reference_id", ref)
      .maybeSingle();

    if (!reg) {
      results.push({ referenceId: ref, outcome: "not_found", message: "No ticket with this code for this event." });
      continue;
    }
    if (reg.status === "cancelled" || reg.status === "declined" || reg.status === "pending" || reg.status === "waitlisted") {
      const why = reg.status === "pending" ? "is still waiting for approval" : reg.status === "waitlisted" ? "is on the waitlist" : "was cancelled or refunded";
      results.push({ referenceId: ref, outcome: "rejected", fullName: reg.full_name, message: `This ticket ${why}, but was let in offline.` });
      continue;
    }
    if (reg.status === "checked_in") {
      results.push(
        reg.checked_in_by === staffRow.id
          ? { referenceId: ref, outcome: "ok", fullName: reg.full_name, checkedInAt: reg.checked_in_at }
          : { referenceId: ref, outcome: "duplicate", fullName: reg.full_name, checkedInAt: reg.checked_in_at, message: "Already checked in by another device." }
      );
      continue;
    }

    // Same guard as a live scan: only a ticket not checked in yet, so two
    // devices syncing the same ticket can't both win.
    const { data: updated, error } = await supabase
      .from("registrations")
      .update({ status: "checked_in", checked_in_at: doorTime(item.checkedInAt), checked_in_by: staffRow.id })
      .eq("id", reg.id)
      .neq("status", "checked_in")
      .select("checked_in_at")
      .maybeSingle();
    if (error) {
      // transient: tell the device to keep it and try again
      return NextResponse.json({ error: "Couldn't save check-ins right now.", results }, { status: 503 });
    }
    if (!updated) {
      const { data: now } = await supabase.from("registrations").select("checked_in_at, checked_in_by").eq("id", reg.id).maybeSingle();
      results.push(
        now?.checked_in_by === staffRow.id
          ? { referenceId: ref, outcome: "ok", fullName: reg.full_name, checkedInAt: now?.checked_in_at }
          : { referenceId: ref, outcome: "duplicate", fullName: reg.full_name, checkedInAt: now?.checked_in_at ?? null, message: "Already checked in by another device." }
      );
      continue;
    }
    results.push({ referenceId: ref, outcome: "ok", fullName: reg.full_name, checkedInAt: updated.checked_in_at });
  }

  return NextResponse.json({ results }, { headers: { "Cache-Control": "no-store" } });
}
