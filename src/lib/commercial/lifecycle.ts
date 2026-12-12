// lib/commercial/lifecycle.ts
//
// Commercial lead lifecycle for the PSE discovery workflow.
//
// Ratified doctrine (do not violate):
// - transitionLead() and the lifecycle-owned atomic settleLeadBookings() are
//   the ONLY permitted writers of demo_requests.lead_status.
//   Routes may not UPDATE lead_status directly.
// - Every lifecycle change appends a row to lead_events inside the same
//   transaction as the status update. Status is current state; events are
//   the evidence trail.
// - First-touch timestamp columns (video_sent_at, etc.) record the FIRST
//   time a lead reached a state. Repeat occurrences (NURTURE re-entry)
//   are visible only in lead_events.

import { db, sql } from "@vercel/postgres";

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

export const LEAD_STATUSES = [
  "NEW",
  "VIDEO_SENT",
  "VIDEO_ENGAGED",
  "QUESTIONNAIRE_SENT",
  "QUESTIONNAIRE_STARTED",
  "QUESTIONNAIRE_COMPLETED",
  "MEETING_SCHEDULED",
  "DISCOVERY_COMPLETE",
  "QUALIFIED",
  "NURTURE",
  "DISQUALIFIED",
] as const;

export type LeadStatus = (typeof LEAD_STATUSES)[number];

export const ACTOR_TYPES = [
  "SYSTEM",
  "PROSPECT",
  "FOUNDER",
  "TEAM_MEMBER",
  "CALENDAR_PROVIDER",
  "CRON",
] as const;

export type ActorType = (typeof ACTOR_TYPES)[number];

// event_type is enforced here (not by a DB constraint) so adding an event
// type does not require a migration.
export const LEAD_EVENT_TYPES = [
  "LEAD_CREATED",
  "STATUS_TRANSITIONED",
  "EMAIL_SENT",
  "EMAIL_FAILED",
  "VIDEO_LINK_CLICKED",
  "QUESTIONNAIRE_OPENED",
  "QUESTIONNAIRE_SAVED",
  "QUESTIONNAIRE_SUBMITTED",
  "QUESTIONNAIRE_TOKEN_ISSUED",
  "QUESTIONNAIRE_TOKEN_REVOKED",
  "QUESTIONNAIRE_TOKEN_CONSUMED",
  "QUESTIONNAIRE_SESSION_RESUMED",
  "QUESTIONNAIRE_TOKEN_EXPIRED",
  "DISCOVERY_BRIEF_GENERATED",
  "MEETING_BOOKED",
  "MEETING_RESCHEDULED",
  "MEETING_CANCELLED",
  "REMINDER_SENT",
  "QUALIFICATION_RECORDED",
] as const;

export type LeadEventType = (typeof LEAD_EVENT_TYPES)[number];

// ---------------------------------------------------------------------------
// Transition map (ratified, incl. VIDEO_SENT -> QUESTIONNAIRE_SENT and
// widened NURTURE re-entry)
//
// lead_status is NOT monotonic. NURTURE re-entry can land directly in
// QUESTIONNAIRE_COMPLETED without ever passing through
// QUESTIONNAIRE_STARTED, so any funnel report built on current state
// alone will miscount stage progression — lead_events is the
// authoritative stage history.
//
// QUALIFIED is deliberately non-terminal (Stage C ruling): deals stall
// and champions leave, and a qualified lead that can never move to
// NURTURE or DISQUALIFIED freezes and permanently overstates the
// funnel. DISQUALIFIED is the only terminal state.
//
// NEW is wide (C9 ruling): the video ladder is the DEFAULT path —
// /api/demo-request still hard-wires NEW -> VIDEO_SENT — not the only
// one. The funnel spec's sales journey has no mandatory video step, and
// warm referrals (the likely case pre-launch) may book or receive the
// questionnaire directly. The guard that matters is untouched:
// QUALIFIED is reachable only through DISCOVERY_COMPLETE.
// ---------------------------------------------------------------------------

export const TRANSITIONS: Record<LeadStatus, readonly LeadStatus[]> = {
  NEW: [
    "VIDEO_SENT",
    "QUESTIONNAIRE_SENT",
    "MEETING_SCHEDULED",
    "NURTURE",
    "DISQUALIFIED",
  ],
  VIDEO_SENT: [
    "VIDEO_ENGAGED",
    "QUESTIONNAIRE_SENT",
    "MEETING_SCHEDULED",
    "NURTURE",
    "DISQUALIFIED",
  ],
  VIDEO_ENGAGED: ["QUESTIONNAIRE_SENT", "MEETING_SCHEDULED", "NURTURE", "DISQUALIFIED"],
  QUESTIONNAIRE_SENT: [
    "QUESTIONNAIRE_STARTED",
    "QUESTIONNAIRE_COMPLETED",
    "MEETING_SCHEDULED",
    "NURTURE",
    "DISQUALIFIED",
  ],
  QUESTIONNAIRE_STARTED: [
    "QUESTIONNAIRE_COMPLETED",
    "MEETING_SCHEDULED",
    "NURTURE",
    "DISQUALIFIED",
  ],
  QUESTIONNAIRE_COMPLETED: ["MEETING_SCHEDULED", "NURTURE", "DISQUALIFIED"],
  MEETING_SCHEDULED: ["DISCOVERY_COMPLETE", "NURTURE", "DISQUALIFIED"],
  DISCOVERY_COMPLETE: ["QUALIFIED", "NURTURE", "DISQUALIFIED"],
  NURTURE: [
    "VIDEO_ENGAGED",
    "QUESTIONNAIRE_SENT",
    "QUESTIONNAIRE_STARTED",
    "QUESTIONNAIRE_COMPLETED",
    "MEETING_SCHEDULED",
    "DISQUALIFIED",
  ],
  QUALIFIED: ["NURTURE", "DISQUALIFIED"],
  DISQUALIFIED: [],
};

export function canTransition(from: LeadStatus, to: LeadStatus): boolean {
  return TRANSITIONS[from]?.includes(to) ?? false;
}

// First-touch timestamp columns set when a state is first reached.
// Keys are target states; values are demo_requests column names.
// Column names are compile-time constants from this map — never
// caller-supplied — so interpolation into SQL below is safe.
const FIRST_TOUCH_COLUMNS: Partial<Record<LeadStatus, string>> = {
  VIDEO_SENT: "video_sent_at",
  VIDEO_ENGAGED: "video_clicked_at",
  QUESTIONNAIRE_SENT: "questionnaire_sent_at",
  QUESTIONNAIRE_COMPLETED: "questionnaire_completed_at",
  MEETING_SCHEDULED: "meeting_scheduled_at",
};

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface EventContext {
  actorType: ActorType;
  actorId?: string;
  /** Originating surface, e.g. 'api/demo-request', 'api/webhooks/calendar'. */
  source?: string;
  /** Correlates events from one inbound request. */
  requestId?: string;
  /**
   * Provider-side unique id for idempotency (e.g. Cal.com per-delivery
   * event id — NOT the booking id). Duplicate (event_type, external_id)
   * pairs are rejected by a unique index; see recordLeadEvent.
   */
  externalId?: string;
  metadata?: Record<string, unknown>;
}

export type TransitionResult =
  | { ok: true; leadId: number; from: LeadStatus; to: LeadStatus; noop: false }
  | { ok: true; leadId: number; from: LeadStatus; to: LeadStatus; noop: true }
  | { ok: false; reason: "not_found"; leadId: number }
  | {
      ok: false;
      reason: "invalid_transition";
      leadId: number;
      from: LeadStatus;
      to: LeadStatus;
    };

// ---------------------------------------------------------------------------
// transitionLead — the only permitted lead_status writer
// ---------------------------------------------------------------------------

export async function transitionLead(
  leadId: number,
  to: LeadStatus,
  ctx: EventContext
): Promise<TransitionResult> {
  const client = await db.connect();
  try {
    await client.sql`BEGIN`;

    // Lock the row so concurrent transitions serialize.
    const { rows } = await client.sql`
      SELECT lead_status FROM demo_requests WHERE id = ${leadId} FOR UPDATE
    `;

    if (rows.length === 0) {
      await client.sql`ROLLBACK`;
      return { ok: false, reason: "not_found", leadId };
    }

    const from = rows[0].lead_status as LeadStatus;

    // Idempotent no-op: re-applying the current state succeeds without a
    // write. Lets webhook/cron retries stay safe.
    if (from === to) {
      await client.sql`ROLLBACK`;
      return { ok: true, leadId, from, to, noop: true };
    }

    if (!canTransition(from, to)) {
      await client.sql`ROLLBACK`;
      return { ok: false, reason: "invalid_transition", leadId, from, to };
    }

    const firstTouchColumn = FIRST_TOUCH_COLUMNS[to];
    if (firstTouchColumn) {
      // COALESCE preserves the first-touch semantic on re-entry.
      await client.query(
        `UPDATE demo_requests
         SET lead_status = $1,
             updated_at = NOW(),
             ${firstTouchColumn} = COALESCE(${firstTouchColumn}, NOW())
         WHERE id = $2`,
        [to, leadId]
      );
    } else {
      await client.sql`
        UPDATE demo_requests
        SET lead_status = ${to}, updated_at = NOW()
        WHERE id = ${leadId}
      `;
    }

    await client.sql`
      INSERT INTO lead_events
        (lead_id, event_type, from_status, to_status,
         actor_type, actor_id, source, request_id, external_id, metadata)
      VALUES
        (${leadId}, 'STATUS_TRANSITIONED', ${from}, ${to},
         ${ctx.actorType}, ${ctx.actorId ?? null}, ${ctx.source ?? null},
         ${ctx.requestId ?? null}, ${ctx.externalId ?? null},
         ${JSON.stringify(ctx.metadata ?? {})}::jsonb)
    `;

    await client.sql`COMMIT`;
    return { ok: true, leadId, from, to, noop: false };
  } catch (err) {
    try {
      await client.sql`ROLLBACK`;
    } catch {
      // connection-level failure; original error is what matters
    }
    throw err;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// Cal.com bookings: lead state is derived from the stored booking history.
//
// Cal.com guarantees neither order nor redelivery, so no delivery is applied
// as a step. Each settlement locks the lead, reads every delivery linked to it
// and computes which bookings are live. The result depends on which
// deliveries exist, not on the order they arrived in.
// ---------------------------------------------------------------------------

interface LedgerRow {
  id: string;
  trigger_event: "BOOKING_CREATED" | "BOOKING_RESCHEDULED" | "BOOKING_CANCELLED";
  delivery_key: string;
  booking_uid: string;
  previous_booking_uid: string | null;
  start_time: string | null;
  end_time: string | null;
  state: "PENDING" | "APPLIED" | "REVIEW";
  recorded_by: string;
}

const BOOKING_EVENTS = {
  BOOKING_CREATED: "MEETING_BOOKED",
  BOOKING_RESCHEDULED: "MEETING_RESCHEDULED",
  BOOKING_CANCELLED: "MEETING_CANCELLED",
} as const satisfies Record<LedgerRow["trigger_event"], LeadEventType>;

const isFuture = (time: string | null): boolean => Date.parse(time ?? "") > Date.now();

interface BookingOutcome {
  /** Deliveries that belong to a known booking of this lead. */
  connected: Set<string>;
  /** New deliveries about a booking that was itself never accepted. */
  held: Set<string>;
  status: LeadStatus;
  bookingUid: string | null;
  /** Set when the new deliveries need an operator; nothing else changes then. */
  review: string | null;
}

/** Pure: what the lead should look like, given its ledger and current state. */
export function deriveBookingOutcome(
  rows: LedgerRow[],
  from: LeadStatus,
  currentUid: string | null
): BookingOutcome {
  // Bookings known to be this lead's: created ones, the stored one, and
  // everything reschedules connect to those, in either direction.
  const known = new Set(rows.filter((r) => r.trigger_event === "BOOKING_CREATED").map((r) => r.booking_uid));
  if (currentUid) known.add(currentUid);
  const moves = rows.filter((r) => r.trigger_event === "BOOKING_RESCHEDULED");
  for (let size = -1; size !== known.size; ) {
    size = known.size;
    for (const m of moves) {
      if (!m.previous_booking_uid) continue;
      if (known.has(m.previous_booking_uid)) known.add(m.booking_uid);
      if (known.has(m.booking_uid)) known.add(m.previous_booking_uid);
    }
  }
  const linked = rows.filter((r) => known.has(r.booking_uid));
  const connected = new Set(linked.map((r) => r.id));

  // Every linked delivery can end a booking, including one held for review,
  // but a booking held for review is never offered as a meeting.
  const ended = new Set<string>();
  const replaced = new Set<string>();
  for (const r of linked) {
    if (r.trigger_event === "BOOKING_CANCELLED") ended.add(r.booking_uid);
    if (r.trigger_event === "BOOKING_RESCHEDULED" && r.previous_booking_uid && r.previous_booking_uid !== r.booking_uid) {
      ended.add(r.previous_booking_uid);
      replaced.add(r.previous_booking_uid);
    }
  }
  // Whatever happens to a booking held for review stays in review with it.
  const isBooking = (r: LedgerRow) => r.trigger_event !== "BOOKING_CANCELLED";
  const held = new Set<string>();
  for (let size = -1; size !== held.size; ) {
    size = held.size;
    const accepted = new Set(linked.filter((r) => isBooking(r) && r.state !== "REVIEW" && !held.has(r.id)).map((r) => r.booking_uid));
    if (currentUid) accepted.add(currentUid);
    const refused = new Set(linked.filter((r) => isBooking(r) && !accepted.has(r.booking_uid)).map((r) => r.booking_uid));
    for (const r of linked) {
      const about = isBooking(r) ? r.previous_booking_uid : r.booking_uid;
      if (r.state === "PENDING" && about && refused.has(about)) held.add(r.id);
    }
  }
  const isNew = (r: LedgerRow) => r.state === "PENDING" && !held.has(r.id);
  const bookings = linked
    .filter((r) => isBooking(r) && r.state !== "REVIEW" && !held.has(r.id))
    .sort((a, b) => Date.parse(a.start_time ?? "") - Date.parse(b.start_time ?? "") || (a.booking_uid < b.booking_uid ? -1 : 1));
  const live = bookings.filter((r) => !ended.has(r.booking_uid));
  // Chosen by meeting time, never by arrival: the next meeting, else the latest.
  const pick = (from_: LedgerRow[]) =>
    (from_.find((r) => isFuture(r.start_time)) ?? from_.at(-1))?.booking_uid ?? null;
  const lastKnown = pick(live) ?? bookings.filter((r) => !replaced.has(r.booking_uid)).at(-1)?.booking_uid ?? currentUid;
  const result = (status: LeadStatus, bookingUid: string | null): BookingOutcome =>
    ({ connected, held, status, bookingUid, review: null });
  const review = (reason: string): BookingOutcome =>
    ({ connected, held, status: from, bookingUid: currentUid, review: reason });

  if (from === "MEETING_SCHEDULED") {
    if (currentUid && !ended.has(currentUid)) {
      // A stored booking that predates the ledger stands until it ends.
      return result(from, live.some((r) => r.booking_uid === currentUid) ? pick(live) : currentUid);
    }
    // A meeting reported now counts even if its time just passed: it was held.
    // One reported earlier does not come back once its time has gone.
    const next = pick(live.filter((r) => isNew(r) || isFuture(r.start_time)));
    return next ? result(from, next) : result("NURTURE", lastKnown);
  }
  if (from === "NURTURE") {
    // Only a newly reported meeting that is still ahead reopens the lead.
    const fresh = live.filter(isNew);
    if (fresh.length === 0) return result(from, lastKnown);
    return fresh.some((r) => isFuture(r.start_time))
      ? result("MEETING_SCHEDULED", pick(live)) : review("start_time_passed");
  }
  // Any other stage: only a new booking, from a stage that permits a meeting,
  // may move the lead. Late changes to old meetings must not undo progress.
  if (!linked.some(isNew)) return result(from, currentUid);
  if (!canTransition(from, "MEETING_SCHEDULED")) return review("invalid_transition");
  if (!linked.some((r) => isNew(r) && r.trigger_event === "BOOKING_CREATED")) return review("lead_progressed");
  const next = pick(live);
  return next ? result("MEETING_SCHEDULED", next) : result("NURTURE", lastKnown);
}

export type SettleResult = "applied" | "unchanged" | "pending" | "review";

/** Brings one lead in line with its booking history, in one transaction. */
export async function settleLeadBookings(leadId: number, ctx: EventContext): Promise<SettleResult> {
  const client = await db.connect();
  try {
    await client.sql`BEGIN`;
    const { rows: leads } = await client.sql`
      SELECT lead_status, calendar_event_id FROM demo_requests WHERE id = ${leadId} FOR UPDATE
    `;
    if (leads.length !== 1) {
      await client.sql`ROLLBACK`;
      return "pending";
    }
    const from = leads[0].lead_status as LeadStatus;
    const currentUid = leads[0].calendar_event_id as string | null;

    // Claim unattributed deliveries about bookings this lead has ever held. One
    // whose signed reference names another lead is held for review instead.
    for (let claimed = 1; claimed > 0; ) {
      const { rows } = await client.sql`
        UPDATE calendar_webhook_deliveries d
        SET lead_id = CASE WHEN COALESCE(d.claimed_lead_id, ${leadId}) = ${leadId} THEN ${leadId}::int END,
            state = CASE WHEN COALESCE(d.claimed_lead_id, ${leadId}) = ${leadId} THEN 'PENDING' ELSE 'REVIEW' END,
            reason = CASE WHEN COALESCE(d.claimed_lead_id, ${leadId}) = ${leadId} THEN d.reason ELSE 'reference_conflict' END,
            updated_at = NOW()
        WHERE d.lead_id IS NULL AND d.state = 'PENDING' AND (
          d.booking_uid = ${currentUid} OR d.previous_booking_uid = ${currentUid}
          OR EXISTS (
            SELECT 1 FROM calendar_webhook_deliveries o
            WHERE o.lead_id = ${leadId} AND (
              o.booking_uid IN (d.booking_uid, d.previous_booking_uid)
              OR o.previous_booking_uid IN (d.booking_uid, d.previous_booking_uid))))
        RETURNING d.id
      `;
      claimed = rows.length;
    }

    const { rows } = await client.sql`
      SELECT id, trigger_event, delivery_key, booking_uid, previous_booking_uid, start_time, end_time, state, recorded_by
      FROM calendar_webhook_deliveries WHERE lead_id = ${leadId} ORDER BY id
    `;
    const ledger = (rows as unknown as LedgerRow[]).map((r) => ({ ...r, id: String(r.id) }));
    const outcome = deriveBookingOutcome(ledger, from, currentUid);
    const fresh = ledger.filter((r) => r.state === "PENDING" && outcome.connected.has(r.id));
    if (fresh.length === 0) {
      const waiting = ledger.some((r) => r.state === "PENDING");
      await client.sql`COMMIT`;
      return waiting ? "pending" : "unchanged";
    }

    const reviewReason = (r: LedgerRow) => outcome.review ?? (outcome.held.has(r.id) ? "booking_in_review" : null);
    for (const r of fresh) {
      const reason = reviewReason(r);
      if (reason === null) {
        const externalId = r.delivery_key.slice(r.trigger_event.length + 1);
        const metadata = {
          bookingUid: r.booking_uid,
          previousBookingUid: r.previous_booking_uid ?? undefined,
          startTime: r.start_time ?? undefined,
          endTime: r.end_time ?? undefined,
          recordedBy: r.recorded_by === "webhook" ? undefined : r.recorded_by,
        };
        await client.sql`
          INSERT INTO lead_events
            (lead_id, event_type, actor_type, actor_id, source, request_id, external_id, metadata)
          VALUES
            (${leadId}, ${BOOKING_EVENTS[r.trigger_event]}, ${ctx.actorType}, ${ctx.actorId ?? null},
             ${ctx.source ?? null}, ${ctx.requestId ?? null}, ${externalId}, ${JSON.stringify(metadata)}::jsonb)
          ON CONFLICT (event_type, external_id) WHERE external_id IS NOT NULL DO NOTHING
        `;
      }
      await client.sql`
        UPDATE calendar_webhook_deliveries
        SET state = ${reason === null ? "APPLIED" : "REVIEW"}, reason = ${reason}, updated_at = NOW()
        WHERE id = ${r.id}
      `;
    }

    if (outcome.status !== from) {
      if (outcome.status === "MEETING_SCHEDULED") {
        await client.sql`
          UPDATE demo_requests
          SET calendar_event_id = ${outcome.bookingUid}, lead_status = 'MEETING_SCHEDULED',
              meeting_scheduled_at = COALESCE(meeting_scheduled_at, NOW()), updated_at = NOW()
          WHERE id = ${leadId}
        `;
      } else {
        await client.sql`
          UPDATE demo_requests
          SET calendar_event_id = ${outcome.bookingUid}, lead_status = ${outcome.status}, updated_at = NOW()
          WHERE id = ${leadId}
        `;
      }
      await client.sql`
        INSERT INTO lead_events
          (lead_id, event_type, from_status, to_status, actor_type, actor_id, source, request_id, metadata)
        VALUES
          (${leadId}, 'STATUS_TRANSITIONED', ${from}, ${outcome.status}, ${ctx.actorType},
           ${ctx.actorId ?? null}, ${ctx.source ?? null}, ${ctx.requestId ?? null},
           ${JSON.stringify({ bookingUid: outcome.bookingUid ?? undefined })}::jsonb)
      `;
    } else if (outcome.bookingUid !== currentUid) {
      await client.sql`
        UPDATE demo_requests SET calendar_event_id = ${outcome.bookingUid}, updated_at = NOW()
        WHERE id = ${leadId}
      `;
    }
    await client.sql`COMMIT`;
    return fresh.some((r) => reviewReason(r) === null) ? "applied" : "review";
  } catch (err) {
    try { await client.sql`ROLLBACK`; } catch { /* retain original error */ }
    throw err;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// recordLeadEvent — non-transition events (emails, opens, saves, reminders)
// ---------------------------------------------------------------------------

export type RecordEventResult =
  | { ok: true; eventId: number }
  | { ok: false; reason: "duplicate_external_id" };

export async function recordLeadEvent(
  leadId: number,
  eventType: LeadEventType,
  ctx: EventContext
): Promise<RecordEventResult> {
  // ON CONFLICT targets the partial unique index on (event_type, external_id)
  // — duplicate provider deliveries no-op instead of throwing.
  const { rows } = await sql`
    INSERT INTO lead_events
      (lead_id, event_type, actor_type, actor_id, source,
       request_id, external_id, metadata)
    VALUES
      (${leadId}, ${eventType}, ${ctx.actorType}, ${ctx.actorId ?? null},
       ${ctx.source ?? null}, ${ctx.requestId ?? null},
       ${ctx.externalId ?? null}, ${JSON.stringify(ctx.metadata ?? {})}::jsonb)
    ON CONFLICT (event_type, external_id) WHERE external_id IS NOT NULL
    DO NOTHING
    RETURNING id
  `;

  if (rows.length === 0) {
    return { ok: false, reason: "duplicate_external_id" };
  }
  return { ok: true, eventId: rows[0].id as number };
}

// ---------------------------------------------------------------------------
// Email domain classification (soft-flag doctrine; disposable detection is a
// separate concern and lives in qualification.ts when built)
// ---------------------------------------------------------------------------

const FREE_EMAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "msn.com",
  "yahoo.com",
  "ymail.com",
  "aol.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "proton.me",
  "protonmail.com",
  "gmx.com",
  "gmx.net",
  "mail.com",
  "zoho.com",
]);

export type EmailDomainType = "WORK" | "FREE" | "UNKNOWN";

export function classifyEmailDomain(email: string): EmailDomainType {
  const at = email.lastIndexOf("@");
  if (at === -1) return "UNKNOWN";
  const domain = email.slice(at + 1).trim().toLowerCase();
  if (!domain.includes(".")) return "UNKNOWN";
  return FREE_EMAIL_DOMAINS.has(domain) ? "FREE" : "WORK";
}

// ---------------------------------------------------------------------------
// createLeadWithEvent — atomic lead creation + LEAD_CREATED
// ---------------------------------------------------------------------------
//
// Lead insert and its LEAD_CREATED event share one transaction and one
// connection. New writes use separated name fields; legacy `name` is
// populated with the formatted combination only while existing readers
// depend on it (removal is a later migration task).

export interface CreateLeadInput {
  firstName: string;
  lastName?: string;
  /** Already normalized (trimmed, lowercased) by the caller. */
  email: string;
  /** Optional at intake (Stage C ruling); discovery fills them in. */
  company?: string;
  jobTitle?: string;
  employees?: string;
  source: string;
  emailDomainType: EmailDomainType;
}

export async function createLeadWithEvent(
  input: CreateLeadInput,
  ctx: EventContext
): Promise<{ id: number }> {
  const legacyName = [input.firstName, input.lastName]
    .filter(Boolean)
    .join(" ");

  const client = await db.connect();
  try {
    await client.sql`BEGIN`;

    const { rows } = await client.sql`
      INSERT INTO demo_requests
        (name, first_name, last_name, email, company, job_title,
         employees, source, email_domain_type, lead_status)
      VALUES
        (${legacyName}, ${input.firstName}, ${input.lastName ?? null},
         ${input.email}, ${input.company ?? null}, ${input.jobTitle ?? null},
         ${input.employees ?? null}, ${input.source}, ${input.emailDomainType},
         'NEW')
      RETURNING id
    `;
    const id = rows[0].id as number;

    await client.sql`
      INSERT INTO lead_events
        (lead_id, event_type, to_status, actor_type, actor_id,
         source, request_id, external_id, metadata)
      VALUES
        (${id}, 'LEAD_CREATED', 'NEW', ${ctx.actorType},
         ${ctx.actorId ?? null}, ${ctx.source ?? null},
         ${ctx.requestId ?? null}, ${ctx.externalId ?? null},
         ${JSON.stringify(ctx.metadata ?? {})}::jsonb)
    `;

    await client.sql`COMMIT`;
    return { id };
  } catch (err) {
    try {
      await client.sql`ROLLBACK`;
    } catch {
      // connection-level failure; original error is what matters
    }
    throw err;
  } finally {
    client.release();
  }
}
