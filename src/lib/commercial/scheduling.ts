// lib/commercial/scheduling.ts
//
// Cal.com integration (Phase 1: hosted). Scheduling is a component in
// the commercial lifecycle, not the center of it: PSE owns the lead, the
// events, and the states; Cal.com owns calendars and availability.
//
// Doctrine:
// - Webhooks require signature verification (HMAC-SHA256 of the raw
//   body, x-cal-signature-256) and idempotency via the lead_events
//   unique index on (event_type, external_id).
// - Only the external booking uid, meeting times, and meeting status are
//   stored. No attendee data beyond what the lead already provided.
// - lead_status changes only through the lifecycle owner (lifecycle.ts).
// - The leadRef in booking metadata is an attribution reference (links.ts
//   signed ref), not an authorization credential.

import crypto from "node:crypto";
import { signLeadRef, verifyLeadRef } from "./links";
import { applyCalendarEvent } from "./lifecycle";
import { sql } from "@vercel/postgres";

// ---------------------------------------------------------------------------
// Scheduling URL
// ---------------------------------------------------------------------------

function activeBookingBase(): string | undefined {
  if (process.env.PSE_BOOKING_MODE !== "discovery") return process.env.CALCOM_EVENT_URL;

  // Discovery must be attributable. Never fall back to a demo URL.
  if (!process.env.LINK_SIGNING_SECRET || !process.env.CALCOM_DISCOVERY_EVENT_URL) return;
  try {
    const url = new URL(process.env.CALCOM_DISCOVERY_EVENT_URL);
    const path = url.pathname.replace(/\/$/, "");
    const demo = process.env.CALCOM_EVENT_URL ? new URL(process.env.CALCOM_EVENT_URL) : null;
    if (url.origin !== "https://cal.com" || url.username || url.password ||
        url.search || url.hash || !/^\/[a-z0-9-]+\/[a-z0-9-]+$/i.test(path) ||
        path === demo?.pathname.replace(/\/$/, "")) return;
    return url.href;
  } catch {
    return;
  }
}

export function schedulingConfigured(): boolean {
  return Boolean(activeBookingBase());
}

/**
 * Builds the prospect's scheduling link: Cal.com event URL with prefill
 * and a signed lead reference in metadata for webhook correlation.
 * Returns null when scheduling is not configured.
 */
export function buildSchedulingUrl(lead: {
  id: number;
  email: string;
  firstName?: string | null;
  lastName?: string | null;
}): string | null {
  const base = activeBookingBase();
  if (!base) return null;

  const url = new URL(base);
  const name = [lead.firstName, lead.lastName].filter(Boolean).join(" ");
  if (name) url.searchParams.set("name", name);
  url.searchParams.set("email", lead.email);
  const ref = signLeadRef(lead.id);
  if (ref) url.searchParams.set("metadata[leadRef]", ref);
  return url.toString();
}

// ---------------------------------------------------------------------------
// Webhook signature verification
// ---------------------------------------------------------------------------

export function verifyCalcomSignature(
  rawBody: string,
  signatureHeader: string | null
): boolean {
  const secret = process.env.CALCOM_WEBHOOK_SECRET;
  // Fail closed: unset secret means no webhook is trusted.
  if (!secret || !signatureHeader) return false;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(rawBody)
    .digest("hex");
  const a = Buffer.from(signatureHeader.trim().toLowerCase(), "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---------------------------------------------------------------------------
// Payload parsing
// ---------------------------------------------------------------------------

export type CalcomTrigger =
  | "BOOKING_CREATED"
  | "BOOKING_RESCHEDULED"
  | "BOOKING_CANCELLED";

export interface CalcomBookingEvent {
  trigger: CalcomTrigger;
  bookingUid: string;
  /** Cal.com prior booking UID on a reschedule; never inferred from attendee email. */
  previousBookingUid?: string;
  startTime?: string;
  endTime?: string;
  attendeeEmails: string[];
  leadRef?: string;
  /** Cal.com event slug, e.g. "pse-discovery-call". */
  eventSlug?: string;
}

const TRIGGERS: readonly string[] = [
  "BOOKING_CREATED",
  "BOOKING_RESCHEDULED",
  "BOOKING_CANCELLED",
];

export function parseCalcomEvent(body: unknown): CalcomBookingEvent | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  const trigger = record.triggerEvent;
  if (typeof trigger !== "string" || !TRIGGERS.includes(trigger)) return null;

  const payload = record.payload;
  if (!payload || typeof payload !== "object") return null;
  const p = payload as Record<string, unknown>;

  const bookingUid = typeof p.uid === "string" ? p.uid : null;
  if (!bookingUid) return null;

  const attendees = Array.isArray(p.attendees) ? p.attendees : [];
  const attendeeEmails = attendees
    .map((a) =>
      a && typeof a === "object" && typeof (a as { email?: unknown }).email === "string"
        ? ((a as { email: string }).email as string).trim().toLowerCase()
        : null
    )
    .filter((e): e is string => Boolean(e));

  const metadata =
    p.metadata && typeof p.metadata === "object"
      ? (p.metadata as Record<string, unknown>)
      : {};
  // Supplied but malformed metadata is NOT an absent legacy attribution.
  // Treat non-string values as invalid references, never as permission to
  // downgrade the provider event to attendee-email matching.
  const refWasSupplied = Object.prototype.hasOwnProperty.call(metadata, "leadRef");
  const leadRef = refWasSupplied
    ? (typeof metadata.leadRef === "string" ? metadata.leadRef : "")
    : undefined;

  return {
    trigger: trigger as CalcomTrigger,
    bookingUid,
    previousBookingUid:
      trigger === "BOOKING_RESCHEDULED" && typeof p.rescheduleUid === "string" && p.rescheduleUid.trim()
        ? p.rescheduleUid.trim() : undefined,
    startTime: typeof p.startTime === "string" ? p.startTime : undefined,
    endTime: typeof p.endTime === "string" ? p.endTime : undefined,
    attendeeEmails,
    leadRef,
    eventSlug: typeof p.type === "string" ? p.type : undefined,
  };
}

/**
 * Per-delivery idempotency key. Booking uid is unique per booking for
 * CREATED/CANCELLED (each occurs once); reschedules of one booking are
 * distinguished by the new start time.
 */
export function externalIdFor(event: CalcomBookingEvent): string {
  return event.trigger === "BOOKING_RESCHEDULED"
    ? `${event.bookingUid}:${event.startTime ?? "unknown"}`
    : event.bookingUid;
}

// ---------------------------------------------------------------------------
// Lead resolution: strict signed leadRef; email only when no ref was supplied
// ---------------------------------------------------------------------------

/**
 * Once a discovery event exists, its bookings always carry a signed leadRef.
 * An unsigned booking may then be matched by email only if Cal.com says it is
 * for the separate 30-minute event.
 */
function unsignedBookingAllowed(event: CalcomBookingEvent): boolean {
  if (process.env.PSE_BOOKING_MODE !== "discovery" && !process.env.CALCOM_DISCOVERY_EVENT_URL) {
    return true;
  }
  try {
    const slug = new URL(process.env.CALCOM_EVENT_URL ?? "").pathname.split("/").filter(Boolean).pop();
    return Boolean(slug) && event.eventSlug === slug;
  } catch {
    return false;
  }
}

/**
 * What may identify the lead, decided without the database: either a verified
 * leadRef (which must still belong to an attendee) or, only when no reference
 * was supplied, one distinct attendee email that must match exactly one lead.
 * A supplied but invalid reference yields neither and never becomes an email
 * lookup; otherwise a forged ref could target a different lead.
 */
function attributionClaim(event: CalcomBookingEvent): { refLeadId: number | null; email: string | null } {
  if (event.leadRef !== undefined) return { refLeadId: verifyLeadRef(event.leadRef), email: null };
  const emails = [...new Set(event.attendeeEmails)];
  return {
    refLeadId: null,
    email: event.trigger === "BOOKING_CREATED" && unsignedBookingAllowed(event) && emails.length === 1
      ? emails[0] : null,
  };
}

/**
 * Cal.com sends no booking metadata on cancellation and does not carry it over
 * on reschedule. The booking UID stored at creation is exact; email could pick
 * a different lead for a returning prospect.
 */
async function findLeadByBooking(uid: string, previousUid: string | null): Promise<number | null> {
  const { rows } = await sql`
    SELECT id FROM demo_requests
    WHERE calendar_event_id = ${uid} OR calendar_event_id = ${previousUid ?? uid}
    LIMIT 2
  `;
  return rows.length === 1 ? (rows[0].id as number) : null;
}

// ---------------------------------------------------------------------------
// Durable delivery processing
//
// Cal.com guarantees neither order nor redelivery. Every verified delivery is
// recorded first, then applied. One that cannot be applied yet stays PENDING
// and is replayed as soon as a later delivery makes its booking known.
// ---------------------------------------------------------------------------

interface Delivery {
  id: number;
  trigger_event: CalcomTrigger;
  delivery_key: string;
  booking_uid: string;
  previous_booking_uid: string | null;
  start_time: string | null;
  end_time: string | null;
  lead_id: number | null;
  state: "PENDING" | "APPLIED" | "REVIEW";
  reason: string | null;
}

export type DeliveryResult = "applied" | "duplicate" | "pending" | "review";

const EVENT_TYPES = {
  BOOKING_CREATED: "MEETING_BOOKED",
  BOOKING_RESCHEDULED: "MEETING_RESCHEDULED",
  BOOKING_CANCELLED: "MEETING_CANCELLED",
} as const;

/** Cal.com may not redeliver, so absorb brief connection failures here. */
async function withRetry<T>(work: () => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (attempt === attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 100));
    }
  }
}

async function applyDelivery(d: Delivery, requestId: string): Promise<DeliveryResult> {
  const leadId = d.lead_id ?? (d.trigger_event === "BOOKING_CREATED"
    ? null
    : await findLeadByBooking(d.booking_uid, d.previous_booking_uid));
  if (leadId === null) {
    await sql`
      UPDATE calendar_webhook_deliveries
      SET reason = 'no_matching_booking', updated_at = NOW()
      WHERE id = ${d.id} AND state = 'PENDING'
    `;
    return "pending";
  }

  const externalId = d.delivery_key.slice(d.trigger_event.length + 1);
  const applied = await applyCalendarEvent(
    leadId, EVENT_TYPES[d.trigger_event], d.booking_uid, externalId,
    {
      actorType: "CALENDAR_PROVIDER",
      source: "api/webhooks/calendar",
      requestId,
      externalId,
      metadata: {
        bookingUid: d.booking_uid,
        previousBookingUid: d.previous_booking_uid ?? undefined,
        startTime: d.start_time ?? undefined,
        endTime: d.end_time ?? undefined,
      },
    },
    d.previous_booking_uid ?? undefined,
    d.id
  );
  if (!applied.ok) {
    // A mismatch can resolve itself when an earlier event arrives. A forbidden
    // transition cannot, so it goes to the operator.
    const state = applied.reason === "booking_mismatch" ? "PENDING" : "REVIEW";
    await sql`
      UPDATE calendar_webhook_deliveries
      SET state = ${state}, reason = ${applied.reason}, updated_at = NOW()
      WHERE id = ${d.id} AND state = 'PENDING'
    `;
    return state === "PENDING" ? "pending" : "review";
  }
  return applied.duplicate ? "duplicate" : "applied";
}

/**
 * Applies PENDING deliveries whose booking a lead now holds, plus any whose
 * processing was interrupted (no reason recorded). A booking held behind
 * another one is applied only once its lead has no active meeting, and goes to
 * the operator instead if its start time has passed by then.
 */
async function replayPending(requestId: string): Promise<void> {
  for (let pass = 0; pass < 20; pass++) {
    let progressed = false;
    // Page by id so rows that stay open never block later ones.
    for (let lastId = 0; ; ) {
      const { rows } = await sql`
        SELECT d.id, d.trigger_event, d.delivery_key, d.booking_uid,
               d.previous_booking_uid, d.start_time, d.end_time, d.lead_id, d.state, d.reason
        FROM calendar_webhook_deliveries d
        WHERE d.state = 'PENDING' AND d.id > ${lastId} AND (
          (d.reason IS NULL AND d.updated_at < NOW() - INTERVAL '1 minute')
          OR (d.trigger_event <> 'BOOKING_CREATED' AND EXISTS (
            SELECT 1 FROM demo_requests l
            WHERE l.calendar_event_id IN (d.booking_uid, d.previous_booking_uid)))
          OR (d.trigger_event = 'BOOKING_CREATED' AND d.reason IS NOT NULL AND EXISTS (
            SELECT 1 FROM demo_requests l
            WHERE l.id = d.lead_id AND l.lead_status <> 'MEETING_SCHEDULED'))
        )
        ORDER BY d.id LIMIT 50
      `;
      if (rows.length === 0) break;
      for (const d of rows as unknown as Delivery[]) {
        lastId = Number(d.id);
        try {
          if (d.trigger_event === "BOOKING_CREATED" && d.reason !== null &&
              !(Date.parse(d.start_time ?? "") > Date.now())) {
            await sql`
              UPDATE calendar_webhook_deliveries
              SET state = 'REVIEW', reason = 'start_time_passed', updated_at = NOW()
              WHERE id = ${d.id} AND state = 'PENDING'
            `;
            continue;
          }
          const result = await applyDelivery(d, requestId);
          if (result === "applied" || result === "duplicate") progressed = true;
        } catch (error) {
          // One failing delivery must not block the others; it stays PENDING.
          console.error(`[calendar-webhook:${requestId}] replay of delivery ${d.id} failed:`, error);
        }
      }
    }
    if (!progressed) return;
  }
}

export async function processCalendarDelivery(
  event: CalcomBookingEvent,
  requestId: string
): Promise<DeliveryResult> {
  // Reschedules and cancellations without a reference are matched by booking
  // UID after capture, so a concurrent delivery cannot be missed.
  const needsAttribution = event.trigger === "BOOKING_CREATED" || event.leadRef !== undefined;
  const claim = attributionClaim(event);
  const key = `${event.trigger}:${externalIdFor(event)}`;

  // Attribution and capture are one statement: if the database is reachable the
  // delivery is recorded. If it is not, the log names the booking so it can be
  // reconciled (docs/CALENDAR_WEBHOOK_RECONCILIATION.md).
  const { rows } = await withRetry(() => sql`
    INSERT INTO calendar_webhook_deliveries
      (delivery_key, trigger_event, booking_uid, previous_booking_uid,
       start_time, end_time, lead_id, state, reason)
    SELECT ${key}::text, ${event.trigger}::text, ${event.bookingUid}::text,
           ${event.previousBookingUid ?? null}::text, ${event.startTime ?? null}::text,
           ${event.endTime ?? null}::text, claim.lead_id,
           CASE WHEN ${needsAttribution}::boolean AND claim.lead_id IS NULL THEN 'REVIEW' ELSE 'PENDING' END,
           CASE WHEN ${needsAttribution}::boolean AND claim.lead_id IS NULL THEN 'unattributed' END
    FROM (SELECT COALESCE(
      (SELECT l.id FROM demo_requests l
       WHERE l.id = ${claim.refLeadId}::bigint
         AND lower(l.email) IN (
           SELECT jsonb_array_elements_text(${JSON.stringify(event.attendeeEmails)}::jsonb))),
      (SELECT MIN(l.id) FROM demo_requests l
       WHERE lower(l.email) = ${claim.email}::text HAVING COUNT(l.id) = 1)
    ) AS lead_id) claim
    ON CONFLICT (delivery_key) DO UPDATE SET updated_at = NOW()
    RETURNING id, trigger_event, delivery_key, booking_uid, previous_booking_uid,
              start_time, end_time, lead_id, state, reason
  `, 5).catch((error) => {
    console.error(`[calendar-webhook:${requestId}] UNCAPTURED ${event.trigger} ${event.bookingUid}`);
    throw error;
  });
  const delivery = rows[0] as unknown as Delivery;
  if (delivery.state === "APPLIED") return "duplicate";
  if (delivery.state === "REVIEW") return "review";

  const result = await withRetry(() => applyDelivery(delivery, requestId));
  try {
    await withRetry(() => replayPending(requestId));
  } catch (error) {
    // This delivery is settled; the others stay PENDING for the next replay.
    console.error(`[calendar-webhook:${requestId}] replay failed:`, error);
  }
  return result;
}

/** Scheduled replay. Returns what is still open, for monitoring. */
export async function replayCalendarDeliveries(
  requestId: string
): Promise<{ pending: number; review: number }> {
  await withRetry(() => replayPending(requestId));
  const { rows } = await sql`
    SELECT state, COUNT(id)::int AS n FROM calendar_webhook_deliveries
    WHERE state <> 'APPLIED' GROUP BY state
  `;
  const count = (state: string) => (rows.find((r) => r.state === state)?.n as number) ?? 0;
  return { pending: count("PENDING"), review: count("REVIEW") };
}
