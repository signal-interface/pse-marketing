import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import crypto from "node:crypto";
import { NextRequest } from "next/server";

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

// Attribution, ordering, replay and recovery run against a real database in
// calendarWebhook.db.test.ts. Here the capture statement is stubbed.
const state: { leadId: number | null; captured: unknown[][]; lookups: string[] } =
  { leadId: 7, captured: [], lookups: [] };

vi.mock("@vercel/postgres", () => ({
  sql: async (strings: TemplateStringsArray, ...v: unknown[]) => {
    const text = strings.join("$").replace(/\s+/g, " ").trim();
    if (text.startsWith("INSERT INTO calendar_webhook_deliveries")) {
      state.captured.push(v);
      return { rows: [{
        id: 1, delivery_key: v[0], trigger_event: v[1], booking_uid: v[2],
        previous_booking_uid: v[3], start_time: v[4], end_time: v[5],
        lead_id: v[6] ? state.leadId : null,
        state: v[6] && state.leadId === null ? "REVIEW" : "PENDING",
      }] };
    }
    if (text.includes("calendar_webhook_deliveries")) return { rows: [] };
    state.lookups.push(text);
    return { rows: state.leadId === null ? [] : [{ id: state.leadId }] };
  },
  db: { connect: vi.fn() },
}));

const mockApply = vi.fn();
vi.mock("@/lib/commercial/lifecycle", () => ({
  applyCalendarEvent: (...args: unknown[]) => mockApply(...args),
}));

import {
  buildSchedulingUrl,
  verifyCalcomSignature,
  parseCalcomEvent,
  externalIdFor,
} from "@/lib/commercial/scheduling";
import { POST } from "../route";

const WEBHOOK_SECRET = "cal-secret";
const LINK_SECRET = "link-secret";

function signedRequest(body: unknown, opts?: { badSignature?: boolean }): NextRequest {
  const raw = JSON.stringify(body);
  const sig = opts?.badSignature
    ? "0".repeat(64)
    : crypto.createHmac("sha256", WEBHOOK_SECRET).update(raw).digest("hex");
  return new NextRequest("http://localhost/api/webhooks/calendar", {
    method: "POST",
    headers: { "x-cal-signature-256": sig },
    body: raw,
  });
}

function bookingPayload(
  trigger: string,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    triggerEvent: trigger,
    payload: {
      uid: "bk_123",
      startTime: "2026-08-01T15:00:00Z",
      endTime: "2026-08-01T15:45:00Z",
      attendees: [{ email: "Jane@Acme.com", name: "Jane" }],
      metadata: {},
      ...overrides,
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  state.leadId = 7;
  state.captured = [];
  state.lookups = [];
  process.env.CALCOM_WEBHOOK_SECRET = WEBHOOK_SECRET;
  process.env.CALCOM_EVENT_URL = "https://cal.com/pse/discovery";
  process.env.LINK_SIGNING_SECRET = LINK_SECRET;
  mockApply.mockResolvedValue({ ok: true, duplicate: false });
});

afterEach(() => {
  delete process.env.CALCOM_WEBHOOK_SECRET;
  delete process.env.CALCOM_EVENT_URL;
  delete process.env.LINK_SIGNING_SECRET;
});

// ---------------------------------------------------------------------------
// URL builder
// ---------------------------------------------------------------------------

describe("buildSchedulingUrl", () => {
  it("builds the prefill + attribution URL", () => {
    const url = buildSchedulingUrl({
      id: 42,
      email: "jane@acme.com",
      firstName: "Jane",
      lastName: "Smith",
    })!;
    const parsed = new URL(url);
    expect(parsed.origin + parsed.pathname).toBe("https://cal.com/pse/discovery");
    expect(parsed.searchParams.get("name")).toBe("Jane Smith");
    expect(parsed.searchParams.get("email")).toBe("jane@acme.com");
    expect(parsed.searchParams.get("metadata[leadRef]")).toMatch(/^42\.[0-9a-f]{32}$/);
  });

  it("preserves the legacy demo link when signing is unavailable", () => {
    delete process.env.LINK_SIGNING_SECRET;
    const url = new URL(buildSchedulingUrl({ id: 42, email: "jane@acme.com" })!);
    expect(url.origin + url.pathname).toBe("https://cal.com/pse/discovery");
    expect(url.searchParams.has("metadata[leadRef]")).toBe(false);
  });

  it("returns null when scheduling is not configured", () => {
    delete process.env.CALCOM_EVENT_URL;
    expect(
      buildSchedulingUrl({ id: 1, email: "a@b.co", firstName: "A", lastName: null })
    ).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Signature + parsing
// ---------------------------------------------------------------------------

describe("verifyCalcomSignature", () => {
  it("accepts a valid signature and rejects invalid/missing/unconfigured", () => {
    const raw = '{"a":1}';
    const good = crypto.createHmac("sha256", WEBHOOK_SECRET).update(raw).digest("hex");
    expect(verifyCalcomSignature(raw, good)).toBe(true);
    expect(verifyCalcomSignature(raw, "deadbeef".repeat(8))).toBe(false);
    expect(verifyCalcomSignature(raw, null)).toBe(false);
    delete process.env.CALCOM_WEBHOOK_SECRET;
    expect(verifyCalcomSignature(raw, good)).toBe(false);
  });
});

describe("parseCalcomEvent / externalIdFor", () => {
  it("parses a booking event and normalizes attendee emails", () => {
    const event = parseCalcomEvent(bookingPayload("BOOKING_CREATED"))!;
    expect(event.trigger).toBe("BOOKING_CREATED");
    expect(event.bookingUid).toBe("bk_123");
    expect(event.attendeeEmails).toEqual(["jane@acme.com"]);
  });

  it("rejects unknown triggers and malformed payloads", () => {
    expect(parseCalcomEvent(bookingPayload("MEETING_ENDED"))).toBeNull();
    expect(parseCalcomEvent({ triggerEvent: "BOOKING_CREATED" })).toBeNull();
    expect(parseCalcomEvent(null)).toBeNull();
  });

  it("reschedules get time-scoped external ids; created/cancelled use the uid", () => {
    const created = parseCalcomEvent(bookingPayload("BOOKING_CREATED"))!;
    const rescheduled = parseCalcomEvent(bookingPayload("BOOKING_RESCHEDULED"))!;
    expect(externalIdFor(created)).toBe("bk_123");
    expect(externalIdFor(rescheduled)).toBe("bk_123:2026-08-01T15:00:00Z");
  });
});

// ---------------------------------------------------------------------------
// Webhook route
// ---------------------------------------------------------------------------

describe("POST /api/webhooks/calendar", () => {
  const ref = () => new URL(buildSchedulingUrl({ id: 42, email: "jane@acme.com" })!)
    .searchParams.get("metadata[leadRef]")!;
  // Values bound into the capture statement that can identify a lead.
  const claim = () => ({ refLeadId: state.captured[0][8], email: state.captured[0][10] });

  it("rejects invalid signatures without recording anything", async () => {
    const res = await POST(signedRequest(bookingPayload("BOOKING_CREATED"), { badSignature: true }));
    expect(res.status).toBe(401);
    expect(state.captured).toHaveLength(0);
    expect(mockApply).not.toHaveBeenCalled();
  });

  it("claims the lead in a verified reference and never an email alongside it", async () => {
    const res = await POST(signedRequest(bookingPayload("BOOKING_CREATED", { metadata: { leadRef: ref() } })));
    expect(await res.json()).toEqual({ received: true, handled: true });
    expect(claim()).toEqual({ refLeadId: 42, email: null });
    expect(mockApply).toHaveBeenCalledWith(
      7, "MEETING_BOOKED", "bk_123", "bk_123",
      expect.objectContaining({ actorType: "CALENDAR_PROVIDER" }), undefined, 1);
  });

  it.each([[""], [" "], ["invalid"], ["42."], ["42.invalid"], [null], [42], [false], [{ id: 42 }], [["42.sig"]]])(
    "makes no claim at all for the supplied bad reference %j", async (leadRef) => {
      state.leadId = null;
      const res = await POST(signedRequest(bookingPayload("BOOKING_CREATED", { metadata: { leadRef } })));
      expect(await res.json()).toEqual({ received: true, handled: false });
      expect(claim()).toEqual({ refLeadId: null, email: null });
      expect(mockApply).not.toHaveBeenCalled();
    });

  it("claims a single attendee email only when no reference was supplied", async () => {
    await POST(signedRequest(bookingPayload("BOOKING_CREATED")));
    expect(claim()).toEqual({ refLeadId: null, email: "jane@acme.com" });
    state.captured = [];
    await POST(signedRequest(bookingPayload("BOOKING_CREATED", {
      attendees: [{ email: "a@t.co" }, { email: "b@t.co" }] })));
    expect(claim()).toEqual({ refLeadId: null, email: null });
  });

  it.each([
    ["BOOKING_CANCELLED", "MEETING_CANCELLED", "bk_new", undefined],
    ["BOOKING_RESCHEDULED", "MEETING_RESCHEDULED", "bk_new:2026-08-01T15:00:00Z", "bk_123"],
  ])("%s without a reference resolves by stored booking UID, not email", async (trigger, type, externalId, previous) => {
    const res = await POST(signedRequest(
      bookingPayload(trigger, { uid: "bk_new", rescheduleUid: "bk_123", metadata: undefined })));
    expect(await res.json()).toEqual({ received: true, handled: true });
    expect(claim()).toEqual({ refLeadId: null, email: null });
    expect(state.lookups).toHaveLength(1);
    expect(state.lookups[0]).toContain("calendar_event_id");
    expect(state.lookups[0]).not.toContain("email");
    expect(mockApply).toHaveBeenCalledWith(7, type, "bk_new", externalId, expect.anything(), previous, 1);
  });

  it("reports a duplicate without applying the event twice", async () => {
    mockApply.mockResolvedValueOnce({ ok: true, duplicate: true });
    const res = await POST(signedRequest(bookingPayload("BOOKING_CREATED")));
    expect(await res.json()).toMatchObject({ duplicate: true });
    expect(mockApply).toHaveBeenCalledTimes(1);
  });

  it("keeps failed business-rule reconciliations visibly unhandled", async () => {
    mockApply.mockResolvedValueOnce({ ok: false, reason: "invalid_transition" });
    const res = await POST(signedRequest(bookingPayload("BOOKING_CREATED")));
    expect(await res.json()).toEqual({ received: true, handled: false });
  });

  it("returns 500 when the database stays down, with the delivery already recorded", async () => {
    mockApply.mockRejectedValue(new Error("db disconnected"));
    const res = await POST(signedRequest(bookingPayload("BOOKING_CREATED")));
    expect(res.status).toBe(500);
    expect(state.captured).toHaveLength(1);
  });
});
