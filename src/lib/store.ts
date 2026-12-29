"use client";

import { parseInviteDesign } from "./invite-design";
import { parsePermissions, type TeamPermissions } from "./team-permissions";
import { useEffect, useSyncExternalStore } from "react";
import {
  Destination,
  DiscountCode,
  DiscountRedemption,
  EventAnnouncement,
  EventGuest,
  EventPoll,
  EventQuestion,
  EventRecord,
  EventOneOnOneRequest,
  EventSession,
  EventSpeaker,
  FieldDef,
  LeadRecord,
  PendingLead,
  PollStatus,
  ReferralPartner,
  RegistrationRecord,
  Session,
  SessionSpeaker,
  RegistrationFormStart,
  StaffRecord,
  TicketPurchaseAttempt,
  TicketType,
  University,
  LedgerSummary,
  AccountBalance,
  LedgerEntry,
  LedgerKind,
  PayoutRequest,
  PayoutSettings,
  PayoutStatus,
  MyPlan,
  OrganizerPlan,
  PlanId,
  TourRecord,
} from "./types";
import { createClient as createSupabaseBrowserClient } from "./supabase/client";
import { copyEventMedia, deleteEventMedia, isEventMediaUrl, uploadEventMedia } from "./supabase/storage";
import { newId } from "./utils";
import { fetchAllRows } from "./fetch-all-rows";
import { commissionFor, type ReferralTally } from "./referrals";
import { dequeue, enqueue, queueSnapshot } from "./offline-queue";
import { requestBackgroundSync } from "./sw-register";
import { clearRoster } from "./offline-checkin";

const SESSION_KEY = "eventpal:session:v1";

type Listener = () => void;
const listeners = new Set<Listener>();
function emitChange() {
  for (const l of listeners) l();
}
function subscribe(listener: Listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function isBrowser() {
  return typeof window !== "undefined";
}

function supabaseConfigured() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  return !!url && url.startsWith("http");
}

let destinationsCache: Destination[] = [];
let universitiesCache: University[] = [];
let eventsCache: EventRecord[] = [];
let staffCache: StaffRecord[] = [];
let leadsCache: LeadRecord[] = [];
let registrationsCache: RegistrationRecord[] = [];
let ticketTypesCache: TicketType[] = [];
let discountCodesCache: DiscountCode[] = [];
let referralsCache: ReferralPartner[] = [];
let eventSessionsCache: EventSession[] = [];
let eventSpeakersCache: EventSpeaker[] = [];
let eventOneOnOneRequestsCache: EventOneOnOneRequest[] = [];
let eventAnnouncementsCache: EventAnnouncement[] = [];
let eventGuestsCache: EventGuest[] = [];
let toursCache: TourRecord[] = [];
let sessionCache: Session | null = null;
let sessionHydrated = false;

/** Thrown when a Supabase read/write fails — the caller decides how to surface it.
 *  Prefers the actual Postgres/PostgREST error text (e.g. a constraint violation or
 *  RLS rejection) over the generic fallback, so a failed save is diagnosable from the
 *  UI instead of always showing the same unhelpful message regardless of cause. */
export class PersistError extends Error {
  constructor(cause: unknown) {
    const detail =
      cause && typeof cause === "object" && "message" in cause && typeof (cause as { message: unknown }).message === "string"
        ? (cause as { message: string }).message
        : undefined;
    // a team member whose access doesn't allow this (migration 0137): the
    // database refuses it (or matches no row); say so plainly
    const code = cause && typeof cause === "object" && "code" in cause ? String((cause as { code: unknown }).code) : "";
    const blocked = Boolean(sessionCache?.permissions) && (code === "42501" || code === "PGRST116" || /row-level security/i.test(detail ?? ""));
    super(blocked ? "You have view-only access here, so this can't be changed. Ask the owner for edit access." : detail || "Couldn't save your changes. Please try again.");
    this.cause = cause;
  }
}

function hydrateSession() {
  if (sessionHydrated || !isBrowser()) return;
  sessionHydrated = true;
  try {
    const raw = window.localStorage.getItem(SESSION_KEY);
    sessionCache = raw ? (JSON.parse(raw) as Session) : null;
  } catch {
    sessionCache = null;
  }
}

function persistSession() {
  if (isBrowser()) {
    if (sessionCache) window.localStorage.setItem(SESSION_KEY, JSON.stringify(sessionCache));
    else window.localStorage.removeItem(SESSION_KEY);
  }
  // Any session change invalidates the org-scoped cache — different user, different org.
  orgDataFetched = false;
  myOrgId = null;
  emitChange();
}

// ---- row <-> app-type mapping (Postgres snake_case <-> camelCase) ----

function mapDestinationRow(d: { id: string; event_id: string; name: string; flag: string }): Destination {
  return { id: d.id, eventId: d.event_id, name: d.name, flag: d.flag };
}
function mapUniversityRow(u: { id: string; destination_id: string; name: string; short_name: string }): University {
  return { id: u.id, destinationId: u.destination_id, name: u.name, shortName: u.short_name };
}
function mapEventRow(e: {
  id: string;
  slug: string | null;
  staff_checkin_slug: string | null;
  rep_checkin_slug: string | null;
  name: string;
  date: string;
  end_date: string | null;
  start_time: string | null;
  end_time: string | null;
  location: string;
  venue: string;
  destination_ids: string[] | null;
  description: string | null;
  cover_image: string | null;
  staff_access_code: string | null;
  rep_access_code: string | null;
  allow_rep_access: boolean | null;
  self_registration_enabled: boolean | null;
  is_invite_only: boolean | null;
  published: boolean | null;
  price_naira: number | null;
  template_id: string | null;
  category: string | null;
  custom_fields: FieldDef[] | null;
  timezone: string | null;
  capture_override: "open" | "closed" | null;
  event_format: string | null;
  virtual_join_url: string | null;
  virtual_platform: string | null;
  virtual_access_notes: string | null;
  registration_page_views: number | null;
  one_on_one_enabled: boolean | null;
  one_on_one_limit: number | null;
  requires_approval: boolean | null;
  waitlist_enabled: boolean | null;
  series_id: string | null;
  series_occurrence_index: number | null;
  tour_id?: string | null;
  survey_enabled: boolean | null;
  survey_fields: FieldDef[] | null;
  archived_at?: string | null;
  invite_design?: unknown;
  visibility?: string | null;
  private_code?: string | null;
  registration_open?: boolean | null;
  created_at: string;
}): EventRecord {
  return {
    id: e.id,
    slug: e.slug ?? undefined,
    staffCheckinSlug: e.staff_checkin_slug ?? undefined,
    repCheckinSlug: e.rep_checkin_slug ?? undefined,
    name: e.name,
    date: e.date,
    endDate: e.end_date ?? undefined,
    startTime: e.start_time ?? undefined,
    endTime: e.end_time ?? undefined,
    location: e.location,
    venue: e.venue,
    destinationIds: e.destination_ids ?? [],
    description: e.description ?? "",
    coverImage: e.cover_image ?? undefined,
    staffAccessCode: e.staff_access_code ?? undefined,
    repAccessCode: e.rep_access_code ?? undefined,
    allowRepAccess: e.allow_rep_access ?? true,
    selfRegistrationEnabled: e.self_registration_enabled ?? true,
    isInviteOnly: e.is_invite_only ?? false,
    published: e.published ?? true,
    archivedAt: e.archived_at ?? null,
    inviteDesign: parseInviteDesign(e.invite_design),
    visibility: e.visibility === "private" ? "private" : "public",
    privateCode: e.private_code ?? null,
    registrationOpen: e.registration_open ?? true,
    priceNaira: e.price_naira !== null && e.price_naira !== undefined ? Number(e.price_naira) : undefined,
    templateId: e.template_id ?? "custom",
    category: e.category ?? undefined,
    customFields: e.custom_fields ?? [],
    timezone: e.timezone ?? undefined,
    captureOverride: e.capture_override ?? null,
    eventFormat: (e.event_format as EventRecord["eventFormat"]) ?? "physical",
    virtualJoinUrl: e.virtual_join_url ?? undefined,
    virtualPlatform: e.virtual_platform ?? undefined,
    virtualAccessNotes: e.virtual_access_notes ?? undefined,
    registrationPageViews: e.registration_page_views ?? 0,
    oneOnOneEnabled: e.one_on_one_enabled ?? false,
    oneOnOneLimit: e.one_on_one_limit ?? undefined,
    requiresApproval: e.requires_approval ?? false,
    waitlistEnabled: e.waitlist_enabled ?? false,
    seriesId: e.series_id ?? undefined,
    seriesOccurrenceIndex: e.series_occurrence_index ?? undefined,
    tourId: e.tour_id ?? undefined,
    surveyEnabled: e.survey_enabled ?? false,
    surveyFields: e.survey_fields ?? [],
    createdAt: e.created_at,
  };
}
function eventToRow(input: Partial<Omit<EventRecord, "id" | "createdAt">>) {
  const row: Record<string, unknown> = {};
  if (input.slug !== undefined) row.slug = input.slug || null;
  if (input.staffCheckinSlug !== undefined) row.staff_checkin_slug = input.staffCheckinSlug || null;
  if (input.repCheckinSlug !== undefined) row.rep_checkin_slug = input.repCheckinSlug || null;
  if (input.name !== undefined) row.name = input.name;
  if (input.date !== undefined) row.date = input.date;
  if (input.endDate !== undefined) row.end_date = input.endDate || null;
  if (input.startTime !== undefined) row.start_time = input.startTime || null;
  if (input.endTime !== undefined) row.end_time = input.endTime || null;
  if (input.location !== undefined) row.location = input.location;
  if (input.venue !== undefined) row.venue = input.venue;
  if (input.destinationIds !== undefined) row.destination_ids = input.destinationIds;
  if (input.description !== undefined) row.description = input.description;
  if (input.coverImage !== undefined) row.cover_image = input.coverImage || null;
  if (input.staffAccessCode !== undefined) row.staff_access_code = input.staffAccessCode || null;
  if (input.repAccessCode !== undefined) row.rep_access_code = input.repAccessCode || null;
  if (input.allowRepAccess !== undefined) row.allow_rep_access = input.allowRepAccess;
  if (input.selfRegistrationEnabled !== undefined) row.self_registration_enabled = input.selfRegistrationEnabled;
  if (input.isInviteOnly !== undefined) row.is_invite_only = input.isInviteOnly;
  if (input.published !== undefined) row.published = input.published;
  if (input.archivedAt !== undefined) row.archived_at = input.archivedAt;
  if (input.inviteDesign !== undefined) row.invite_design = input.inviteDesign;
  if (input.visibility !== undefined) row.visibility = input.visibility;
  if (input.privateCode !== undefined) row.private_code = input.privateCode;
  if (input.registrationOpen !== undefined) row.registration_open = input.registrationOpen;
  if (input.templateId !== undefined) row.template_id = input.templateId;
  if (input.category !== undefined) row.category = input.category || null;
  if (input.customFields !== undefined) row.custom_fields = input.customFields;
  if (input.timezone !== undefined) row.timezone = input.timezone;
  if (input.captureOverride !== undefined) row.capture_override = input.captureOverride;
  if (input.eventFormat !== undefined) row.event_format = input.eventFormat;
  if (input.virtualJoinUrl !== undefined) row.virtual_join_url = input.virtualJoinUrl || null;
  if (input.virtualPlatform !== undefined) row.virtual_platform = input.virtualPlatform || null;
  if (input.virtualAccessNotes !== undefined) row.virtual_access_notes = input.virtualAccessNotes || null;
  if (input.oneOnOneEnabled !== undefined) row.one_on_one_enabled = input.oneOnOneEnabled;
  if (input.oneOnOneLimit !== undefined) row.one_on_one_limit = input.oneOnOneLimit ?? null;
  if (input.requiresApproval !== undefined) row.requires_approval = input.requiresApproval;
  if (input.waitlistEnabled !== undefined) row.waitlist_enabled = input.waitlistEnabled;
  if (input.seriesId !== undefined) row.series_id = input.seriesId ?? null;
  if (input.seriesOccurrenceIndex !== undefined) row.series_occurrence_index = input.seriesOccurrenceIndex ?? null;
  if (input.tourId !== undefined) row.tour_id = input.tourId ?? null;
  if (input.surveyEnabled !== undefined) row.survey_enabled = input.surveyEnabled;
  if (input.surveyFields !== undefined) row.survey_fields = input.surveyFields;
  return row;
}
function mapStaffRow(s: {
  id: string;
  name: string;
  email: string | null;
  role: string;
  destination_id: string | null;
  university_id: string | null;
  event_id: string | null;
  is_online: boolean;
  pending_leads_count?: number | null;
  last_sync_at?: string | null;
}): StaffRecord {
  return {
    id: s.id,
    name: s.name,
    email: s.email ?? undefined,
    role: s.role as StaffRecord["role"],
    destinationId: s.destination_id ?? undefined,
    universityId: s.university_id ?? undefined,
    eventId: s.event_id ?? undefined,
    isOnline: s.is_online,
    pendingLeadsCount: s.pending_leads_count ?? 0,
    lastSyncAt: s.last_sync_at ?? undefined,
  };
}
function mapLeadRow(l: {
  id: string;
  event_id: string;
  destination_id: string | null;
  university_id: string | null;
  staff_id: string | null;
  registration_id: string | null;
  first_name: string;
  middle_name: string | null;
  last_name: string;
  email: string;
  phone: string;
  preferred_course: string;
  level_of_interest: string;
  start_year: string;
  highest_education: string;
  taken_ielts: string;
  comments: string;
  custom_answers: Record<string, string | string[]> | null;
  status?: string | null;
  hide_from_guest_list?: boolean | null;
  created_at: string;
}): LeadRecord {
  return {
    id: l.id,
    eventId: l.event_id,
    destinationId: l.destination_id ?? undefined,
    universityId: l.university_id ?? undefined,
    staffId: l.staff_id ?? "",
    registrationId: l.registration_id ?? undefined,
    firstName: l.first_name,
    middleName: l.middle_name ?? undefined,
    lastName: l.last_name,
    email: l.email,
    phone: l.phone,
    preferredCourse: l.preferred_course,
    levelOfInterest: l.level_of_interest as LeadRecord["levelOfInterest"],
    startYear: l.start_year,
    highestEducation: l.highest_education as LeadRecord["highestEducation"],
    takenIELTS: l.taken_ielts as LeadRecord["takenIELTS"],
    comments: l.comments,
    customAnswers: l.custom_answers ?? {},
    status: (l.status as LeadRecord["status"]) ?? "registered",
    hideFromGuestList: l.hide_from_guest_list ?? false,
    createdAt: l.created_at,
  };
}
function mapRegistrationRow(r: {
  id: string;
  event_id: string;
  reference_id: string;
  full_name: string;
  email: string;
  phone: string | null;
  custom_answers: Record<string, string | string[]> | null;
  status: string;
  checked_in_at: string | null;
  checked_in_by: string | null;
  ticket_type_id: string | null;
  hide_from_guest_list?: boolean | null;
  source?: string | null;
  created_at: string;
}): RegistrationRecord {
  return {
    id: r.id,
    eventId: r.event_id,
    referenceId: r.reference_id,
    fullName: r.full_name,
    email: r.email,
    phone: r.phone ?? undefined,
    customAnswers: r.custom_answers ?? {},
    status: r.status as RegistrationRecord["status"],
    checkedInAt: r.checked_in_at ?? undefined,
    checkedInBy: r.checked_in_by ?? undefined,
    ticketTypeId: r.ticket_type_id ?? undefined,
    hideFromGuestList: r.hide_from_guest_list ?? false,
    source: (r.source as RegistrationRecord["source"]) ?? "web",
    createdAt: r.created_at,
  };
}
function mapTicketTypeRow(t: {
  id: string;
  event_id: string;
  name: string;
  description: string | null;
  price_naira: number;
  quantity_available: number | null;
  quantity_sold: number;
  sales_start: string | null;
  sales_end: string | null;
  group_size?: number | null;
  created_at: string;
}): TicketType {
  return {
    id: t.id,
    eventId: t.event_id,
    name: t.name,
    description: t.description ?? undefined,
    priceNaira: Number(t.price_naira),
    quantityAvailable: t.quantity_available,
    quantitySold: t.quantity_sold,
    salesStart: t.sales_start ?? undefined,
    salesEnd: t.sales_end ?? undefined,
    groupSize: Math.max(1, Number(t.group_size ?? 1)),
    createdAt: t.created_at,
  };
}
function ticketTypeToRow(input: Partial<Omit<TicketType, "id" | "createdAt" | "quantitySold">>) {
  const row: Record<string, unknown> = {};
  if (input.eventId !== undefined) row.event_id = input.eventId;
  if (input.name !== undefined) row.name = input.name;
  if (input.description !== undefined) row.description = input.description || null;
  if (input.priceNaira !== undefined) row.price_naira = input.priceNaira;
  if (input.quantityAvailable !== undefined) row.quantity_available = input.quantityAvailable;
  if (input.salesStart !== undefined) row.sales_start = input.salesStart || null;
  if (input.salesEnd !== undefined) row.sales_end = input.salesEnd || null;
  if (input.groupSize !== undefined) row.group_size = Math.min(20, Math.max(1, Math.floor(input.groupSize)));
  return row;
}
function mapReferralRow(r: {
  id: string;
  event_id: string;
  code: string;
  partner_name: string;
  partner_email: string | null;
  partner_phone: string | null;
  commission_type: string;
  commission_rate: number | string;
  is_active: boolean;
  click_count: number;
  notes: string | null;
  created_at: string;
  promoter_id?: string | null;
}): ReferralPartner {
  return {
    id: r.id,
    eventId: r.event_id,
    code: r.code,
    partnerName: r.partner_name,
    partnerEmail: r.partner_email ?? undefined,
    partnerPhone: r.partner_phone ?? undefined,
    commissionType: r.commission_type as ReferralPartner["commissionType"],
    commissionRate: Number(r.commission_rate) || 0,
    isActive: r.is_active,
    clickCount: r.click_count ?? 0,
    notes: r.notes ?? undefined,
    createdAt: r.created_at,
    promoterId: r.promoter_id ?? undefined,
  };
}

function mapDiscountCodeRow(d: {
  id: string;
  event_id: string;
  code: string;
  discount_type: string;
  discount_value: number;
  ticket_type_ids: string[] | null;
  per_customer_limit: string;
  max_uses: number | null;
  uses_count: number;
  min_spend_naira: number | null;
  max_discount_naira: number | null;
  starts_at: string | null;
  ends_at: string | null;
  created_at: string;
}): DiscountCode {
  return {
    id: d.id,
    eventId: d.event_id,
    code: d.code,
    discountType: d.discount_type as DiscountCode["discountType"],
    discountValue: Number(d.discount_value),
    ticketTypeIds: d.ticket_type_ids,
    perCustomerLimit: d.per_customer_limit as DiscountCode["perCustomerLimit"],
    maxUses: d.max_uses,
    usesCount: d.uses_count,
    minSpendNaira: d.min_spend_naira != null ? Number(d.min_spend_naira) : null,
    maxDiscountNaira: d.max_discount_naira != null ? Number(d.max_discount_naira) : null,
    startsAt: d.starts_at,
    endsAt: d.ends_at,
    createdAt: d.created_at,
  };
}
function discountCodeToRow(input: Partial<Omit<DiscountCode, "id" | "createdAt" | "usesCount">>) {
  const row: Record<string, unknown> = {};
  if (input.eventId !== undefined) row.event_id = input.eventId;
  if (input.code !== undefined) row.code = input.code;
  if (input.discountType !== undefined) row.discount_type = input.discountType;
  if (input.discountValue !== undefined) row.discount_value = input.discountValue;
  if (input.ticketTypeIds !== undefined) row.ticket_type_ids = input.ticketTypeIds && input.ticketTypeIds.length > 0 ? input.ticketTypeIds : null;
  if (input.perCustomerLimit !== undefined) row.per_customer_limit = input.perCustomerLimit;
  if (input.maxUses !== undefined) row.max_uses = input.maxUses;
  if (input.minSpendNaira !== undefined) row.min_spend_naira = input.minSpendNaira;
  if (input.maxDiscountNaira !== undefined) row.max_discount_naira = input.maxDiscountNaira;
  if (input.startsAt !== undefined) row.starts_at = input.startsAt || null;
  if (input.endsAt !== undefined) row.ends_at = input.endsAt || null;
  return row;
}

function mapEventSessionRow(
  s: {
    id: string;
    event_id: string;
    title: string;
    description: string | null;
    start_time: string;
    end_time: string | null;
    track: string | null;
    session_type: string;
    qa_open: boolean;
    created_at: string;
  },
  speakers: SessionSpeaker[]
): EventSession {
  return {
    id: s.id,
    eventId: s.event_id,
    title: s.title,
    description: s.description ?? undefined,
    startTime: s.start_time,
    endTime: s.end_time ?? undefined,
    track: s.track ?? undefined,
    sessionType: s.session_type as EventSession["sessionType"],
    qaOpen: s.qa_open,
    speakers,
    createdAt: s.created_at,
  };
}
function eventSessionToRow(input: Partial<Omit<EventSession, "id" | "createdAt" | "speakers">>) {
  const row: Record<string, unknown> = {};
  if (input.eventId !== undefined) row.event_id = input.eventId;
  if (input.title !== undefined) row.title = input.title;
  if (input.description !== undefined) row.description = input.description || null;
  if (input.startTime !== undefined) row.start_time = input.startTime;
  if (input.endTime !== undefined) row.end_time = input.endTime || null;
  if (input.track !== undefined) row.track = input.track || null;
  if (input.sessionType !== undefined) row.session_type = input.sessionType;
  if (input.qaOpen !== undefined) row.qa_open = input.qaOpen;
  return row;
}
function mapEventSpeakerRow(s: {
  id: string;
  event_id: string;
  name: string;
  title: string | null;
  company: string | null;
  bio: string | null;
  photo_url: string | null;
  created_at: string;
}): EventSpeaker {
  return {
    id: s.id,
    eventId: s.event_id,
    name: s.name,
    title: s.title ?? undefined,
    company: s.company ?? undefined,
    bio: s.bio ?? undefined,
    photoUrl: s.photo_url ?? undefined,
    createdAt: s.created_at,
  };
}
function eventSpeakerToRow(input: Partial<Omit<EventSpeaker, "id" | "createdAt">>) {
  const row: Record<string, unknown> = {};
  if (input.eventId !== undefined) row.event_id = input.eventId;
  if (input.name !== undefined) row.name = input.name;
  if (input.title !== undefined) row.title = input.title || null;
  if (input.company !== undefined) row.company = input.company || null;
  if (input.bio !== undefined) row.bio = input.bio || null;
  if (input.photoUrl !== undefined) row.photo_url = input.photoUrl || null;
  return row;
}
function mapEventOneOnOneRequestRow(r: {
  id: string;
  event_id: string;
  full_name: string;
  email: string;
  phone: string | null;
  note: string | null;
  status: "pending" | "assigned" | "done";
  assignment: string | null;
  notified_at: string | null;
  created_at: string;
  updated_at: string;
}): EventOneOnOneRequest {
  return {
    id: r.id,
    eventId: r.event_id,
    fullName: r.full_name,
    email: r.email,
    phone: r.phone ?? undefined,
    note: r.note ?? undefined,
    status: r.status,
    assignment: r.assignment ?? undefined,
    notifiedAt: r.notified_at ?? undefined,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}
function mapEventAnnouncementRow(a: { id: string; event_id: string; body: string; pinned: boolean; created_at: string }): EventAnnouncement {
  return { id: a.id, eventId: a.event_id, body: a.body, pinned: a.pinned, createdAt: a.created_at };
}
function eventAnnouncementToRow(input: Partial<Omit<EventAnnouncement, "id" | "createdAt">>) {
  const row: Record<string, unknown> = {};
  if (input.eventId !== undefined) row.event_id = input.eventId;
  if (input.body !== undefined) row.body = input.body;
  if (input.pinned !== undefined) row.pinned = input.pinned;
  return row;
}
function mapEventGuestRow(g: {
  id: string;
  event_id: string;
  full_name: string;
  email: string;
  phone: string | null;
  plus_ones_allowed: number;
  plus_ones_confirmed: number | null;
  status: string;
  registration_id: string | null;
  invite_token?: string | null;
  invited_at: string | null;
  responded_at: string | null;
  created_at: string;
}): EventGuest {
  return {
    id: g.id,
    eventId: g.event_id,
    fullName: g.full_name,
    email: g.email,
    phone: g.phone ?? undefined,
    plusOnesAllowed: g.plus_ones_allowed,
    plusOnesConfirmed: g.plus_ones_confirmed ?? undefined,
    status: g.status as EventGuest["status"],
    registrationId: g.registration_id ?? undefined,
    inviteToken: g.invite_token ?? undefined,
    invitedAt: g.invited_at ?? undefined,
    respondedAt: g.responded_at ?? undefined,
    createdAt: g.created_at,
  };
}
function eventGuestToRow(input: Partial<Omit<EventGuest, "id" | "createdAt" | "status" | "registrationId" | "respondedAt">>) {
  const row: Record<string, unknown> = {};
  if (input.eventId !== undefined) row.event_id = input.eventId;
  if (input.fullName !== undefined) row.full_name = input.fullName;
  if (input.email !== undefined) row.email = input.email;
  if (input.phone !== undefined) row.phone = input.phone || null;
  if (input.plusOnesAllowed !== undefined) row.plus_ones_allowed = input.plusOnesAllowed;
  return row;
}

// ---- org-scoped data fetch (admin via RLS-protected browser client, staff/rep via API) ----

let orgDataFetched = false;
let orgDataFetching = false;
/** The signed-in admin's own organization id — resolved once per session and used
 *  to explicitly scope every org-admin query below, rather than trusting RLS alone
 *  to narrow results. RLS's is_platform_admin() clause is legitimately needed for
 *  the platform portal to read across every org, but it means an account that is
 *  BOTH an org owner and a platform admin would otherwise see every organization's
 *  data inside what should be their own isolated org-admin dashboard — exactly
 *  this collision surfaced a real cross-tenant leak in production. */
let myOrgId: string | null = null;
/** Exported so any client-side query against a table that carries an
 *  `is_platform_admin()` OR-clause can scope itself explicitly instead of
 *  trusting RLS alone — see the file-level comment above for why that matters. */
export async function resolveMyOrgId(supabase: ReturnType<typeof createSupabaseBrowserClient>): Promise<string | null> {
  if (myOrgId) return myOrgId;
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return null;
  const { data } = await supabase.from("organizations").select("id").eq("owner_user_id", user.id).maybeSingle();
  if (data?.id) {
    myOrgId = data.id;
    return myOrgId;
  }
  // Not an owner — might be an invited admin/event_support member instead.
  const { data: membership } = await supabase
    .from("organization_members")
    .select("organization_id")
    .eq("user_id", user.id)
    .eq("status", "active")
    .maybeSingle();
  myOrgId = membership?.organization_id ?? null;
  return myOrgId;
}

/** Which org's leads are in leadsCache, and when they were last pulled in full. */
let leadsLoadedForOrg: string | null = null;
let leadsFullFetchAt = 0;
const LEADS_FULL_REFRESH_MS = 5 * 60 * 1000;

/** Leads is far the largest table on the dashboard, and fetchAdminData re-runs
 *  every 30s (useRevalidateOnFocus's heartbeat) plus on every window focus.
 *  Re-downloading every row each time is what made a 2,900-lead org sluggish —
 *  ~1.3 MB per tick, per open tab, growing with the table.
 *
 *  So the heartbeat asks the cheap question first: a head-only `count`, which
 *  transfers no rows, and the full paged read runs only when the count moved.
 *  A count alone can't see an in-place edit (a status changed on another
 *  device), so a full pull still happens every LEADS_FULL_REFRESH_MS to
 *  self-heal; this session's own edits update leadsCache directly anyway.
 *
 *  Returns rows === null to mean "unchanged, keep the cache". */
type LeadRow = Parameters<typeof mapLeadRow>[0];

async function fetchOrgLeads(
  supabase: ReturnType<typeof createSupabaseBrowserClient>,
  orgId: string
): Promise<{ rows: LeadRow[] | null; error: { message: string } | null }> {
  const sameOrg = leadsLoadedForOrg === orgId;
  const dueForFull = Date.now() - leadsFullFetchAt > LEADS_FULL_REFRESH_MS;

  if (sameOrg && !dueForFull) {
    const { count, error } = await supabase
      .from("leads")
      .select("id", { count: "exact", head: true })
      .eq("organization_id", orgId);
    if (!error && count === leadsCache.length) return { rows: null, error: null };
  }

  // Paged: a single select is silently capped at 1000 rows, which under-counted
  // leads once an org collected more than that.
  const res = await fetchAllRows<LeadRow>((from, to) =>
    supabase.from("leads").select("*").eq("organization_id", orgId).order("id").range(from, to)
  );
  if (!res.error) {
    leadsLoadedForOrg = orgId;
    leadsFullFetchAt = Date.now();
  }
  return { rows: res.data, error: res.error };
}

async function fetchAdminData() {
  if (!supabaseConfigured()) return;
  orgDataFetching = true;
  try {
    const supabase = createSupabaseBrowserClient();
    const orgId = await resolveMyOrgId(supabase);
    if (!orgId) {
      // No owned organization for this user — nothing to show, and critically,
      // never fall through to an unfiltered query that RLS might widen for a
      // platform admin.
      destinationsCache = [];
      universitiesCache = [];
      eventsCache = [];
      staffCache = [];
      leadsCache = [];
      leadsLoadedForOrg = null;
      registrationsCache = [];
      ticketTypesCache = [];
      discountCodesCache = [];
      referralsCache = [];
      eventSessionsCache = [];
      eventSpeakersCache = [];
      eventOneOnOneRequestsCache = [];
      eventAnnouncementsCache = [];
      eventGuestsCache = [];
      toursCache = [];
      orgDataFetched = true;
      return;
    }

    const [
      orgRes,
      destRes,
      uniRes,
      eventRes,
      staffRes,
      leadRes,
      registrationRes,
      ticketTypeRes,
      discountCodeRes,
      referralRes,
      sessionRes,
      speakerRes,
      sessionSpeakerRes,
      oneOnOneRequestRes,
      announcementRes,
      guestRes,
      tourRes,
    ] = await Promise.all([
      // Refreshes the cached session's org name/slug in case either changed since
      // login (e.g. an approved name change, or a slug edit) — sessionCache is only
      // ever populated once at login otherwise, so without this an already-open
      // session would keep building links (public page, check-in links) with a
      // stale org slug indefinitely.
      supabase.from("organizations").select("name, slug").eq("id", orgId).maybeSingle(),
      supabase.from("destinations").select("*").eq("organization_id", orgId),
      supabase.from("universities").select("*").eq("organization_id", orgId),
      supabase.from("events").select("*").eq("organization_id", orgId),
      supabase.from("staff").select("*").eq("organization_id", orgId),
      fetchOrgLeads(supabase, orgId),
      supabase.from("registrations").select("*").eq("organization_id", orgId),
      supabase.from("ticket_types").select("*").eq("organization_id", orgId),
      supabase.from("discount_codes").select("*").eq("organization_id", orgId),
      supabase.from("event_referrals").select("*").eq("organization_id", orgId),
      supabase.from("event_sessions").select("*").eq("organization_id", orgId),
      supabase.from("event_speakers").select("*").eq("organization_id", orgId),
      // No organization_id column on this join table — scoped below via the
      // (already org-filtered) session ids instead.
      supabase.from("event_session_speakers").select("*"),
      supabase.from("event_one_on_one_requests").select("*").eq("organization_id", orgId),
      supabase.from("event_announcements").select("*").eq("organization_id", orgId),
      supabase.from("event_guests").select("*").eq("organization_id", orgId),
      supabase.from("tours").select("*").eq("organization_id", orgId).order("created_at"),
    ]);
    if (orgRes.data && sessionCache && (sessionCache.orgSlug !== (orgRes.data.slug ?? undefined) || sessionCache.name !== orgRes.data.name)) {
      sessionCache = { ...sessionCache, name: orgRes.data.name || sessionCache.name, orgSlug: orgRes.data.slug ?? undefined };
      persistSession();
    }
    // a team member's access can be changed by the owner at any time: keep it current
    if (sessionCache && !sessionCache.isOwner) {
      const {
        data: { user: me },
      } = await supabase.auth.getUser();
      if (me) {
        const { data: own } = await supabase.from("organization_members").select("role, event_id, permissions, status").eq("user_id", me.id).eq("organization_id", orgId).maybeSingle();
        if (own && own.status === "active") {
          const next = parsePermissions(own.permissions, own.role as "admin" | "event_support");
          if (JSON.stringify(next) !== JSON.stringify(sessionCache.permissions)) {
            sessionCache = { ...sessionCache, permissions: next };
            persistSession();
            emitChange();
          }
        }
      }
    }
    destinationsCache = (destRes.data ?? []).map(mapDestinationRow);
    universitiesCache = (uniRes.data ?? []).map(mapUniversityRow);
    eventsCache = (eventRes.data ?? []).map(mapEventRow);
    staffCache = (staffRes.data ?? []).map(mapStaffRow);
    // rows === null means the count probe said nothing changed, so the cache
    // still stands. On a failed/partial page fetch keep the last good list too,
    // rather than showing a truncated count.
    if (!leadRes.error && leadRes.rows) leadsCache = leadRes.rows.map(mapLeadRow);
    registrationsCache = (registrationRes.data ?? []).map(mapRegistrationRow);
    ticketTypesCache = (ticketTypeRes.data ?? []).map(mapTicketTypeRow);
    discountCodesCache = (discountCodeRes.data ?? []).map(mapDiscountCodeRow);
    // Tolerates migration 0097 not being applied yet: the error is ignored and
    // the Referrals tab simply shows nothing rather than breaking the dashboard.
    if (!referralRes.error) referralsCache = (referralRes.data ?? []).map(mapReferralRow);
    eventSpeakersCache = (speakerRes.data ?? []).map(mapEventSpeakerRow);
    const speakersById = new Map(eventSpeakersCache.map((s) => [s.id, s]));
    const ownSessionIds = new Set((sessionRes.data ?? []).map((s: { id: string }) => s.id));
    const sessionSpeakersById = new Map<string, SessionSpeaker[]>();
    for (const link of (sessionSpeakerRes.data ?? []) as { id: string; session_id: string; speaker_id: string; role: string }[]) {
      if (!ownSessionIds.has(link.session_id)) continue;
      const speaker = speakersById.get(link.speaker_id);
      if (!speaker) continue;
      const arr = sessionSpeakersById.get(link.session_id) ?? [];
      arr.push({ assignmentId: link.id, speakerId: link.speaker_id, name: speaker.name, photoUrl: speaker.photoUrl, role: link.role as SessionSpeaker["role"] });
      sessionSpeakersById.set(link.session_id, arr);
    }
    eventSessionsCache = (sessionRes.data ?? []).map((s) => mapEventSessionRow(s, sessionSpeakersById.get(s.id) ?? []));
    eventOneOnOneRequestsCache = (oneOnOneRequestRes.data ?? []).map(mapEventOneOnOneRequestRow);
    eventAnnouncementsCache = (announcementRes.data ?? []).map(mapEventAnnouncementRow);
    eventGuestsCache = (guestRes.data ?? []).map(mapEventGuestRow);
    // tolerates migration 0109 not being applied yet: no tours, nothing breaks
    if (!tourRes.error) toursCache = (tourRes.data ?? []).map(mapTourRow);
    orgDataFetched = true;
  } finally {
    orgDataFetching = false;
    emitChange();
  }
}

async function fetchSessionData() {
  if (!sessionCache || !supabaseConfigured()) return;
  orgDataFetching = true;
  try {
    // POST, not GET+query-string — staffId is a long-lived bearer credential (see
    // session-data/route.ts) and a query string is the one place it would otherwise
    // land in server access logs, CDN logs, and browser history.
    const res = await fetch("/api/session-data", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // pendingCount rides along on a call this device already makes on mount,
      // focus and a 30s heartbeat — no extra request — so an organizer can see
      // which devices are still holding un-synced leads.
      body: JSON.stringify({ staffId: sessionCache.id, pendingCount: queueSnapshot().length }),
    });
    const json = await res.json();
    if (res.ok) {
      destinationsCache = json.destinations ?? [];
      universitiesCache = json.universities ?? [];
      eventsCache = json.events ?? [];
      leadsCache = json.leads ?? [];
    }
    orgDataFetched = true;
  } finally {
    orgDataFetching = false;
    emitChange();
  }
}

// admin and event_support are both real Supabase Auth sessions backed by
// organizations/organization_members — fetchAdminData(), with RLS (specifically
// accessible_event_ids()/member_organization_ids(), see 0070_organization_members.sql)
// doing the real narrowing down to an event_support member's one assigned event.
// staff/rep are the separate device-local QR check-in session type with no
// Supabase Auth user at all — those go through fetchSessionData()'s
// /api/session-data lookup instead. Routing event_support through
// fetchSessionData() by mistake made a member's assigned event (and everything
// else — tickets, staff roster, leads) permanently invisible to them: that POST
// looks up sessionCache.id in the `staff` table, but an event_support member's
// id is their Supabase Auth user id, which no staff row has, so it always 404s
// and every cache stays empty with no error surfaced.
function ensureDataFetched() {
  if (orgDataFetched || orgDataFetching || !sessionCache) return;
  if (sessionCache.role === "admin" || sessionCache.role === "event_support") fetchAdminData();
  // promoters load their own data per page (promoter dashboard routes)
  else if (sessionCache.role !== "promoter") fetchSessionData();
}

/** Force a refetch of org-scoped data (events/leads/registrations/staff/...) right now,
 *  bypassing the "already fetched" cache. Use where staleness is likely to matter —
 *  e.g. reopening a view that shows check-in status another device just changed —
 *  rather than waiting on the window-focus revalidation in useRevalidateOnFocus. */
export async function refreshData(): Promise<void> {
  if (!sessionCache || orgDataFetching) return;
  orgDataFetched = false;
  // An explicit refresh means "get me the truth", so skip the count probe in
  // fetchOrgLeads and pull the rows.
  leadsFullFetchAt = 0;
  if (sessionCache.role === "admin" || sessionCache.role === "event_support") await fetchAdminData();
  else if (sessionCache.role !== "promoter") await fetchSessionData();
}

/** Refetch when the tab regains focus, so multi-device changes (e.g. a staff member's
 *  new lead) show up without a full reload. Cheap SWR-style revalidation — not full
 *  realtime, but covers the common case of switching back to an already-open tab. */
function useRevalidateOnFocus() {
  useEffect(() => {
    function onFocus() {
      if (!sessionCache) return;
      orgDataFetched = false;
      ensureDataFetched();
    }
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  useEffect(() => {
    const interval = setInterval(() => {
      if (!sessionCache) return;
      orgDataFetched = false;
      ensureDataFetched();
    }, 30000);
    return () => clearInterval(interval);
  }, []);
}

function useEnsureDataFetched() {
  const session = useSyncExternalStore(subscribe, sessionSnap.client, sessionSnap.server);
  useEffect(() => {
    ensureDataFetched();
  }, [session?.id, session?.role]);
  useRevalidateOnFocus();
}

function snap<T>(getCache: () => T, seed: T) {
  return {
    client: () => {
      hydrateSession();
      return getCache();
    },
    server: () => seed,
  };
}

const dataReadySnap = snap(() => orgDataFetched, false);

/** True once the org-scoped data (events/leads/etc.) has loaded at least once for the
 *  current session. Data arrives async now (Supabase/API fetch, not synchronous
 *  localStorage) — check this before trusting a "not found" branch on first render. */
export function useDataReady() {
  useEnsureDataFetched();
  return useSyncExternalStore(subscribe, dataReadySnap.client, dataReadySnap.server);
}

const destinationsSnap = snap(() => destinationsCache, [] as Destination[]);
const universitiesSnap = snap(() => universitiesCache, [] as University[]);
const eventsSnap = snap(() => eventsCache, [] as EventRecord[]);
const toursSnap = snap(() => toursCache, [] as TourRecord[]);
const staffSnap = snap(() => staffCache, [] as StaffRecord[]);
const leadsSnap = snap(() => leadsCache, [] as LeadRecord[]);
const registrationsSnap = snap(() => registrationsCache, [] as RegistrationRecord[]);
const ticketTypesSnap = snap(() => ticketTypesCache, [] as TicketType[]);
const discountCodesSnap = snap(() => discountCodesCache, [] as DiscountCode[]);
const referralsSnap = snap(() => referralsCache, [] as ReferralPartner[]);
const eventSessionsSnap = snap(() => eventSessionsCache, [] as EventSession[]);
const eventSpeakersSnap = snap(() => eventSpeakersCache, [] as EventSpeaker[]);
const eventOneOnOneRequestsSnap = snap(() => eventOneOnOneRequestsCache, [] as EventOneOnOneRequest[]);
const eventAnnouncementsSnap = snap(() => eventAnnouncementsCache, [] as EventAnnouncement[]);
const eventGuestsSnap = snap(() => eventGuestsCache, [] as EventGuest[]);
const sessionSnap = snap<Session | null>(() => sessionCache, null);

export function useDestinations() {
  useEnsureDataFetched();
  return useSyncExternalStore(subscribe, destinationsSnap.client, destinationsSnap.server);
}
export function useUniversities() {
  useEnsureDataFetched();
  return useSyncExternalStore(subscribe, universitiesSnap.client, universitiesSnap.server);
}
export function useEvents() {
  useEnsureDataFetched();
  return useSyncExternalStore(subscribe, eventsSnap.client, eventsSnap.server);
}
export function useTours() {
  useEnsureDataFetched();
  return useSyncExternalStore(subscribe, toursSnap.client, toursSnap.server);
}
export function useStaff() {
  useEnsureDataFetched();
  return useSyncExternalStore(subscribe, staffSnap.client, staffSnap.server);
}
export function useLeads() {
  useEnsureDataFetched();
  return useSyncExternalStore(subscribe, leadsSnap.client, leadsSnap.server);
}
export function useRegistrations() {
  useEnsureDataFetched();
  return useSyncExternalStore(subscribe, registrationsSnap.client, registrationsSnap.server);
}
export function useSession() {
  return useSyncExternalStore(subscribe, sessionSnap.client, sessionSnap.server);
}
export function useTicketTypes() {
  useEnsureDataFetched();
  return useSyncExternalStore(subscribe, ticketTypesSnap.client, ticketTypesSnap.server);
}
export function useDiscountCodes() {
  useEnsureDataFetched();
  return useSyncExternalStore(subscribe, discountCodesSnap.client, discountCodesSnap.server);
}
export function useReferrals() {
  useEnsureDataFetched();
  return useSyncExternalStore(subscribe, referralsSnap.client, referralsSnap.server);
}
export function useEventSessions() {
  useEnsureDataFetched();
  return useSyncExternalStore(subscribe, eventSessionsSnap.client, eventSessionsSnap.server);
}
export function useEventSpeakers() {
  useEnsureDataFetched();
  return useSyncExternalStore(subscribe, eventSpeakersSnap.client, eventSpeakersSnap.server);
}
export function useEventOneOnOneRequests() {
  useEnsureDataFetched();
  return useSyncExternalStore(subscribe, eventOneOnOneRequestsSnap.client, eventOneOnOneRequestsSnap.server);
}
export function useEventAnnouncements() {
  useEnsureDataFetched();
  return useSyncExternalStore(subscribe, eventAnnouncementsSnap.client, eventAnnouncementsSnap.server);
}
export function useEventGuests() {
  useEnsureDataFetched();
  return useSyncExternalStore(subscribe, eventGuestsSnap.client, eventGuestsSnap.server);
}

// ---- getters (read the in-memory cache; components should prefer the hooks above so
//      they re-render on change — these are for one-off lookups inside handlers) ----

export function getDestinationById(id?: string): Destination | undefined {
  return id ? destinationsCache.find((d) => d.id === id) : undefined;
}
export function getUniversityById(id?: string): University | undefined {
  return id ? universitiesCache.find((u) => u.id === id) : undefined;
}
export function getUniversitiesForDestination(destId: string): University[] {
  return universitiesCache.filter((u) => u.destinationId === destId);
}
export function getEventById(id: string): EventRecord | undefined {
  return eventsCache.find((e) => e.id === id);
}
export function getLeadsForEvent(eventId: string): LeadRecord[] {
  return leadsCache.filter((l) => l.eventId === eventId);
}
export function getRegistrationsForEvent(eventId: string): RegistrationRecord[] {
  return registrationsCache.filter((r) => r.eventId === eventId);
}
export function getTicketTypesForEvent(eventId: string): TicketType[] {
  return ticketTypesCache.filter((t) => t.eventId === eventId);
}
export function getDiscountCodesForEvent(eventId: string): DiscountCode[] {
  return discountCodesCache.filter((d) => d.eventId === eventId);
}
export function getSessionsForEvent(eventId: string): EventSession[] {
  return eventSessionsCache.filter((s) => s.eventId === eventId).sort((a, b) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime());
}
export function getSpeakersForEvent(eventId: string): EventSpeaker[] {
  return eventSpeakersCache.filter((s) => s.eventId === eventId);
}
export function getOneOnOneRequestsForEvent(eventId: string): EventOneOnOneRequest[] {
  return eventOneOnOneRequestsCache.filter((r) => r.eventId === eventId).sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}
export function getAnnouncementsForEvent(eventId: string): EventAnnouncement[] {
  return eventAnnouncementsCache.filter((a) => a.eventId === eventId).sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}
export function getGuestsForEvent(eventId: string): EventGuest[] {
  return eventGuestsCache.filter((g) => g.eventId === eventId).sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

/** Admin-side manual check-in/undo, direct via the RLS-scoped browser client — the
 *  admin owns this org's registrations outright, unlike the door-staff flow in
 *  /api/checkin which goes through the service-role API since staff isn't a Supabase
 *  Auth user. Lets an admin mark someone checked-in from the dashboard itself instead
 *  of only via a physical scan at the door. */
export async function updateRegistrationStatus(id: string, status: RegistrationRecord["status"]): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const patch: { status: RegistrationRecord["status"]; checked_in_at: string | null; checked_in_by: string | null } = {
    status,
    checked_in_at: status === "checked_in" ? new Date().toISOString() : null,
    checked_in_by: status === "checked_in" ? sessionCache?.name || sessionCache?.id || null : null,
  };
  const { data, error } = await supabase.from("registrations").update(patch).eq("id", id).select().single();
  if (error || !data) throw new PersistError(error);
  const record = mapRegistrationRow(data);
  registrationsCache = registrationsCache.map((r) => (r.id === id ? record : r));
  emitChange();
}

/** Approve/decline/promote a pending or waitlisted registration or lead — routed
 *  through the server (unlike updateRegistrationStatus above) because it can also
 *  need to touch ticket_types.quantity_sold and send an email, both of which need
 *  the service-role client. See /api/orgs/[slug]/events/[eventId]/registrations/decision. */
export async function decideRegistration(
  orgSlug: string,
  eventId: string,
  id: string,
  kind: "registration" | "lead",
  action: "approve" | "decline" | "promote"
): Promise<RegistrationRecord["status"]> {
  const res = await fetch(`/api/orgs/${encodeURIComponent(orgSlug)}/events/${encodeURIComponent(eventId)}/registrations/decision`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id, kind, action }),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error || "Couldn't update this registration.");
  const newStatus = json.status as RegistrationRecord["status"];
  if (kind === "registration") {
    registrationsCache = registrationsCache.map((r) => (r.id === id ? { ...r, status: newStatus } : r));
  } else {
    leadsCache = leadsCache.map((l) => (l.id === id ? { ...l, status: newStatus as LeadRecord["status"] } : l));
  }
  emitChange();
  return newStatus;
}

/** Organizer self-service refund — actually reverses the Paystack charge (see
 *  /api/orgs/[slug]/events/[eventId]/registrations/refund), then marks the
 *  registration cancelled locally to match what the server just did. Physical
 *  registrations only — see that route's own doc comment for why. */
export async function refundRegistration(orgSlug: string, eventId: string, registrationId: string): Promise<void> {
  const res = await fetch(`/api/orgs/${encodeURIComponent(orgSlug)}/events/${encodeURIComponent(eventId)}/registrations/refund`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ registrationId }),
  });
  // a host error page isn't JSON; never show a parse error instead of the reason
  const json = (await res.json().catch(() => null)) as { error?: string } | null;
  if (!res.ok) throw new Error(json?.error || `Couldn't process this refund (error ${res.status}). Nothing has been cancelled; try again shortly.`);
  registrationsCache = registrationsCache.map((r) => (r.id === registrationId ? { ...r, status: "cancelled" } : r));
  emitChange();
}
export function getLeadsFiltered(eventId?: string, destId?: string, uniId?: string): LeadRecord[] {
  return leadsCache.filter((l) => {
    if (eventId && l.eventId !== eventId) return false;
    if (destId && l.destinationId !== destId) return false;
    if (uniId && l.universityId !== uniId) return false;
    return true;
  });
}

// ---- event CRUD (admin only — browser client, RLS + auto-filled organization_id) ----

function slugifyEventName(name: string) {
  return (
    name
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "event"
  );
}

/** Creates the lightweight grouping row a recurring event's occurrences all link
 *  back to via events.series_id — see migration 0063. Named after the event
 *  itself (every occurrence shares that name anyway); there's no separate
 *  series-level UI to edit this today, it exists purely for the dashboard to
 *  group and count occurrences. */
export async function addEventSeries(name: string): Promise<string> {
  const supabase = createSupabaseBrowserClient();
  const orgId = await resolveMyOrgId(supabase);
  if (!orgId) throw new PersistError(undefined);
  const { data, error } = await supabase.from("event_series").insert({ organization_id: orgId, name }).select("id").single();
  if (error || !data) throw new PersistError(error);
  return data.id;
}

/** Every new event gets a real, human-readable slug from the start (not left null
 *  until an organizer thinks to set one) — it's what makes /discover/[slug] a
 *  universal public link format. Uniqueness is global across every organization
 *  (events_slug_key, migration 0057), and this browser-side client can't read other
 *  orgs' rows to pre-check a candidate under RLS — so it just attempts the insert and
 *  retries with a numeric suffix on a real 23505 conflict, exactly like the dashboard's
 *  manual slug editor already does for the update path. */
/** Covers live in the event-media bucket at `{orgId}/covers/{eventId}.jpg`
 *  (the bucket's missing SELECT policy that made uploads fail is fixed in
 *  migration 0114). A new cover arrives as a data: URL from the wizard: the
 *  event is inserted first (its id is the file name), then the image is
 *  uploaded and the row points at the file. If the upload fails the cover is
 *  kept inline rather than lost. */
async function uploadCoverOrKeep(supabase: ReturnType<typeof createSupabaseBrowserClient>, eventId: string, dataUrl: string): Promise<string> {
  try {
    const orgId = await resolveMyOrgId(supabase);
    if (!orgId) return dataUrl;
    return await uploadEventMedia(`${orgId}/covers/${eventId}`, dataUrl);
  } catch (err) {
    console.error("[covers] upload failed, keeping the image inline:", err instanceof Error ? err.message : err);
    return dataUrl;
  }
}

export async function addEvent(input: Omit<EventRecord, "id" | "createdAt">): Promise<EventRecord> {
  const supabase = createSupabaseBrowserClient();
  const baseSlug = input.slug ? slugifyEventName(input.slug) : slugifyEventName(input.name);
  const pendingCover = input.coverImage?.startsWith("data:") ? input.coverImage : undefined;
  let candidate = baseSlug;
  for (let attempt = 1; attempt <= 6; attempt++) {
    const { data, error } = await supabase
      .from("events")
      .insert(eventToRow({ ...input, coverImage: pendingCover ? undefined : input.coverImage, slug: candidate }))
      .select()
      .single();
    if (data) {
      let row = data;
      if (pendingCover) {
        const url = await uploadCoverOrKeep(supabase, data.id, pendingCover);
        const { data: withCover } = await supabase.from("events").update({ cover_image: url }).eq("id", data.id).select().single();
        if (withCover) row = withCover;
      }
      const record = mapEventRow(row);
      eventsCache = [...eventsCache, record];
      emitChange();
      return record;
    }
    if (error?.code === "23505" && error.message.includes("slug") && attempt < 6) {
      candidate = `${baseSlug}-${attempt + 1}`;
      continue;
    }
    throw new PersistError(error);
  }
  throw new PersistError(undefined);
}
export async function updateEvent(id: string, patch: Partial<Omit<EventRecord, "id" | "createdAt">>): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const existing = eventsCache.find((e) => e.id === id);
  let finalPatch = patch;
  // the edit form resubmits the cover unchanged; only act on a real change
  if (patch.coverImage !== undefined && patch.coverImage !== existing?.coverImage) {
    if (patch.coverImage?.startsWith("data:")) {
      finalPatch = { ...patch, coverImage: await uploadCoverOrKeep(supabase, id, patch.coverImage) };
    } else if (existing?.coverImage && isEventMediaUrl(existing.coverImage)) {
      // cleared, or replaced by a pasted link: the old file isn't used any more
      const orgId = await resolveMyOrgId(supabase);
      if (orgId) await deleteEventMedia(`${orgId}/covers/${id}`);
    }
  }
  const { data, error } = await supabase.from("events").update(eventToRow(finalPatch)).eq("id", id).select().single();
  if (error || !data) throw new PersistError(error);
  const record = mapEventRow(data);
  eventsCache = eventsCache.map((e) => (e.id === id ? record : e));
  emitChange();
}

/** Clones an event's full configuration — venue, cover image, description,
 *  ticket types, discount codes, and (deep-copied, not shared — see the note
 *  below) its destinations/universities — as a new event, deliberately not its
 *  leads or registrations, since those belong to the original fair, not the copy.
 *
 *  Destinations/universities are deep-copied into fresh rows owned by the new
 *  event, via the same logic as copyDestinationsFromEvent, rather than the old
 *  behavior of carrying the source's `destinationIds` array over unchanged. That
 *  old behavior silently created a duplicate event whose "own" destinations were
 *  actually still owned by the SOURCE event — invisible in the UI (both events'
 *  Universities tabs looked identical) but with a real, dangerous consequence:
 *  deleting a destination from the DUPLICATE's Universities tab deleted the
 *  SOURCE event's own row, cascading to delete every lead the source event had
 *  ever collected under it — confirmed as the actual root cause of a real
 *  ~190-lead loss on a published event that had been used as a duplication
 *  source. Every event created by this function from here on owns 100%
 *  independent destination/university rows, so editing or deleting anything on
 *  it can never again reach into another event's data. */
export async function duplicateEvent(
  id: string,
  overrides: Partial<Pick<EventRecord, "name" | "date" | "endDate" | "startTime" | "endTime" | "location" | "venue" | "tourId" | "published">> = {}
): Promise<EventRecord | undefined> {
  const source = eventsCache.find((e) => e.id === id);
  if (!source) return undefined;
  // Cleared, not carried over — otherwise addEvent would try to reuse the source
  // event's own slug as its base candidate instead of deriving a fresh one from
  // the "(Copy)" name. staffCheckinSlug/repCheckinSlug are cleared for the same
  // reason (each has its own unique constraint, and addEvent's retry-on-
  // conflict logic only ever varies `slug`) — the copy just falls back to its
  // own id for check-in links until the organizer sets new ones. destinationIds
  // starts empty — copyDestinationsFromEvent below populates it with the new,
  // independently-owned copies once they exist, never the source's own ids.
  let created = await addEvent({
    ...source,
    name: `${source.name} (Copy)`,
    published: true,
    ...overrides,
    slug: undefined,
    staffCheckinSlug: undefined,
    repCheckinSlug: undefined,
    destinationIds: [],
  });
  // addEvent just carried over the source's cover image *URL* unchanged (it only
  // uploads when handed a data: URL) — so at this point both events point at the
  // same underlying file. Give the copy its own file so deleting either event
  // later can't break the other's cover image.
  if (source.coverImage && isEventMediaUrl(source.coverImage)) {
    const supabase = createSupabaseBrowserClient();
    const orgId = await resolveMyOrgId(supabase);
    if (orgId) {
      const url = await copyEventMedia(`${orgId}/covers/${source.id}`, `${orgId}/covers/${created.id}`);
      if (url) {
        // A direct row patch, not updateEvent(...) — its cleanup heuristic assumes
        // an event's previous cover lives at its own `{orgId}/covers/{id}` path,
        // which isn't true here: the "previous" value is the source event's URL,
        // and the file at this event's own path is the copy we just made above,
        // not something to delete.
        await supabase.from("events").update({ cover_image: url }).eq("id", created.id);
        created = { ...created, coverImage: url };
        eventsCache = eventsCache.map((e) => (e.id === created.id ? created : e));
      }
    }
  }

  if (source.destinationIds.length > 0) {
    await copyDestinationsFromEvent(source.id, created.id);
    created = eventsCache.find((e) => e.id === created.id) ?? created;
  }

  const sourceTicketTypes = ticketTypesCache.filter((t) => t.eventId === source.id);
  const ticketTypeIdMap = new Map<string, string>();
  for (const t of sourceTicketTypes) {
    const copy = await addTicketType({
      eventId: created.id,
      name: t.name,
      description: t.description,
      priceNaira: t.priceNaira,
      quantityAvailable: t.quantityAvailable,
      groupSize: t.groupSize ?? 1,
      salesStart: t.salesStart,
      salesEnd: t.salesEnd,
    });
    ticketTypeIdMap.set(t.id, copy.id);
  }

  const sourceDiscountCodes = discountCodesCache.filter((d) => d.eventId === source.id);
  for (const d of sourceDiscountCodes) {
    await addDiscountCode({
      eventId: created.id,
      code: d.code,
      discountType: d.discountType,
      discountValue: d.discountValue,
      ticketTypeIds: d.ticketTypeIds ? d.ticketTypeIds.map((tid) => ticketTypeIdMap.get(tid)).filter((v): v is string => !!v) : d.ticketTypeIds,
      perCustomerLimit: d.perCustomerLimit,
      maxUses: d.maxUses,
      minSpendNaira: d.minSpendNaira,
      maxDiscountNaira: d.maxDiscountNaira,
      startsAt: d.startsAt,
      endsAt: d.endsAt,
    });
  }

  emitChange();
  return created;
}

/** Deletes an event and, via the DB's cascading foreign key, every lead collected for
 *  it — irreversible. Any staff assigned to it just have their event unset, they aren't
 *  deleted. Callers must confirm with the admin before calling this. */
export async function deleteEvent(id: string): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const orgId = await resolveMyOrgId(supabase);
  const ownSpeakerIds = eventSpeakersCache.filter((s) => s.eventId === id).map((s) => s.id);
  const { error } = await supabase.from("events").delete().eq("id", id);
  if (error) throw new PersistError(error);
  if (orgId) {
    await Promise.all([deleteEventMedia(`${orgId}/covers/${id}`), ...ownSpeakerIds.map((sid) => deleteEventMedia(`${orgId}/speakers/${sid}`))]);
  }
  eventsCache = eventsCache.filter((e) => e.id !== id);
  leadsCache = leadsCache.filter((l) => l.eventId !== id);
  registrationsCache = registrationsCache.filter((r) => r.eventId !== id);
  ticketTypesCache = ticketTypesCache.filter((t) => t.eventId !== id);
  discountCodesCache = discountCodesCache.filter((d) => d.eventId !== id);
  eventSessionsCache = eventSessionsCache.filter((s) => s.eventId !== id);
  eventSpeakersCache = eventSpeakersCache.filter((s) => s.eventId !== id);
  eventAnnouncementsCache = eventAnnouncementsCache.filter((a) => a.eventId !== id);
  emitChange();
}

// ---- ticket type CRUD (admin only — browser client, RLS + auto-filled organization_id) ----

export async function addTicketType(input: Omit<TicketType, "id" | "createdAt" | "quantitySold">): Promise<TicketType> {
  const supabase = createSupabaseBrowserClient();
  const { data, error } = await supabase.from("ticket_types").insert(ticketTypeToRow(input)).select().single();
  if (error || !data) throw new PersistError(error);
  const record = mapTicketTypeRow(data);
  ticketTypesCache = [...ticketTypesCache, record];
  emitChange();
  return record;
}
export async function updateTicketType(id: string, patch: Partial<Omit<TicketType, "id" | "createdAt" | "quantitySold">>): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const { data, error } = await supabase.from("ticket_types").update(ticketTypeToRow(patch)).eq("id", id).select().single();
  if (error || !data) throw new PersistError(error);
  const record = mapTicketTypeRow(data);
  ticketTypesCache = ticketTypesCache.map((t) => (t.id === id ? record : t));
  emitChange();
}
export async function deleteTicketType(id: string): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const { error } = await supabase.from("ticket_types").delete().eq("id", id);
  if (error) throw new PersistError(error);
  ticketTypesCache = ticketTypesCache.filter((t) => t.id !== id);
  emitChange();
}

// ---- discount code CRUD (admin only — browser client, RLS + auto-filled organization_id) ----

// ---- referral partners ----

function referralToRow(p: Partial<Omit<ReferralPartner, "id" | "createdAt" | "clickCount">>) {
  const row: Record<string, unknown> = {};
  if (p.eventId !== undefined) row.event_id = p.eventId;
  if (p.code !== undefined) row.code = p.code.trim();
  if (p.partnerName !== undefined) row.partner_name = p.partnerName.trim();
  if (p.partnerEmail !== undefined) row.partner_email = p.partnerEmail?.trim() || null;
  if (p.partnerPhone !== undefined) row.partner_phone = p.partnerPhone?.trim() || null;
  if (p.commissionType !== undefined) row.commission_type = p.commissionType;
  if (p.commissionRate !== undefined) row.commission_rate = p.commissionRate;
  if (p.isActive !== undefined) row.is_active = p.isActive;
  if (p.notes !== undefined) row.notes = p.notes?.trim() || null;
  return row;
}

export async function addReferral(input: Omit<ReferralPartner, "id" | "createdAt" | "clickCount">): Promise<ReferralPartner> {
  const supabase = createSupabaseBrowserClient();
  const { data, error } = await supabase.from("event_referrals").insert(referralToRow(input)).select().single();
  if (error || !data) throw new PersistError(error);
  const record = mapReferralRow(data);
  referralsCache = [...referralsCache, record];
  emitChange();
  return record;
}

export async function updateReferral(
  id: string,
  patch: Partial<Omit<ReferralPartner, "id" | "createdAt" | "clickCount">>
): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const { data, error } = await supabase.from("event_referrals").update(referralToRow(patch)).eq("id", id).select().single();
  if (error || !data) throw new PersistError(error);
  const record = mapReferralRow(data);
  referralsCache = referralsCache.map((r) => (r.id === id ? record : r));
  emitChange();
}

/** Deleting a partner leaves their attributed rows in place (the FK is ON DELETE
 *  SET NULL), so the registrations and payments survive — only the credit for
 *  them is lost. Deactivating is almost always what the organizer wants. */
export async function deleteReferral(id: string): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const { error } = await supabase.from("event_referrals").delete().eq("id", id);
  if (error) throw new PersistError(error);
  referralsCache = referralsCache.filter((r) => r.id !== id);
  emitChange();
}

/** Per-partner totals for one event, read straight from the database rather than
 *  from the dashboard caches: money lives on paystack_transactions, which the
 *  admin store never loads, and only settled ('success') ticket purchases count. */
export async function fetchReferralTallies(eventId: string): Promise<Record<string, ReferralTally>> {
  const supabase = createSupabaseBrowserClient();
  const [regRes, leadRes, txnRes] = await Promise.all([
    fetchAllRows<{ referral_id: string | null }>((from, to) =>
      supabase.from("registrations").select("referral_id").eq("event_id", eventId).not("referral_id", "is", null).order("id").range(from, to)
    ),
    fetchAllRows<{ referral_id: string | null }>((from, to) =>
      supabase.from("leads").select("referral_id").eq("event_id", eventId).not("referral_id", "is", null).order("id").range(from, to)
    ),
    fetchAllRows<{ id: string; referral_id: string | null; amount_naira: number | string | null; net_amount_naira: number | string | null }>((from, to) =>
      supabase
        .from("paystack_transactions")
        .select("id, referral_id, amount_naira, net_amount_naira")
        .eq("event_id", eventId)
        .eq("purpose", "ticket_purchase")
        .eq("status", "success")
        .not("referral_id", "is", null)
        .order("id")
        .range(from, to)
    ),
  ]);

  const tallies: Record<string, ReferralTally> = {};
  const bucket = (id: string) =>
    (tallies[id] ??= { registrations: 0, paidTickets: 0, grossNaira: 0, netNaira: 0, commissionNaira: 0 });

  for (const r of [...regRes.data, ...leadRes.data]) {
    if (r.referral_id) bucket(r.referral_id).registrations++;
  }
  for (const t of txnRes.data) {
    if (!t.referral_id) continue;
    const b = bucket(t.referral_id);
    b.paidTickets++;
    b.grossNaira += Number(t.amount_naira) || 0;
    // net_amount_naira is only backfilled for settled sales; fall back to gross
    // so a missing value under-reports the fee rather than the revenue.
    b.netNaira += Number(t.net_amount_naira ?? t.amount_naira) || 0;
  }

  for (const [id, tally] of Object.entries(tallies)) {
    const partner = referralsCache.find((r) => r.id === id);
    tally.commissionNaira = partner && !partner.promoterId ? commissionFor(partner, tally) : 0;
  }

  // Marketplace promoters: what eventbuddy actually moved to them in the ledger
  // (net of refund reversals), with the event's cap applied, rather than an
  // estimate from the rate.
  const promoterRefIds = new Set(referralsCache.filter((r) => r.promoterId).map((r) => r.id));
  const promoterTxns = txnRes.data.filter((t) => t.referral_id && promoterRefIds.has(t.referral_id));
  if (promoterTxns.length) {
    const refByTxn = new Map(promoterTxns.map((t) => [t.id, t.referral_id!]));
    const { data: lines } = await supabase
      .from("ledger_entries")
      .select("transaction_id, amount_naira")
      .in("transaction_id", [...refByTxn.keys()])
      .in("kind", ["commission", "commission_refund"]);
    for (const l of lines ?? []) {
      const ref = refByTxn.get(l.transaction_id as string);
      if (ref) bucket(ref).commissionNaira += -Number(l.amount_naira);
    }
  }
  return tallies;
}

export async function addDiscountCode(input: Omit<DiscountCode, "id" | "createdAt" | "usesCount">): Promise<DiscountCode> {
  const supabase = createSupabaseBrowserClient();
  const { data, error } = await supabase.from("discount_codes").insert(discountCodeToRow(input)).select().single();
  if (error || !data) throw new PersistError(error);
  const record = mapDiscountCodeRow(data);
  discountCodesCache = [...discountCodesCache, record];
  emitChange();
  return record;
}
export async function updateDiscountCode(id: string, patch: Partial<Omit<DiscountCode, "id" | "createdAt" | "usesCount">>): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const { data, error } = await supabase.from("discount_codes").update(discountCodeToRow(patch)).eq("id", id).select().single();
  if (error || !data) throw new PersistError(error);
  const record = mapDiscountCodeRow(data);
  discountCodesCache = discountCodesCache.map((d) => (d.id === id ? record : d));
  emitChange();
}
export async function deleteDiscountCode(id: string): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const { error } = await supabase.from("discount_codes").delete().eq("id", id);
  if (error) throw new PersistError(error);
  discountCodesCache = discountCodesCache.filter((d) => d.id !== id);
  emitChange();
}

// ---- event sessions / speakers / announcements CRUD (admin only — browser client,
//      RLS + auto-filled organization_id; see 0035_event_hub.sql) ----

/** Re-reads sessions, the speaker roster, and the session<->speaker links together and
 *  rebuilds both caches — simpler and less error-prone than hand-patching the
 *  denormalized speaker name/photo copied onto each EventSession's speakers array,
 *  and cheap since these tables are small and bounded per event. */
async function refetchSessionsAndSpeakers(): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const orgId = await resolveMyOrgId(supabase);
  if (!orgId) return;
  const [sessionRes, speakerRes, sessionSpeakerRes] = await Promise.all([
    supabase.from("event_sessions").select("*").eq("organization_id", orgId),
    supabase.from("event_speakers").select("*").eq("organization_id", orgId),
    supabase.from("event_session_speakers").select("*"),
  ]);
  eventSpeakersCache = (speakerRes.data ?? []).map(mapEventSpeakerRow);
  const speakersById = new Map(eventSpeakersCache.map((s) => [s.id, s]));
  const ownSessionIds = new Set((sessionRes.data ?? []).map((s: { id: string }) => s.id));
  const sessionSpeakersById = new Map<string, SessionSpeaker[]>();
  for (const link of (sessionSpeakerRes.data ?? []) as { id: string; session_id: string; speaker_id: string; role: string }[]) {
    if (!ownSessionIds.has(link.session_id)) continue;
    const speaker = speakersById.get(link.speaker_id);
    if (!speaker) continue;
    const arr = sessionSpeakersById.get(link.session_id) ?? [];
    arr.push({ assignmentId: link.id, speakerId: link.speaker_id, name: speaker.name, photoUrl: speaker.photoUrl, role: link.role as SessionSpeaker["role"] });
    sessionSpeakersById.set(link.session_id, arr);
  }
  eventSessionsCache = (sessionRes.data ?? []).map((s) => mapEventSessionRow(s, sessionSpeakersById.get(s.id) ?? []));
  emitChange();
}

export async function addEventSession(input: Omit<EventSession, "id" | "createdAt" | "speakers">): Promise<EventSession> {
  const supabase = createSupabaseBrowserClient();
  const { data, error } = await supabase.from("event_sessions").insert(eventSessionToRow(input)).select().single();
  if (error || !data) throw new PersistError(error);
  const record = mapEventSessionRow(data, []);
  eventSessionsCache = [...eventSessionsCache, record];
  emitChange();
  return record;
}
export async function updateEventSession(id: string, patch: Partial<Omit<EventSession, "id" | "createdAt" | "speakers">>): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const { data, error } = await supabase.from("event_sessions").update(eventSessionToRow(patch)).eq("id", id).select().single();
  if (error || !data) throw new PersistError(error);
  const existingSpeakers = eventSessionsCache.find((s) => s.id === id)?.speakers ?? [];
  const record = mapEventSessionRow(data, existingSpeakers);
  eventSessionsCache = eventSessionsCache.map((s) => (s.id === id ? record : s));
  emitChange();
}
export async function deleteEventSession(id: string): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const { error } = await supabase.from("event_sessions").delete().eq("id", id);
  if (error) throw new PersistError(error);
  eventSessionsCache = eventSessionsCache.filter((s) => s.id !== id);
  emitChange();
}

export async function addEventSpeaker(input: Omit<EventSpeaker, "id" | "createdAt">): Promise<EventSpeaker> {
  const supabase = createSupabaseBrowserClient();
  // Same reasoning as addEvent's pendingCoverImage: no speaker id exists to build
  // the `{orgId}/speakers/{speakerId}` path until after the insert.
  const pendingPhoto = input.photoUrl?.startsWith("data:") ? input.photoUrl : undefined;
  const insertInput = pendingPhoto ? { ...input, photoUrl: undefined } : input;
  const { data, error } = await supabase.from("event_speakers").insert(eventSpeakerToRow(insertInput)).select().single();
  if (error || !data) throw new PersistError(error);
  let record = mapEventSpeakerRow(data);
  if (pendingPhoto) {
    const orgId = await resolveMyOrgId(supabase);
    if (orgId) {
      const url = await uploadEventMedia(`${orgId}/speakers/${record.id}`, pendingPhoto);
      await supabase.from("event_speakers").update({ photo_url: url }).eq("id", record.id);
      record = { ...record, photoUrl: url };
    }
  }
  eventSpeakersCache = [...eventSpeakersCache, record];
  emitChange();
  return record;
}
export async function updateEventSpeaker(id: string, patch: Partial<Omit<EventSpeaker, "id" | "createdAt">>): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const existing = eventSpeakersCache.find((s) => s.id === id);
  let finalPatch = patch;
  // Gated on the value actually changing — see the matching comment in
  // updateEvent above; the speaker edit form resubmits photoUrl unchanged too.
  if (patch.photoUrl !== undefined && patch.photoUrl !== existing?.photoUrl) {
    if (patch.photoUrl.startsWith("data:")) {
      const orgId = await resolveMyOrgId(supabase);
      if (orgId) {
        const url = await uploadEventMedia(`${orgId}/speakers/${id}`, patch.photoUrl);
        finalPatch = { ...patch, photoUrl: url };
      }
    } else if (existing?.photoUrl && isEventMediaUrl(existing.photoUrl)) {
      const orgId = await resolveMyOrgId(supabase);
      if (orgId) await deleteEventMedia(`${orgId}/speakers/${id}`);
    }
  }
  const { error } = await supabase.from("event_speakers").update(eventSpeakerToRow(finalPatch)).eq("id", id);
  if (error) throw new PersistError(error);
  // A speaker's name/photo is denormalized onto every session they're assigned to —
  // refetch rather than hand-patch every affected EventSession.speakers entry.
  await refetchSessionsAndSpeakers();
}
export async function deleteEventSpeaker(id: string): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const orgId = await resolveMyOrgId(supabase);
  const { error } = await supabase.from("event_speakers").delete().eq("id", id);
  if (error) throw new PersistError(error);
  if (orgId) await deleteEventMedia(`${orgId}/speakers/${id}`);
  await refetchSessionsAndSpeakers();
}

/** Organizer-side update once they've worked out the matching themselves — sets
 *  status and/or the free-text assignment (booth/room/stand/speaker). Nothing here
 *  ever creates a request; those only ever come from the public interest-request
 *  route (see /api/orgs/[slug]/events/[eventId]/one-on-one/request). */
export async function updateOneOnOneRequest(id: string, patch: { status?: EventOneOnOneRequest["status"]; assignment?: string }): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const row: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (patch.status !== undefined) row.status = patch.status;
  if (patch.assignment !== undefined) row.assignment = patch.assignment || null;
  const { data, error } = await supabase.from("event_one_on_one_requests").update(row).eq("id", id).select().single();
  if (error || !data) throw new PersistError(error);
  const record = mapEventOneOnOneRequestRow(data);
  eventOneOnOneRequestsCache = eventOneOnOneRequestsCache.map((r) => (r.id === id ? record : r));
  emitChange();
}

/** Patches the client cache after a successful notify-attendee call (see
 *  /api/orgs/[slug]/events/[eventId]/one-on-one/[requestId]/notify) — that route
 *  does the actual write server-side (it needs the service-role client to send the
 *  email), so this just reflects the result the route already confirmed. */
export function markOneOnOneRequestNotified(id: string, notifiedAt: string): void {
  eventOneOnOneRequestsCache = eventOneOnOneRequestsCache.map((r) => (r.id === id ? { ...r, notifiedAt } : r));
  emitChange();
}

export async function assignSpeakerToSession(sessionId: string, speakerId: string, role: SessionSpeaker["role"]): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const { error } = await supabase.from("event_session_speakers").insert({ session_id: sessionId, speaker_id: speakerId, role });
  if (error) throw new PersistError(error);
  await refetchSessionsAndSpeakers();
}
export async function removeSpeakerFromSession(assignmentId: string): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const { error } = await supabase.from("event_session_speakers").delete().eq("id", assignmentId);
  if (error) throw new PersistError(error);
  await refetchSessionsAndSpeakers();
}

export async function addAnnouncement(input: Omit<EventAnnouncement, "id" | "createdAt">): Promise<EventAnnouncement> {
  const supabase = createSupabaseBrowserClient();
  const { data, error } = await supabase.from("event_announcements").insert(eventAnnouncementToRow(input)).select().single();
  if (error || !data) throw new PersistError(error);
  const record = mapEventAnnouncementRow(data);
  eventAnnouncementsCache = [...eventAnnouncementsCache, record];
  emitChange();
  return record;
}
export async function updateAnnouncement(id: string, patch: Partial<Omit<EventAnnouncement, "id" | "createdAt">>): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const { data, error } = await supabase.from("event_announcements").update(eventAnnouncementToRow(patch)).eq("id", id).select().single();
  if (error || !data) throw new PersistError(error);
  const record = mapEventAnnouncementRow(data);
  eventAnnouncementsCache = eventAnnouncementsCache.map((a) => (a.id === id ? record : a));
  emitChange();
}
export async function deleteAnnouncement(id: string): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const { error } = await supabase.from("event_announcements").delete().eq("id", id);
  if (error) throw new PersistError(error);
  eventAnnouncementsCache = eventAnnouncementsCache.filter((a) => a.id !== id);
  emitChange();
}

export async function addEventGuest(input: Omit<EventGuest, "id" | "createdAt" | "status" | "registrationId" | "invitedAt" | "respondedAt">): Promise<EventGuest> {
  const supabase = createSupabaseBrowserClient();
  const { data, error } = await supabase.from("event_guests").insert(eventGuestToRow(input)).select().single();
  if (error || !data) throw new PersistError(error);
  const record = mapEventGuestRow(data);
  eventGuestsCache = [record, ...eventGuestsCache];
  emitChange();
  return record;
}
/** CSV/bulk-paste import — same shape as a single add, just N rows in one insert
 *  so a 200-guest list doesn't fire 200 round trips. */
export async function bulkAddEventGuests(eventId: string, guests: { fullName: string; email: string; phone?: string; plusOnesAllowed?: number }[]): Promise<EventGuest[]> {
  const supabase = createSupabaseBrowserClient();
  const rows = guests.map((g) => eventGuestToRow({ eventId, fullName: g.fullName, email: g.email, phone: g.phone, plusOnesAllowed: g.plusOnesAllowed ?? 0 }));
  const { data, error } = await supabase.from("event_guests").insert(rows).select();
  if (error) throw new PersistError(error);
  const records = (data ?? []).map(mapEventGuestRow);
  eventGuestsCache = [...records, ...eventGuestsCache];
  emitChange();
  return records;
}
/** Re-reads one event's guests (e.g. after the server confirmed them), whatever
 *  else is loading: a general refresh skips while another fetch is running. */
export async function reloadEventGuests(eventId: string): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const { data, error } = await supabase.from("event_guests").select("*").eq("event_id", eventId);
  if (error) throw new PersistError(error);
  const fresh = (data ?? []).map(mapEventGuestRow);
  eventGuestsCache = [...fresh, ...eventGuestsCache.filter((g) => g.eventId !== eventId)];
  emitChange();
}
export async function deleteEventGuest(id: string): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const { error } = await supabase.from("event_guests").delete().eq("id", id);
  if (error) throw new PersistError(error);
  eventGuestsCache = eventGuestsCache.filter((g) => g.id !== id);
  emitChange();
}
/** Patches invitedAt locally after /guests/invite succeeds — that route runs
 *  server-side (it sends real email via Resend) and returns which guest ids it
 *  actually sent to, so the UI reflects "invited" without a full refetch. */
export function markGuestsInvited(guestIds: string[]): void {
  const now = new Date().toISOString();
  const ids = new Set(guestIds);
  eventGuestsCache = eventGuestsCache.map((g) => (ids.has(g.id) ? { ...g, invitedAt: now } : g));
  emitChange();
}

// ---- Q&A moderation (admin only) — deliberately NOT part of the cached/reactive
//      store above: question volume is unbounded (unlike sessions/speakers), and the
//      moderation queue needs its own frequent polling for freshness anyway, so a
//      component-local fetch is simpler than keeping a global cache current. ----

function mapEventQuestionRow(q: {
  id: string;
  event_id: string;
  session_id: string | null;
  speaker_id: string | null;
  asked_by_name: string;
  question_text: string;
  status: string;
  upvote_count: number;
  created_at: string;
}): EventQuestion {
  return {
    id: q.id,
    eventId: q.event_id,
    sessionId: q.session_id ?? undefined,
    speakerId: q.speaker_id ?? undefined,
    askedByName: q.asked_by_name,
    questionText: q.question_text,
    status: q.status as EventQuestion["status"],
    upvoteCount: q.upvote_count,
    createdAt: q.created_at,
  };
}

export async function listEventQuestions(eventId: string): Promise<EventQuestion[]> {
  const supabase = createSupabaseBrowserClient();
  const orgId = await resolveMyOrgId(supabase);
  if (!orgId) return [];
  const { data, error } = await supabase
    .from("event_questions")
    .select("*")
    .eq("event_id", eventId)
    .eq("organization_id", orgId)
    .order("created_at", { ascending: false });
  if (error) throw new PersistError(error);
  return (data ?? []).map(mapEventQuestionRow);
}
export async function moderateQuestion(id: string, status: EventQuestion["status"]): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const { error } = await supabase.from("event_questions").update({ status, moderated_at: new Date().toISOString() }).eq("id", id);
  if (error) throw new PersistError(error);
}

// ---- live polls (admin only) — same on-demand, not-globally-cached treatment as
//      Q&A above, for the same reason (needs its own frequent polling anyway). ----

function mapEventPollRow(
  p: { id: string; event_id: string; session_id: string | null; question: string; status: string; created_at: string },
  options: { id: string; label: string; vote_count: number }[]
): EventPoll {
  return {
    id: p.id,
    eventId: p.event_id,
    sessionId: p.session_id ?? undefined,
    question: p.question,
    status: p.status as PollStatus,
    options: options.map((o) => ({ id: o.id, label: o.label, voteCount: o.vote_count })),
    createdAt: p.created_at,
  };
}

export async function listEventPolls(eventId: string): Promise<EventPoll[]> {
  const supabase = createSupabaseBrowserClient();
  const orgId = await resolveMyOrgId(supabase);
  if (!orgId) return [];
  const pollRes = await supabase
    .from("event_polls")
    .select("*")
    .eq("event_id", eventId)
    .eq("organization_id", orgId)
    .order("created_at", { ascending: false });
  if (pollRes.error) throw new PersistError(pollRes.error);
  const pollIds = (pollRes.data ?? []).map((p) => p.id);
  // Scoped via the already org-verified poll ids above, rather than a bare
  // unfiltered select — event_poll_options has no organization_id column of its
  // own to filter by directly.
  const optionRes = pollIds.length
    ? await supabase.from("event_poll_options").select("*").in("poll_id", pollIds).order("position", { ascending: true })
    : { data: [], error: null };
  if (optionRes.error) throw new PersistError(optionRes.error);
  const optionsByPoll = new Map<string, { id: string; label: string; vote_count: number }[]>();
  for (const o of (optionRes.data ?? []) as { id: string; poll_id: string; label: string; vote_count: number }[]) {
    const arr = optionsByPoll.get(o.poll_id) ?? [];
    arr.push(o);
    optionsByPoll.set(o.poll_id, arr);
  }
  return (pollRes.data ?? []).map((p) => mapEventPollRow(p, optionsByPoll.get(p.id) ?? []));
}

export async function createPoll(input: { eventId: string; sessionId?: string; question: string; options: string[] }): Promise<EventPoll> {
  const supabase = createSupabaseBrowserClient();
  const { data: poll, error: pollError } = await supabase
    .from("event_polls")
    .insert({ event_id: input.eventId, session_id: input.sessionId || null, question: input.question, status: "draft" })
    .select()
    .single();
  if (pollError || !poll) throw new PersistError(pollError);
  const { data: options, error: optionError } = await supabase
    .from("event_poll_options")
    .insert(input.options.map((label, i) => ({ poll_id: poll.id, label, position: i })))
    .select();
  if (optionError) throw new PersistError(optionError);
  return mapEventPollRow(poll, (options ?? []).map((o) => ({ ...o, vote_count: 0 })));
}
export async function updatePollStatus(id: string, status: PollStatus): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const { error } = await supabase.from("event_polls").update({ status }).eq("id", id);
  if (error) throw new PersistError(error);
}
export async function deletePoll(id: string): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const { error } = await supabase.from("event_polls").delete().eq("id", id);
  if (error) throw new PersistError(error);
}

/** On-demand, not cached like the rest of this file — a code's redemption history
 *  is only ever looked at when an admin explicitly opens it, so there's no reason to
 *  keep every org's full transaction history in memory alongside everything else.
 *  Reads paystack_transactions directly (RLS already scopes it to the caller's own
 *  org — see paystack_transactions_select_own_org) rather than a separate table,
 *  since "who used this code" is just its own successful transactions. */
export async function getDiscountCodeRedemptions(discountCodeId: string): Promise<DiscountRedemption[]> {
  const supabase = createSupabaseBrowserClient();
  const orgId = await resolveMyOrgId(supabase);
  if (!orgId) return [];
  const { data, error } = await supabase
    .from("paystack_transactions")
    .select("amount_naira, verified_at, created_at, registrant_data")
    .eq("discount_code_id", discountCodeId)
    .eq("organization_id", orgId)
    .eq("status", "success")
    .order("verified_at", { ascending: false });
  if (error) throw new PersistError(error);
  return (data ?? []).map((t) => {
    const info = t.registrant_data as { firstName?: string; lastName?: string; email?: string } | null;
    return {
      fullName: info ? `${info.firstName ?? ""} ${info.lastName ?? ""}`.trim() : "—",
      email: info?.email ?? "—",
      amountPaidNaira: Number(t.amount_naira),
      purchasedAt: t.verified_at ?? t.created_at,
    };
  });
}

/** On-demand, not cached — every paid-ticket checkout attempt for one event,
 *  successful or not. Feeds both the Tickets tab's sales-overview totals
 *  (filter to status === "success") and its abandoned-checkout list (filter to
 *  status === "pending") from a single query, same RLS-scoped read pattern as
 *  getDiscountCodeRedemptions above. */
export async function getEventTicketTransactions(eventId: string): Promise<TicketPurchaseAttempt[]> {
  const supabase = createSupabaseBrowserClient();
  const orgId = await resolveMyOrgId(supabase);
  if (!orgId) return [];
  const { data, error } = await supabase
    .from("paystack_transactions")
    .select("ticket_type_id, discount_code_id, amount_naira, status, created_at, registrant_data")
    .eq("event_id", eventId)
    .eq("organization_id", orgId)
    .eq("purpose", "ticket_purchase")
    .order("created_at", { ascending: false });
  if (error) throw new PersistError(error);
  return (data ?? []).map((t) => {
    const info = t.registrant_data as { firstName?: string; lastName?: string; email?: string } | null;
    return {
      ticketTypeId: t.ticket_type_id,
      discountCodeId: t.discount_code_id,
      amountNaira: Number(t.amount_naira),
      status: t.status as TicketPurchaseAttempt["status"],
      fullName: info ? `${info.firstName ?? ""} ${info.lastName ?? ""}`.trim() : "—",
      email: info?.email ?? "—",
      createdAt: t.created_at,
    };
  });
}

/** On-demand, not cached — an org-wide, all-time roll-up of every successful ticket
 *  sale: gross revenue, eventbuddy's fee, and what actually settled to the organizer's
 *  bank (Paystack pays this out automatically via the subaccount split at charge time —
 *  see paystack.ts — so this is a ledger view, not a held balance). Reads the
 *  platform_fee_naira/net_amount_naira columns directly (populated at finalize time by
 *  finalizePaystackTransaction) rather than re-parsing the raw Paystack payload on
 *  every render, the way the platform admin dashboard's older commission math does. */
export async function getLedgerSummary(): Promise<LedgerSummary> {
  const empty: LedgerSummary = { totalGrossNaira: 0, totalFeeNaira: 0, totalNetNaira: 0, salesCount: 0, events: [], recentTransactions: [] };
  const supabase = createSupabaseBrowserClient();
  const orgId = await resolveMyOrgId(supabase);
  if (!orgId) return empty;

  const { data, error } = await supabase
    .from("paystack_transactions")
    .select("id, event_id, amount_naira, platform_fee_naira, net_amount_naira, created_at")
    .eq("organization_id", orgId)
    .eq("purpose", "ticket_purchase")
    .eq("status", "success")
    .order("created_at", { ascending: false });
  if (error) throw new PersistError(error);
  if (!data || data.length === 0) return empty;

  const eventIds = Array.from(new Set(data.map((t) => t.event_id)));
  const { data: eventRows } = await supabase.from("events").select("id, name").in("id", eventIds);
  const eventNames = new Map((eventRows ?? []).map((e) => [e.id, e.name]));

  const byEvent = new Map<string, { grossNaira: number; feeNaira: number; netNaira: number; salesCount: number }>();
  let totalGrossNaira = 0;
  let totalFeeNaira = 0;
  let totalNetNaira = 0;
  for (const t of data) {
    const gross = Number(t.amount_naira);
    const fee = Number(t.platform_fee_naira ?? 0);
    const net = Number(t.net_amount_naira ?? gross - fee);
    totalGrossNaira += gross;
    totalFeeNaira += fee;
    totalNetNaira += net;
    const bucket = byEvent.get(t.event_id) ?? { grossNaira: 0, feeNaira: 0, netNaira: 0, salesCount: 0 };
    bucket.grossNaira += gross;
    bucket.feeNaira += fee;
    bucket.netNaira += net;
    bucket.salesCount += 1;
    byEvent.set(t.event_id, bucket);
  }

  return {
    totalGrossNaira,
    totalFeeNaira,
    totalNetNaira,
    salesCount: data.length,
    events: Array.from(byEvent.entries())
      .map(([eventId, b]) => ({ eventId, eventName: eventNames.get(eventId) ?? "Deleted event", ...b }))
      .sort((a, b) => b.grossNaira - a.grossNaira),
    recentTransactions: data.slice(0, 20).map((t) => ({
      id: t.id,
      eventName: eventNames.get(t.event_id) ?? "Deleted event",
      amountNaira: Number(t.amount_naira),
      platformFeeNaira: Number(t.platform_fee_naira ?? 0),
      netAmountNaira: Number(t.net_amount_naira ?? Number(t.amount_naira) - Number(t.platform_fee_naira ?? 0)),
      createdAt: t.created_at,
    })),
  };
}

/** On-demand, not cached — every visitor who typed a plausible email into this
 *  event's registration form, whether or not they ever submitted it. The
 *  caller is expected to exclude anyone who already appears in this event's
 *  registrations or paystack_transactions (getEventTicketTransactions) — this
 *  function only reports raw form-start rows, not "true" abandonment. */
export async function getEventFormStarts(eventId: string): Promise<RegistrationFormStart[]> {
  const supabase = createSupabaseBrowserClient();
  const orgId = await resolveMyOrgId(supabase);
  if (!orgId) return [];
  const { data, error } = await supabase
    .from("registration_form_starts")
    .select("email, full_name, ticket_type_id, updated_at")
    .eq("event_id", eventId)
    .eq("organization_id", orgId)
    .order("updated_at", { ascending: false });
  if (error) throw new PersistError(error);
  return (data ?? []).map((r) => ({
    email: r.email,
    fullName: r.full_name,
    ticketTypeId: r.ticket_type_id,
    updatedAt: r.updated_at,
  }));
}

// ---- lead CRUD ----

/** Synchronous snapshot of the offline queue, for rendering a pending count.
 *  The queue itself lives in IndexedDB — see lib/offline-queue.ts. */
export function getPendingLeads(): PendingLead[] {
  if (!isBrowser()) return [];
  return queueSnapshot();
}

/** Admin path (reading via the RLS-scoped browser client, e.g. for a manual re-fetch)
 *  isn't used to submit leads — only staff does that, via the /api/leads route below
 *  since staff isn't a Supabase Auth user. */
export async function addLead(input: Omit<LeadRecord, "id" | "createdAt">): Promise<LeadRecord> {
  const leadId = newId("lead");
  const pendingLead: PendingLead = {
    id: leadId,
    data: input,
    timestamp: new Date().toISOString(),
    attempts: 0,
  };

  // 1. Persist locally first (Zero Data Loss)
  await enqueue(pendingLead);
  // Ask the service worker to flush if this tab goes away before we do.
  requestBackgroundSync();

  try {
    const res = await fetch("/api/leads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });

    const json = await res.json();

    if (res.ok) {
      // 2. Remove from queue on success
      await dequeue(leadId);

      const record: LeadRecord = { ...input, id: json.id, createdAt: new Date().toISOString() };
      leadsCache = [...leadsCache, record];
      emitChange();
      return record;
    }

    // 3. Handle errors
    if (res.status === 403) {
      // Capture gate closed or manually closed — keep in queue for background sync
      throw new PersistError(json.error || "Capture gate closed. Saved locally.");
    }

    if (res.status === 400) {
      // Validation error — remove from queue as it will never succeed without changes
      await dequeue(leadId);
      throw new PersistError(json.error || "Invalid lead data.");
    }

    throw new PersistError(json.error || "Server error. Saved locally.");
  } catch (e) {
    // If it's a network error or a 403/500, we keep it in the queue
    if (e instanceof PersistError && e.message.includes("Invalid lead data")) {
      throw e;
    }
    throw new PersistError(e instanceof Error ? e.message : "Network error. Saved locally.");
  }
}

// ---- staff / rep CRUD (admin only — managing the roster in Settings) ----

export async function addStaff(input: Omit<StaffRecord, "id">): Promise<StaffRecord> {
  const supabase = createSupabaseBrowserClient();
  const { data, error } = await supabase
    .from("staff")
    .insert({
      name: input.name,
      email: input.email || null,
      role: input.role,
      destination_id: input.destinationId || null,
      university_id: input.universityId || null,
      event_id: input.eventId || null,
      is_online: input.isOnline ?? false,
    })
    .select()
    .single();
  if (error || !data) throw new PersistError(error);
  const record = mapStaffRow(data);
  staffCache = [...staffCache, record];
  emitChange();
  return record;
}
export async function updateStaff(id: string, patch: Partial<Omit<StaffRecord, "id">>): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const row: Record<string, unknown> = {};
  if (patch.name !== undefined) row.name = patch.name;
  if (patch.email !== undefined) row.email = patch.email || null;
  if (patch.role !== undefined) row.role = patch.role;
  if (patch.destinationId !== undefined) row.destination_id = patch.destinationId || null;
  if (patch.universityId !== undefined) row.university_id = patch.universityId || null;
  if (patch.eventId !== undefined) row.event_id = patch.eventId || null;
  if (patch.isOnline !== undefined) row.is_online = patch.isOnline;
  const { data, error } = await supabase.from("staff").update(row).eq("id", id).select().single();
  if (error || !data) throw new PersistError(error);
  const record = mapStaffRow(data);
  staffCache = staffCache.map((s) => (s.id === id ? record : s));
  emitChange();
}
export async function deleteStaff(id: string): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const { error } = await supabase.from("staff").delete().eq("id", id);
  if (error) throw new PersistError(error);
  staffCache = staffCache.filter((s) => s.id !== id);
  emitChange();
}

// ---- university / destination CRUD (admin only) ----

export async function addUniversity(input: Omit<University, "id">): Promise<University> {
  const supabase = createSupabaseBrowserClient();
  const { data, error } = await supabase
    .from("universities")
    .insert({ id: newId("uni"), destination_id: input.destinationId, name: input.name, short_name: input.shortName.trim() || input.name })
    .select()
    .single();
  if (error || !data) throw new PersistError(error);
  const record = mapUniversityRow(data);
  universitiesCache = [...universitiesCache, record];
  emitChange();
  return record;
}
export async function updateUniversity(id: string, patch: Partial<Omit<University, "id">>): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const row: Record<string, unknown> = {};
  if (patch.destinationId !== undefined) row.destination_id = patch.destinationId;
  if (patch.name !== undefined) row.name = patch.name;
  if (patch.shortName !== undefined) row.short_name = patch.shortName.trim() || patch.name || "";
  const { data, error } = await supabase.from("universities").update(row).eq("id", id).select().single();
  if (error || !data) throw new PersistError(error);
  const record = mapUniversityRow(data);
  universitiesCache = universitiesCache.map((u) => (u.id === id ? record : u));
  emitChange();
}
export async function deleteUniversity(id: string): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const { error } = await supabase.from("universities").delete().eq("id", id);
  if (error) throw new PersistError(error);
  universitiesCache = universitiesCache.filter((u) => u.id !== id);
  emitChange();
}

/** Destinations belong to exactly one event (see the Destination type) — every
 *  write here also keeps that event's own `destinationIds` array in sync, since a
 *  handful of existing screens (dashboard filters, staff/rep check-in pickers,
 *  analytics) still read "this event's destinations" via that array rather than
 *  filtering by eventId directly, and it stays a correct, event-scoped list now
 *  that destinations are no longer shared. */
export async function addDestination(input: Omit<Destination, "id">): Promise<Destination> {
  const supabase = createSupabaseBrowserClient();
  const { data, error } = await supabase
    .from("destinations")
    .insert({ id: newId("dest"), event_id: input.eventId, name: input.name, flag: input.flag })
    .select()
    .single();
  if (error || !data) throw new PersistError(error);
  const record = mapDestinationRow(data);
  destinationsCache = [...destinationsCache, record];
  const event = eventsCache.find((e) => e.id === input.eventId);
  if (event) await updateEvent(input.eventId, { destinationIds: [...event.destinationIds, record.id] });
  emitChange();
  return record;
}
export async function updateDestination(id: string, patch: Partial<Pick<Destination, "name" | "flag">>): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const { data, error } = await supabase.from("destinations").update(patch).eq("id", id).select().single();
  if (error || !data) throw new PersistError(error);
  const record = mapDestinationRow(data);
  destinationsCache = destinationsCache.map((d) => (d.id === id ? record : d));
  emitChange();
}
export async function deleteDestination(id: string): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const target = destinationsCache.find((d) => d.id === id);
  const { error } = await supabase.from("destinations").delete().eq("id", id);
  if (error) throw new PersistError(error);
  destinationsCache = destinationsCache.filter((d) => d.id !== id);
  universitiesCache = universitiesCache.filter((u) => u.destinationId !== id);
  if (target) {
    const event = eventsCache.find((e) => e.id === target.eventId);
    if (event) await updateEvent(target.eventId, { destinationIds: event.destinationIds.filter((x) => x !== id) });
  }
  emitChange();
}

/** The "copy from another event" convenience — deep-copies a source event's
 *  destinations and universities into fresh, independent rows owned by the target
 *  event, rather than sharing/referencing the originals. */
export async function copyDestinationsFromEvent(sourceEventId: string, targetEventId: string): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const sourceDests = destinationsCache.filter((d) => d.eventId === sourceEventId);
  const newDestinationIds: string[] = [];
  for (const dest of sourceDests) {
    const { data: newDest, error: destErr } = await supabase
      .from("destinations")
      .insert({ id: newId("dest"), event_id: targetEventId, name: dest.name, flag: dest.flag })
      .select()
      .single();
    if (destErr || !newDest) throw new PersistError(destErr);
    const destRecord = mapDestinationRow(newDest);
    destinationsCache = [...destinationsCache, destRecord];
    newDestinationIds.push(destRecord.id);

    const sourceUnis = universitiesCache.filter((u) => u.destinationId === dest.id);
    for (const uni of sourceUnis) {
      const { data: newUni, error: uniErr } = await supabase
        .from("universities")
        .insert({ id: newId("uni"), destination_id: destRecord.id, name: uni.name, short_name: uni.shortName })
        .select()
        .single();
      if (uniErr || !newUni) throw new PersistError(uniErr);
      universitiesCache = [...universitiesCache, mapUniversityRow(newUni)];
    }
  }
  const targetEvent = eventsCache.find((e) => e.id === targetEventId);
  if (targetEvent) await updateEvent(targetEventId, { destinationIds: [...targetEvent.destinationIds, ...newDestinationIds] });
  emitChange();
}

// ---- auth / session ----

/** Shared by the no-MFA path and the post-step-up path — resolves the signed-in
 *  Supabase Auth user to its organization and bridges into the local sessionCache
 *  shape the rest of the app reads via useSession(). Only ever called once the
 *  Supabase session is actually at full strength (aal2 if the account has 2FA on). */
async function finishAdminLogin(
  supabase: ReturnType<typeof createSupabaseBrowserClient>,
  user: { id: string; email?: string }
): Promise<{ success: boolean; error?: string }> {
  const { data: ownedOrg } = await supabase.from("organizations").select("id, name, slug, is_suspended").eq("owner_user_id", user.id).maybeSingle();

  let org = ownedOrg;
  let role: "admin" | "event_support" = "admin";
  let eventId: string | undefined;
  let permissions: TeamPermissions | undefined;

  if (!org) {
    // Not an owner — check for an invited membership instead (admin: same
    // access as the owner; event_support: locked to one assigned event).
    const { data: membership } = await supabase
      .from("organization_members")
      .select("organization_id, role, event_id, permissions")
      .eq("user_id", user.id)
      .eq("status", "active")
      .maybeSingle();
    if (membership) {
      const { data: memberOrg } = await supabase
        .from("organizations")
        .select("id, name, slug, is_suspended")
        .eq("id", membership.organization_id)
        .maybeSingle();
      org = memberOrg;
      role = membership.role as "admin" | "event_support";
      eventId = membership.event_id ?? undefined;
      permissions = parsePermissions(membership.permissions, role);
    }
  }

  if (!org) {
    // Not an organizer at all: a promoter (migration 0105) signs in here too.
    const { data: promoter } = await supabase.from("promoters").select("id, full_name, handle, is_suspended").eq("user_id", user.id).maybeSingle();
    if (promoter) {
      if (promoter.is_suspended) {
        await supabase.auth.signOut();
        return { success: false, error: "This promoter account has been suspended. Contact support for help." };
      }
      hydrateSession();
      sessionCache = { id: user.id, name: promoter.full_name || `@${promoter.handle}`, email: user.email || "", role: "promoter", promoterHandle: promoter.handle };
      persistSession();
      return { success: true };
    }
    await supabase.auth.signOut();
    return { success: false, error: "This organization no longer exists. Contact support for help." };
  }
  if (org.is_suspended) {
    await supabase.auth.signOut();
    return { success: false, error: "This account has been suspended. Contact support for help." };
  }

  hydrateSession();
  sessionCache = {
    id: user.id,
    name: org.name || user.email || "Admin",
    email: user.email || "",
    role,
    eventId,
    orgSlug: org.slug ?? undefined,
    isOwner: Boolean(ownedOrg),
    permissions,
  };
  persistSession();
  return { success: true };
}

/**
 * Real admin/org-owner login via Supabase Auth. On success this bridges into the same
 * local sessionCache shape the rest of the app reads via useSession(). If the account
 * has 2FA enabled, this stops short of that bridge and returns mfaRequired instead —
 * sessionCache only gets set once completeMfaLogin verifies the code, so a password-only
 * sign-in (Supabase's own aal1 session) never counts as "signed in" from this app's
 * point of view until the step-up is satisfied.
 */
export async function login(
  email: string,
  password: string
): Promise<{ success: boolean; error?: string; mfaRequired?: boolean; factorId?: string }> {
  if (!supabaseConfigured()) {
    return { success: false, error: "Sign-in isn't configured yet. Add real Supabase keys to .env.local and restart the dev server." };
  }

  const supabase = createSupabaseBrowserClient();
  const { data, error } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
  if (error || !data.user) {
    if (error?.message.toLowerCase().includes("email not confirmed")) {
      return { success: false, error: "Please verify your email before signing in — check your inbox for the verification link." };
    }
    return { success: false, error: error?.message || "Invalid email or password." };
  }

  const { data: aal } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
  if (aal && aal.nextLevel === "aal2" && aal.currentLevel !== "aal2") {
    const { data: factors } = await supabase.auth.mfa.listFactors();
    const factor = factors?.totp.find((f) => f.status === "verified");
    if (factor) return { success: false, mfaRequired: true, factorId: factor.id };
  }

  return finishAdminLogin(supabase, data.user);
}

/** Completes an "accept invite" flow — the browser already has a live Supabase
 *  Auth session from clicking the invite link (the client SDK picks it up
 *  automatically on landing), so this just sets the invited teammate's real
 *  password, flips their organization_members row to active, and resolves the
 *  session the same way login() would. */
export async function acceptInvite(password: string): Promise<{ success: boolean; error?: string }> {
  const supabase = createSupabaseBrowserClient();
  const {
    data: { user },
    error: userError,
  } = await supabase.auth.getUser();
  if (userError || !user) return { success: false, error: "This invite link has expired. Ask for a new one." };

  const { error: pwError } = await supabase.auth.updateUser({ password });
  if (pwError) return { success: false, error: pwError.message };

  const res = await fetch("/api/members/accept", { method: "POST" });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) return { success: false, error: json.error || "Couldn't activate your account." };

  return finishAdminLogin(supabase, user);
}

/** Completes a login that stopped at the 2FA step — verifies the code against the
 *  factor login() already identified, then runs the same session-bridge login()
 *  would have run directly if 2FA weren't enabled. */
export async function completeMfaLogin(factorId: string, code: string): Promise<{ success: boolean; error?: string }> {
  const supabase = createSupabaseBrowserClient();
  try {
    const { data: challenge, error: challengeErr } = await supabase.auth.mfa.challenge({ factorId });
    if (challengeErr || !challenge) throw new Error(challengeErr?.message || "Couldn't verify that code. Please try again.");
    const { error: verifyErr } = await supabase.auth.mfa.verify({ factorId, challengeId: challenge.id, code: code.trim() });
    if (verifyErr) throw new Error("Invalid code. Please try again.");
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : "Invalid code. Please try again." };
  }

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { success: false, error: "Session expired — please sign in again." };
  return finishAdminLogin(supabase, user);
}

/** Staff check-in — validates the access code server-side (see /api/orgs/[slug]/staff-checkin)
 *  and bridges the resulting staff row into the local device session. Always by name,
 *  never by id — the returned staff.id becomes this device's bearer session credential,
 *  so the client must never already know one going in (see public_org_staff_names). */
export async function loginAsStaff(
  orgSlug: string,
  data: { name: string; eventId: string; destinationId?: string; universityId?: string; code?: string }
): Promise<{ success: boolean; error?: string }> {
  const res = await fetch(`/api/orgs/${encodeURIComponent(orgSlug)}/staff-checkin`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  const json = await res.json();
  if (!res.ok) return { success: false, error: json.error || "Couldn't check you in." };

  hydrateSession();
  sessionCache = json.staff;
  persistSession();
  return { success: true };
}

/** Rep check-in — validates the access code server-side and marks the rep online. */
export async function loginAsRep(
  orgSlug: string,
  eventId: string,
  destId: string,
  uniId: string,
  code?: string
): Promise<{ success: boolean; message?: string }> {
  const res = await fetch(`/api/orgs/${encodeURIComponent(orgSlug)}/rep-checkin`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ eventId, destinationId: destId, universityId: uniId, code }),
  });
  const json = await res.json();
  if (!res.ok) return { success: false, message: json.error || "Couldn't check you in." };

  hydrateSession();
  sessionCache = json.staff;
  persistSession();
  return { success: true };
}

export async function forceLogoutRep(id: string): Promise<void> {
  await fetch("/api/rep-logout", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ staffId: id }),
  });
  staffCache = staffCache.map((s) => (s.id === id ? { ...s, isOnline: false } : s));
  if (sessionCache?.id === id) {
    sessionCache = null;
  }
  persistSession();
}

export async function logout(): Promise<void> {
  hydrateSession();
  // the offline guest list holds names: don't leave it on a shared door phone
  if (sessionCache?.role === "staff") clearRoster(sessionCache.id);
  if (sessionCache?.role === "admin" && supabaseConfigured()) {
    const supabase = createSupabaseBrowserClient();
    await supabase.auth.signOut();
  } else if (sessionCache?.role === "rep") {
    await fetch("/api/rep-logout", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ staffId: sessionCache.id }),
    });
  }
  sessionCache = null;
  destinationsCache = [];
  universitiesCache = [];
  eventsCache = [];
  staffCache = [];
  leadsCache = [];
  leadsLoadedForOrg = null;   // next login re-reads leads instead of trusting an empty cache
  registrationsCache = [];
  persistSession();
}

// ---- Held funds and payouts (migration 0102) ---------------------------------

type PayoutRow = {
  id: string;
  organization_id: string | null;
  amount_naira: number | string;
  fee_naira: number | string;
  status: PayoutStatus;
  bank_name: string | null;
  account_number_last4: string | null;
  account_name: string | null;
  requested_at: string;
  decided_at: string | null;
  decision_note: string | null;
  paid_at: string | null;
  failure_reason: string | null;
};

export function mapPayoutRow(p: PayoutRow): PayoutRequest {
  return {
    id: p.id,
    organizationId: p.organization_id ?? "",
    amountNaira: Number(p.amount_naira),
    feeNaira: Number(p.fee_naira),
    status: p.status,
    bankName: p.bank_name,
    accountNumberLast4: p.account_number_last4,
    accountName: p.account_name,
    requestedAt: p.requested_at,
    decidedAt: p.decided_at,
    decisionNote: p.decision_note,
    paidAt: p.paid_at,
    failureReason: p.failure_reason,
  };
}

/** Whether the signed-in organizer already has a payout bank account on record. */
export async function hasPayoutAccount(): Promise<boolean> {
  const supabase = createSupabaseBrowserClient();
  const orgId = await resolveMyOrgId(supabase);
  if (!orgId) return false;
  const { data } = await supabase.from("organizations_payout_masked").select("payout_account_number_masked").eq("id", orgId).maybeSingle();
  return Boolean(data?.payout_account_number_masked);
}

export async function getPayoutSettings(): Promise<PayoutSettings> {
  const supabase = createSupabaseBrowserClient();
  const { data, error } = await supabase
    .from("platform_settings")
    .select("held_funds_enabled, held_funds_since, payout_min_naira, payout_fee_naira, unverified_lock_days, unverified_ticket_cap, risk_spike_tickets")
    .eq("id", true)
    .maybeSingle();
  if (error) throw new PersistError(error);
  return {
    heldFundsEnabled: Boolean(data?.held_funds_enabled),
    heldFundsSince: data?.held_funds_since ?? null,
    payoutMinNaira: Number(data?.payout_min_naira ?? 5000),
    payoutFeeNaira: Number(data?.payout_fee_naira ?? 100),
    unverifiedLockDays: Number(data?.unverified_lock_days ?? 3),
    unverifiedTicketCap: data?.unverified_ticket_cap == null ? null : Number(data.unverified_ticket_cap),
    riskSpikeTickets: Number(data?.risk_spike_tickets ?? 30),
  };
}

export async function getAccountBalance(orgId?: string): Promise<AccountBalance | null> {
  const supabase = createSupabaseBrowserClient();
  const id = orgId ?? (await resolveMyOrgId(supabase));
  if (!id) return null;
  const { data, error } = await supabase.rpc("account_balance", { p_org: id }).maybeSingle<{
    total_naira: number;
    pending_naira: number;
    locked_naira: number;
    available_naira: number;
    paid_out_naira: number;
  }>();
  if (error) throw new PersistError(error);
  return {
    totalNaira: Number(data?.total_naira ?? 0),
    pendingNaira: Number(data?.pending_naira ?? 0),
    lockedNaira: Number(data?.locked_naira ?? 0),
    availableNaira: Number(data?.available_naira ?? 0),
    paidOutNaira: Number(data?.paid_out_naira ?? 0),
  };
}

export async function getMyPayoutRequests(): Promise<PayoutRequest[]> {
  const supabase = createSupabaseBrowserClient();
  const orgId = await resolveMyOrgId(supabase);
  if (!orgId) return [];
  const { data, error } = await supabase.from("payout_requests").select("*").eq("organization_id", orgId).order("requested_at", { ascending: false }).limit(100);
  if (error) throw new PersistError(error);
  return (data ?? []).map((p) => mapPayoutRow(p as PayoutRow));
}

export async function getMyLedgerEntries(limit = 200): Promise<LedgerEntry[]> {
  const supabase = createSupabaseBrowserClient();
  const orgId = await resolveMyOrgId(supabase);
  if (!orgId) return [];
  const { data, error } = await supabase
    .from("ledger_entries")
    .select("id, event_id, kind, amount_naira, clears_at, note, created_at, events(name)")
    .eq("organization_id", orgId)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) throw new PersistError(error);
  return (data ?? []).map((l) => ({
    id: l.id,
    eventId: l.event_id,
    eventName: (l.events as unknown as { name?: string } | null)?.name ?? null,
    kind: l.kind as LedgerKind,
    amountNaira: Number(l.amount_naira),
    clearsAt: l.clears_at,
    note: l.note,
    createdAt: l.created_at,
  }));
}

/** Owner only (enforced in request_payout). Throws a PersistError carrying the
 *  database's own readable reason (minimum, balance, bank change pending…). */
export async function requestPayout(amountNaira: number): Promise<string> {
  const supabase = createSupabaseBrowserClient();
  const orgId = await resolveMyOrgId(supabase);
  if (!orgId) throw new PersistError({ message: "No organization found for this account." });
  const { data, error } = await supabase.rpc("request_payout", { p_org: orgId, p_amount: amountNaira });
  if (error) throw new PersistError(error);
  return data as string;
}

export async function cancelPayout(payoutId: string): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const { error } = await supabase.rpc("cancel_payout", { p_payout: payoutId });
  if (error) throw new PersistError(error);
}

// ---- Organizer plans (migration 0104) ---------------------------------------

export async function getOrganizerPlans(): Promise<OrganizerPlan[]> {
  const supabase = createSupabaseBrowserClient();
  const { data, error } = await supabase.from("organizer_plans").select("*").order("sort");
  if (error) throw new PersistError(error);
  return (data ?? []).map((p) => ({
    id: p.id as PlanId,
    name: p.name,
    priceMonthlyNaira: Number(p.price_monthly_naira),
    feePercentage: p.fee_percentage == null ? null : Number(p.fee_percentage),
    feeFlatNaira: p.fee_flat_naira == null ? null : Number(p.fee_flat_naira),
    maxPromotersPerEvent: p.max_promoters_per_event,
    purchasable: p.id !== "launch" && Boolean(p.paystack_plan_code) && Number(p.price_monthly_naira) > 0,
  }));
}

export async function getMyPlan(): Promise<MyPlan | null> {
  const supabase = createSupabaseBrowserClient();
  const orgId = await resolveMyOrgId(supabase);
  if (!orgId) return null;
  const [{ data: org, error }, { data: effective }] = await Promise.all([
    supabase.from("organizations").select("plan_id, plan_status, plan_period_end, plan_comped, is_fee_exempt, custom_fee_percentage, custom_fee_flat_naira").eq("id", orgId).maybeSingle(),
    supabase.rpc("effective_plan_id", { p_org: orgId }),
  ]);
  if (error) throw new PersistError(error);
  if (!org) return null;
  return {
    planId: org.plan_id as PlanId,
    effectivePlanId: ((effective as string | null) ?? "launch") as PlanId,
    status: org.plan_status as MyPlan["status"],
    periodEnd: org.plan_period_end,
    comped: org.plan_comped,
    customFee:
      org.custom_fee_percentage != null && org.custom_fee_flat_naira != null
        ? { percentage: Number(org.custom_fee_percentage), flatNaira: Number(org.custom_fee_flat_naira) }
        : null,
    feeExempt: Boolean(org.is_fee_exempt),
  };
}

// ---- Promoters (migration 0105) ---------------------------------------------

export type PromoterProfile = {
  id: string;
  handle: string;
  fullName: string;
  email: string;
  phone: string | null;
  bankName: string | null;
  accountLast4: string | null;
  accountName: string | null;
  bankChangeStatus: "none" | "requested" | "approved";
};

export async function getMyPromoter(): Promise<PromoterProfile | null> {
  const supabase = createSupabaseBrowserClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return null;
  const { data, error } = await supabase
    .from("promoters")
    .select("id, handle, full_name, email, phone, payout_bank_name, payout_account_number, payout_account_name, payout_change_status")
    .eq("user_id", user.id)
    .maybeSingle();
  if (error) throw new PersistError(error);
  if (!data) return null;
  return {
    id: data.id,
    handle: data.handle,
    fullName: data.full_name,
    email: data.email,
    phone: data.phone,
    bankName: data.payout_bank_name,
    accountLast4: data.payout_account_number ? String(data.payout_account_number).slice(-4) : null,
    accountName: data.payout_account_name,
    bankChangeStatus: data.payout_change_status as PromoterProfile["bankChangeStatus"],
  };
}

export async function getPromoterBalance(): Promise<AccountBalance | null> {
  const supabase = createSupabaseBrowserClient();
  const { data, error } = await supabase.rpc("promoter_balance").maybeSingle<{
    total_naira: number;
    pending_naira: number;
    locked_naira: number;
    available_naira: number;
    paid_out_naira: number;
  }>();
  if (error) throw new PersistError(error);
  return {
    totalNaira: Number(data?.total_naira ?? 0),
    pendingNaira: Number(data?.pending_naira ?? 0),
    lockedNaira: Number(data?.locked_naira ?? 0),
    availableNaira: Number(data?.available_naira ?? 0),
    paidOutNaira: Number(data?.paid_out_naira ?? 0),
  };
}

export async function getPromoterPayoutRequests(): Promise<PayoutRequest[]> {
  const supabase = createSupabaseBrowserClient();
  const { data: pid } = await supabase.rpc("my_promoter_id");
  if (!pid) return [];
  const { data, error } = await supabase.from("payout_requests").select("*").eq("promoter_id", pid).order("requested_at", { ascending: false }).limit(100);
  if (error) throw new PersistError(error);
  return (data ?? []).map((p) => mapPayoutRow(p as PayoutRow));
}

export async function getPromoterLedgerEntries(limit = 200): Promise<LedgerEntry[]> {
  const supabase = createSupabaseBrowserClient();
  const { data: pid } = await supabase.rpc("my_promoter_id");
  if (!pid) return [];
  const { data, error } = await supabase
    .from("ledger_entries")
    .select("id, event_id, kind, amount_naira, clears_at, note, created_at")
    .eq("promoter_id", pid)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) throw new PersistError(error);
  return (data ?? []).map((l) => ({
    id: l.id,
    eventId: l.event_id,
    eventName: null,
    kind: l.kind as LedgerKind,
    amountNaira: Number(l.amount_naira),
    clearsAt: l.clears_at,
    note: l.note,
    createdAt: l.created_at,
  }));
}

export async function requestPromoterPayout(amountNaira: number): Promise<string> {
  const supabase = createSupabaseBrowserClient();
  const { data, error } = await supabase.rpc("request_promoter_payout", { p_amount: amountNaira });
  if (error) throw new PersistError(error);
  return data as string;
}

export type PromoterEventRow = {
  referralId: string;
  active: boolean;
  code: string;
  clicks: number;
  eventId: string;
  eventName: string;
  eventSlug: string | null;
  orgSlug: string;
  orgName: string;
  eventDate: string;
  eventEndDate: string | null;
  coverImage: string | null;
  commissionPct: number;
  commissionCapNaira: number | null;
  programEnabled: boolean;
  shareCaption: string | null;
  paidSales: number;
  earnedNaira: number;
  /** Set when the event is one city of a tour (migration 0110). */
  tour: { id: string; name: string; slug: string; cityCount: number } | null;
};

export async function getPromoterDashboard(): Promise<PromoterEventRow[]> {
  const supabase = createSupabaseBrowserClient();
  const { data, error } = await supabase.rpc("promoter_dashboard");
  if (error) throw new PersistError(error);
  return ((data ?? []) as Record<string, unknown>[]).map((r) => ({
    referralId: String(r.referral_id),
    active: Boolean(r.is_active),
    code: String(r.code),
    clicks: Number(r.clicks ?? 0),
    eventId: String(r.event_id),
    eventName: String(r.event_name),
    eventSlug: (r.event_slug as string | null) ?? null,
    orgSlug: String(r.org_slug),
    orgName: String(r.org_name),
    eventDate: String(r.event_date),
    eventEndDate: (r.event_end_date as string | null) ?? null,
    coverImage: (r.cover_image as string | null) ?? null,
    commissionPct: Number(r.commission_pct),
    commissionCapNaira: r.commission_cap_naira == null ? null : Number(r.commission_cap_naira),
    programEnabled: Boolean(r.program_enabled),
    shareCaption: (r.share_caption as string | null) ?? null,
    paidSales: Number(r.paid_sales ?? 0),
    earnedNaira: Number(r.earned_naira ?? 0),
    tour: r.tour_id ? { id: r.tour_id as string, name: r.tour_name as string, slug: r.tour_slug as string, cityCount: Number(r.tour_city_count ?? 0) } : null,
  }));
}

export type MarketplaceEvent = {
  eventId: string;
  slug: string | null;
  orgSlug: string;
  orgName: string;
  name: string;
  date: string;
  startTime: string | null;
  venue: string | null;
  location: string | null;
  coverImage: string | null;
  eventFormat: string | null;
  commissionPct: number;
  commissionCapNaira: number | null;
  access: "open" | "verified" | "invite";
  minPriceNaira: number | null;
};

export async function getMarketplace(): Promise<MarketplaceEvent[]> {
  const supabase = createSupabaseBrowserClient();
  const { data, error } = await supabase.rpc("public_promoter_marketplace");
  if (error) throw new PersistError(error);
  return ((data ?? []) as Record<string, unknown>[]).map((r) => ({
    eventId: String(r.event_id),
    slug: (r.slug as string | null) ?? null,
    orgSlug: String(r.org_slug),
    orgName: String(r.org_name),
    name: String(r.name),
    date: String(r.date),
    startTime: (r.start_time as string | null) ?? null,
    venue: (r.venue as string | null) ?? null,
    location: (r.location as string | null) ?? null,
    coverImage: (r.cover_image as string | null) ?? null,
    eventFormat: (r.event_format as string | null) ?? null,
    commissionPct: Number(r.commission_pct),
    commissionCapNaira: r.commission_cap_naira == null ? null : Number(r.commission_cap_naira),
    access: r.access as MarketplaceEvent["access"],
    minPriceNaira: r.min_price_naira == null ? null : Number(r.min_price_naira),
  }));
}

export type PromoterStats = { sales: number; refunded: number; badge: import("./promoters").PromoterBadge | null };

export async function getMyPromoterStats(): Promise<PromoterStats> {
  const supabase = createSupabaseBrowserClient();
  const { data, error } = await supabase.rpc("my_promoter_stats").maybeSingle<{ sales: number; refunded: number; badge: string | null }>();
  if (error) throw new PersistError(error);
  return { sales: Number(data?.sales ?? 0), refunded: Number(data?.refunded ?? 0), badge: (data?.badge ?? null) as PromoterStats["badge"] };
}

/** Badge per promoter referral on one event, for its organizer. */
export async function getEventPromoterBadges(eventId: string): Promise<Record<string, { badge: PromoterStats["badge"]; sales: number }>> {
  const supabase = createSupabaseBrowserClient();
  const { data, error } = await supabase.rpc("event_promoter_badges", { p_event: eventId });
  if (error) throw new PersistError(error);
  return Object.fromEntries(((data ?? []) as { referral_id: string; badge: string | null; sales: number }[]).map((r) => [r.referral_id, { badge: r.badge as PromoterStats["badge"], sales: Number(r.sales) }]));
}

/** One settled ticket payment for an event's dashboard (amount the buyer paid,
 *  eventbuddy's fee, what the organizer keeps). RLS limits it to the org's own. */
export type EventSale = { at: string; name: string; ticketTypeId: string | null; amountNaira: number; feeNaira: number; netNaira: number };

export async function getEventSales(eventId: string): Promise<EventSale[]> {
  const supabase = createSupabaseBrowserClient();
  const { data, error } = await supabase
    .from("paystack_transactions")
    .select("created_at, verified_at, ticket_type_id, amount_naira, platform_fee_naira, net_amount_naira, registrant_data")
    .eq("event_id", eventId)
    .eq("purpose", "ticket_purchase")
    .eq("status", "success")
    .order("created_at", { ascending: false })
    .limit(1000);
  if (error) throw new PersistError(error);
  return (data ?? []).map((t) => {
    const info = t.registrant_data as { firstName?: string; lastName?: string; email?: string } | null;
    const amount = Number(t.amount_naira) || 0;
    const fee = Number(t.platform_fee_naira ?? 0) || 0;
    return {
      at: t.verified_at ?? t.created_at,
      name: info ? `${info.firstName ?? ""} ${info.lastName ?? ""}`.trim() || info.email || "Buyer" : "Buyer",
      ticketTypeId: t.ticket_type_id,
      amountNaira: amount,
      feeNaira: fee,
      netNaira: t.net_amount_naira != null ? Number(t.net_amount_naira) : amount - fee,
    };
  });
}

// ---- tours: one event in several cities (migration 0109) ----

function mapTourRow(t: { id: string; name: string; slug: string; description: string | null; created_at: string }): TourRecord {
  return { id: t.id, name: t.name, slug: t.slug, description: t.description ?? undefined, createdAt: t.created_at };
}

function slugifyTourName(name: string) {
  return (
    name
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60)
      .replace(/-+$/g, "") || "tour"
  );
}

/** Turns an existing event into the first city of a new tour. */
export async function createTourFromEvent(eventId: string, name: string): Promise<TourRecord> {
  const supabase = createSupabaseBrowserClient();
  const orgId = await resolveMyOrgId(supabase);
  if (!orgId) throw new PersistError(undefined);
  const base = slugifyTourName(name);
  let tour: TourRecord | null = null;
  for (let attempt = 1; attempt <= 6 && !tour; attempt++) {
    const slug = attempt === 1 ? base : `${base}-${attempt}`;
    const { data, error } = await supabase.from("tours").insert({ organization_id: orgId, name: name.trim(), slug }).select().single();
    if (data) tour = mapTourRow(data);
    else if (error?.code !== "23505") throw new PersistError(error);
  }
  if (!tour) throw new PersistError(undefined);
  toursCache = [...toursCache, tour];
  await updateEvent(eventId, { tourId: tour.id });
  return tour;
}

export async function updateTour(id: string, patch: { name?: string; description?: string }): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const row: Record<string, unknown> = {};
  if (patch.name !== undefined) row.name = patch.name.trim();
  if (patch.description !== undefined) row.description = patch.description.trim() || null;
  const { data, error } = await supabase.from("tours").update(row).eq("id", id).select().single();
  if (error || !data) throw new PersistError(error);
  const record = mapTourRow(data);
  toursCache = toursCache.map((t) => (t.id === id ? record : t));
  emitChange();
}

/** Deletes the tour grouping only; every city stays as its own event. */
export async function deleteTour(id: string): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const { error } = await supabase.from("tours").delete().eq("id", id);
  if (error) throw new PersistError(error);
  toursCache = toursCache.filter((t) => t.id !== id);
  eventsCache = eventsCache.map((e) => (e.tourId === id ? { ...e, tourId: undefined } : e));
  emitChange();
}

/** Adds a city by copying an existing city of the tour (details, cover, form,
 *  ticket types, discount codes), with its own date and venue. Starts as a
 *  draft so the organizer can check ticket quantities before it goes live. */
export async function addTourCity(
  tourId: string,
  sourceEventId: string,
  city: { name: string; location: string; venue: string; date: string; startTime?: string; endTime?: string }
): Promise<EventRecord | undefined> {
  const created = await duplicateEvent(sourceEventId, {
    name: city.name,
    location: city.location,
    venue: city.venue,
    date: city.date,
    endDate: undefined,
    startTime: city.startTime,
    endTime: city.endTime,
    tourId,
    published: false,
  });
  if (created) {
    // the promoter programme isn't part of EventRecord, so copy it across here:
    // the tour's promoters then carry on selling in the new city
    const supabase = createSupabaseBrowserClient();
    const { data: src } = await supabase
      .from("events")
      .select("promoter_program_enabled, promoter_commission_pct, promoter_commission_cap_naira, promoter_access, promoter_share_caption")
      .eq("id", sourceEventId)
      .maybeSingle();
    if (src) await supabase.from("events").update(src).eq("id", created.id);
  }
  return created;
}

/** Takes an event out of its tour (the event itself is untouched). */
export async function removeFromTour(eventId: string): Promise<void> {
  const supabase = createSupabaseBrowserClient();
  const { error } = await supabase.from("events").update({ tour_id: null }).eq("id", eventId);
  if (error) throw new PersistError(error);
  eventsCache = eventsCache.map((e) => (e.id === eventId ? { ...e, tourId: undefined } : e));
  emitChange();
}

/** Copies the shared details (description, form questions, category, and
 *  optionally the cover image) from one city to every other city of the tour.
 *  Dates, venues, tickets and stock are never touched. */
export async function applyTourDetails(tourId: string, sourceEventId: string, opts: { cover: boolean }): Promise<number> {
  const source = eventsCache.find((e) => e.id === sourceEventId);
  if (!source) throw new PersistError(undefined);
  const supabase = createSupabaseBrowserClient();
  const orgId = await resolveMyOrgId(supabase);
  const targets = eventsCache.filter((e) => e.tourId === tourId && e.id !== sourceEventId);
  for (const t of targets) {
    await updateEvent(t.id, { description: source.description, customFields: source.customFields, category: source.category });
    if (opts.cover && source.coverImage) {
      let url = source.coverImage;
      // each city owns its own cover file, so deleting one city never breaks another
      if (orgId && isEventMediaUrl(source.coverImage)) {
        url = (await copyEventMedia(`${orgId}/covers/${source.id}`, `${orgId}/covers/${t.id}`)) ?? url;
      }
      const { error } = await supabase.from("events").update({ cover_image: url }).eq("id", t.id);
      if (error) throw new PersistError(error);
      eventsCache = eventsCache.map((e) => (e.id === t.id ? { ...e, coverImage: url } : e));
    }
  }
  emitChange();
  return targets.length;
}

/** What an unverified organizer may still sell (migration 0111). */
export async function getMySalesLimit(): Promise<{ verified: boolean; cap: number | null; sold: number } | null> {
  const supabase = createSupabaseBrowserClient();
  const { data, error } = await supabase.rpc("my_sales_limit").maybeSingle<{ verified: boolean; cap: number | null; sold: number }>();
  if (error || !data) return null;
  return { verified: Boolean(data.verified), cap: data.cap == null ? null : Number(data.cap), sold: Number(data.sold ?? 0) };
}
