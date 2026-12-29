import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * Offline check-in: the guest list a staff device saves before doors open, so
 * it can check tickets with no signal (see src/lib/offline-checkin.ts).
 *
 * Same credential as /api/checkin: the staffId, resolved to its own event
 * server-side. Only what the door needs leaves the server: reference code,
 * name, status, ticket category and check-in time. No email or phone.
 */

const PAGE = 1000;
const MAX_ROWS = 50_000;

export async function POST(request: Request) {
  const body = (await request.json().catch(() => ({}))) as { staffId?: string };
  if (!body.staffId) return NextResponse.json({ error: "Missing required fields." }, { status: 400 });

  const supabase = createAdminClient();
  const { data: staffRow } = await supabase.from("staff").select("id, event_id").eq("id", body.staffId).maybeSingle();
  if (!staffRow?.event_id) {
    return NextResponse.json({ error: "Your session has expired — please check in again." }, { status: 401 });
  }

  const { data: event } = await supabase
    .from("events")
    .select("id, name, date, end_date, start_time, end_time, timezone, capture_override")
    .eq("id", staffRow.event_id)
    .maybeSingle();
  if (!event) return NextResponse.json({ error: "Event not found." }, { status: 404 });

  const { data: types } = await supabase.from("ticket_types").select("id, name").eq("event_id", event.id);
  const typeName = new Map((types ?? []).map((t) => [t.id as string, t.name as string]));

  // Supabase caps a select at 1000 rows: page through the whole list.
  const guests: { r: string; n: string; s: string; t: string | null; c: string | null }[] = [];
  for (let from = 0; from < MAX_ROWS; from += PAGE) {
    const { data, error } = await supabase
      .from("registrations")
      .select("reference_id, full_name, status, ticket_type_id, checked_in_at")
      .eq("event_id", event.id)
      .order("id")
      .range(from, from + PAGE - 1);
    if (error) return NextResponse.json({ error: "Couldn't load the guest list." }, { status: 500 });
    for (const row of data ?? []) {
      if (!row.reference_id) continue;
      guests.push({
        r: String(row.reference_id).toUpperCase(),
        n: row.full_name ?? "",
        s: row.status,
        t: row.ticket_type_id ? typeName.get(row.ticket_type_id) ?? null : null,
        c: row.checked_in_at ?? null,
      });
    }
    if (!data || data.length < PAGE) break;
  }

  return NextResponse.json(
    {
      eventId: event.id,
      eventName: event.name,
      window: {
        date: event.date,
        endDate: event.end_date ?? undefined,
        startTime: event.start_time ?? undefined,
        endTime: event.end_time ?? undefined,
      },
      timezone: event.timezone ?? undefined,
      captureOverride: event.capture_override ?? null,
      fetchedAt: new Date().toISOString(),
      guests,
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}
