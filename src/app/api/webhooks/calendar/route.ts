// POST /api/webhooks/calendar — Cal.com booking webhook.
//
// Verified (HMAC of raw body), idempotent (per-delivery external_id
// against the lead_events unique index), and lifecycle-integrated:
//
//   BOOKING_CREATED     → MEETING_BOOKED event, calendar_event_id set,
//                         transition → MEETING_SCHEDULED
//   BOOKING_RESCHEDULED → MEETING_RESCHEDULED event (status unchanged)
//   BOOKING_CANCELLED   → MEETING_CANCELLED event,
//                         transition MEETING_SCHEDULED → NURTURE
//
// Every verified delivery is recorded in calendar_webhook_deliveries before
// it is applied, because Cal.com guarantees neither order nor redelivery.
// Only signature failures return 401, malformed payloads 400 and database
// failures 500. Stored data: booking uids, meeting times, status. Runbook:
// docs/CALENDAR_WEBHOOK_RECONCILIATION.md

import { NextRequest, NextResponse } from "next/server";
import {
  verifyCalcomSignature,
  parseCalcomEvent,
  processCalendarDelivery,
} from "@/lib/commercial/scheduling";

export async function POST(request: NextRequest) {
  const requestId = crypto.randomUUID();

  try {
    const rawBody = await request.text();
    const signature = request.headers.get("x-cal-signature-256");
    if (!verifyCalcomSignature(rawBody, signature)) {
      return NextResponse.json({ error: "invalid_signature" }, { status: 401 });
    }

    let body: unknown;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: "invalid_json" }, { status: 400 });
    }

    const event = parseCalcomEvent(body);
    if (!event) {
      // Signed but unrecognized trigger/shape — acknowledge, don't retry.
      return NextResponse.json({ received: true, handled: false });
    }

    const result = await processCalendarDelivery(event, requestId);
    if (result === "duplicate") {
      return NextResponse.json({ received: true, duplicate: true });
    }
    if (result !== "applied") {
      // Stored, not lost: PENDING replays automatically, REVIEW needs an operator.
      console.warn(
        `[calendar-webhook:${requestId}] ${result} booking ${event.bookingUid} (${event.trigger})`
      );
      return NextResponse.json({ received: true, handled: false });
    }
    return NextResponse.json({ received: true, handled: true });
  } catch (error) {
    console.error(`[calendar-webhook:${requestId}] error:`, error);
    // Reported as failed delivery in Cal.com. If the delivery was recorded it
    // is replayed later; a redelivery is also safe.
    return NextResponse.json({ error: "server_error" }, { status: 500 });
  }
}
