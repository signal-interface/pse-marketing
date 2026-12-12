import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// ---------------------------------------------------------------------------
// Mocks — the route is tested in isolation; lifecycle behavior has its own
// suite in src/lib/commercial/__tests__/lifecycle.test.ts.
// ---------------------------------------------------------------------------

const mockCreateLead = vi.fn();
const mockTransition = vi.fn();
const mockRecordEvent = vi.fn();
vi.mock("@/lib/commercial/lifecycle", () => ({
  createLeadWithEvent: (...args: unknown[]) => mockCreateLead(...args),
  transitionLead: (...args: unknown[]) => mockTransition(...args),
  recordLeadEvent: (...args: unknown[]) => mockRecordEvent(...args),
  classifyEmailDomain: (email: string) =>
    email.endsWith("@gmail.com") ? "FREE" : "WORK",
}));

const mockLimit = vi.fn();
vi.mock("@/lib/rateLimiter", () => ({
  checkAndIncrementScopedLimit: (...args: unknown[]) => mockLimit(...args),
}));

vi.mock("@/lib/commercial/links", () => ({
  signLeadRef: vi.fn(() => "42.abc"),
}));

const mockSend = vi.fn();
vi.mock("resend", () => ({
  Resend: class {
    emails = { send: mockSend };
  },
}));

import { signLeadRef } from "@/lib/commercial/links";
import { POST } from "../route";

const VALID_BODY = {
  firstName: "Jane",
  lastName: "Smith",
  email: "Jane@Acme.com",
  company: "Acme",
  jobTitle: "Payroll Director",
  employees: "51-200",
  source: "pse-marketing",
};

function makeRequest(body: Record<string, unknown>): NextRequest {
  return new NextRequest("http://localhost/api/demo-request", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-forwarded-for": "203.0.113.9",
    },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("COMMERCIAL_IP_HASH_SALT", "test-salt");
  // Default test posture: a video exists, so the VIDEO_SENT ladder runs.
  // The unconfigured case is tested explicitly below.
  vi.stubEnv("PSE_OVERVIEW_VIDEO_URL", "https://video.example/pse-overview");
  vi.stubEnv("CALCOM_EVENT_URL", "");
  vi.stubEnv("PSE_BOOKING_MODE", "");
  vi.stubEnv("CALCOM_DISCOVERY_EVENT_URL", "");
  vi.stubEnv("LINK_SIGNING_SECRET", "");
  mockLimit.mockResolvedValue({ allowed: true, count: 1 });
  mockCreateLead.mockResolvedValue({ id: 42 });
  mockTransition.mockResolvedValue({
    ok: true,
    leadId: 42,
    from: "NEW",
    to: "VIDEO_SENT",
    noop: false,
  });
  mockRecordEvent.mockResolvedValue({ ok: true, eventId: 1 });
  mockSend.mockResolvedValue({ data: { id: "resend-id" }, error: null });
});

describe("POST /api/demo-request", () => {
  it("fails closed (503, no side effects) when COMMERCIAL_IP_HASH_SALT is unset", async () => {
    vi.stubEnv("COMMERCIAL_IP_HASH_SALT", "");
    const res = await POST(makeRequest(VALID_BODY));
    expect(res.status).toBe(503);
    expect(mockLimit).not.toHaveBeenCalled();
    expect(mockCreateLead).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("happy path: creates lead, transitions, sends two emails, records outcomes", async () => {
    const res = await POST(makeRequest(VALID_BODY));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });

    // Lead created with normalized email and classification
    expect(mockCreateLead).toHaveBeenCalledTimes(1);
    expect(mockCreateLead.mock.calls[0][0]).toMatchObject({
      firstName: "Jane",
      email: "jane@acme.com",
      emailDomainType: "WORK",
    });

    // VIDEO_SENT only via transitionLead
    expect(mockTransition).toHaveBeenCalledWith(
      42,
      "VIDEO_SENT",
      expect.objectContaining({ actorType: "SYSTEM" })
    );

    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(mockRecordEvent).toHaveBeenCalledTimes(2);
    expect(mockRecordEvent).toHaveBeenNthCalledWith(
      1,
      42,
      "EMAIL_SENT",
      expect.objectContaining({ metadata: expect.objectContaining({ kind: "internal" }) })
    );
    expect(mockRecordEvent).toHaveBeenNthCalledWith(
      2,
      42,
      "EMAIL_SENT",
      expect.objectContaining({ metadata: expect.objectContaining({ kind: "journey" }) })
    );
  });

  it("stays NEW when no video is configured — VIDEO_SENT never asserted without a video", async () => {
    vi.stubEnv("PSE_OVERVIEW_VIDEO_URL", "");
    const res = await POST(makeRequest(VALID_BODY));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });

    // Lead created, but no lifecycle claim about an unsent video.
    expect(mockCreateLead).toHaveBeenCalledTimes(1);
    expect(mockTransition).not.toHaveBeenCalled();

    // Both emails still go out; the journey email degrades to a plain
    // acknowledgment (no video block).
    expect(mockSend).toHaveBeenCalledTimes(2);
    const journeyHtml = mockSend.mock.calls[1][0].html as string;
    expect(journeyHtml).not.toContain("Watch the PSE Overview");
    expect(journeyHtml).toContain("we&rsquo;ve received it");
    expect(mockRecordEvent).toHaveBeenCalledTimes(2);
  });

  it("offers immediate, attributable booking when Cal.com is configured", async () => {
    vi.stubEnv("CALCOM_EVENT_URL", "https://cal.com/pse/demo");
    vi.stubEnv("PSE_OVERVIEW_VIDEO_URL", "");
    const res = await POST(makeRequest(VALID_BODY));
    expect(res.status).toBe(200);
    const result = await res.json();
    expect(result.success).toBe(true);
    expect(typeof result.schedulingUrl).toBe("string");
    const url = new URL(result.schedulingUrl);
    expect(url.origin).toBe("https://cal.com");
    expect(url.pathname).toBe("/pse/demo");
    expect(url.searchParams.get("email")).toBe("jane@acme.com");
    expect(url.searchParams.get("metadata[leadRef]")).toBe("42.abc");
    expect(mockTransition).not.toHaveBeenCalled(); // no video, no invented VIDEO_SENT
    const html = mockSend.mock.calls[1][0].html as string;
    expect(html).toContain("Schedule your PSE demonstration");
    expect(html).not.toContain("Once it&rsquo;s complete");
  });

  it("does not return a booking link on honeypot or duplicate suppression", async () => {
    vi.stubEnv("CALCOM_EVENT_URL", "https://cal.com/pse/demo");
    const bot = await POST(makeRequest({ ...VALID_BODY, website: "filled" }));
    expect(await bot.json()).toEqual({ success: true });
    expect(mockSend).not.toHaveBeenCalled();

    mockLimit
      .mockResolvedValueOnce({ allowed: true, count: 1 })
      .mockResolvedValueOnce({ allowed: false, count: 1 });
    const duplicate = await POST(makeRequest(VALID_BODY));
    expect(await duplicate.json()).toEqual({ success: true });
    expect(mockCreateLead).not.toHaveBeenCalled();
  });

  it("fails softly for an invalid or insecure calendar configuration", async () => {
    vi.stubEnv("CALCOM_EVENT_URL", "http://insecure.example/demo");
    const res = await POST(makeRequest(VALID_BODY));
    expect(await res.json()).toEqual({ success: true });
    expect(mockCreateLead).toHaveBeenCalledTimes(1);
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(mockSend.mock.calls[1][0].html).not.toContain("Schedule your PSE demonstration");
  });

  it("response contains only success — no internal identifiers", async () => {
    const res = await POST(makeRequest(VALID_BODY));
    const json = await res.json();
    expect(Object.keys(json)).toEqual(["success"]);
  });

  it.each([
    ["firstName", { ...VALID_BODY, firstName: "" }, "invalid_first_name"],
    ["email", { ...VALID_BODY, email: "not-an-email" }, "invalid_email"],
    ["company", { ...VALID_BODY, company: "x".repeat(201) }, "invalid_company"],
    ["jobTitle", { ...VALID_BODY, jobTitle: "x".repeat(151) }, "invalid_job_title"],
    ["employees", { ...VALID_BODY, employees: "9999" }, "invalid_employees"],
  ])("rejects invalid %s with 400 and no side effects", async (_f, body, error) => {
    const res = await POST(makeRequest(body));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe(error);
    expect(mockCreateLead).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("accepts a thin payload — company, jobTitle, employees are optional (Stage C ruling)", async () => {
    const res = await POST(
      makeRequest({ firstName: "Jane", email: "jane@acme.com" })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(mockCreateLead.mock.calls[0][0]).toMatchObject({
      firstName: "Jane",
      email: "jane@acme.com",
      company: undefined,
      jobTitle: undefined,
      employees: undefined,
    });
    expect(mockSend).toHaveBeenCalledTimes(2);
  });

  it("accepts empty-string optional fields as absent", async () => {
    const res = await POST(
      makeRequest({ ...VALID_BODY, company: "", jobTitle: "", employees: "" })
    );
    expect(res.status).toBe(200);
    expect(mockCreateLead.mock.calls[0][0]).toMatchObject({
      company: undefined,
      jobTitle: undefined,
      employees: undefined,
    });
  });

  it("oversized firstName is rejected", async () => {
    const res = await POST(
      makeRequest({ ...VALID_BODY, firstName: "x".repeat(101) })
    );
    expect(res.status).toBe(400);
  });

  it("unknown source falls back to allowlist default", async () => {
    await POST(makeRequest({ ...VALID_BODY, source: "evil-source" }));
    expect(mockCreateLead.mock.calls[0][0]).toMatchObject({
      source: "pse-marketing",
    });
  });

  it.each(["website", "ref_120"])(
    "honeypot field %s returns generic success with zero side effects",
    async (key) => {
      const res = await POST(makeRequest({ ...VALID_BODY, [key]: "bot" }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true });
      expect(mockCreateLead).not.toHaveBeenCalled();
      expect(mockTransition).not.toHaveBeenCalled();
      expect(mockSend).not.toHaveBeenCalled();
      expect(mockLimit).not.toHaveBeenCalled();
    }
  );

  it("IP rate limit returns 429 without creating a lead", async () => {
    mockLimit.mockResolvedValueOnce({ allowed: false, count: 10 });
    const res = await POST(makeRequest(VALID_BODY));
    expect(res.status).toBe(429);
    expect(mockCreateLead).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("duplicate email returns generic success without duplicate journey email", async () => {
    mockLimit
      .mockResolvedValueOnce({ allowed: true, count: 1 }) // ip
      .mockResolvedValueOnce({ allowed: false, count: 1 }); // email
    const res = await POST(makeRequest(VALID_BODY));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(mockCreateLead).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("uses dedicated rate limit scopes and normalized email identifier", async () => {
    await POST(makeRequest(VALID_BODY));
    expect(mockLimit).toHaveBeenNthCalledWith(
      1,
      "demo-request-ip",
      expect.any(String),
      expect.any(Number)
    );
    expect(mockLimit).toHaveBeenNthCalledWith(
      2,
      "demo-request-email",
      "jane@acme.com",
      expect.any(Number)
    );
    // IP identifier must be hashed, never the raw IP
    expect(mockLimit.mock.calls[0][1]).not.toBe("203.0.113.9");
    expect(mockLimit.mock.calls[0][1]).toMatch(/^[0-9a-f]{64}$/);
  });

  it("Resend failure records EMAIL_FAILED but the request still succeeds", async () => {
    mockSend
      .mockRejectedValueOnce(new Error("resend down"))
      .mockResolvedValueOnce({ data: null, error: { message: "bounced" } });

    const res = await POST(makeRequest(VALID_BODY));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });

    expect(mockCreateLead).toHaveBeenCalledTimes(1);
    expect(mockTransition).toHaveBeenCalledTimes(1);
    expect(mockRecordEvent).toHaveBeenNthCalledWith(
      1,
      42,
      "EMAIL_FAILED",
      expect.objectContaining({
        metadata: expect.objectContaining({ error: expect.stringContaining("resend down") }),
      })
    );
    // Resolved-with-error also counts as failure
    expect(mockRecordEvent).toHaveBeenNthCalledWith(
      2,
      42,
      "EMAIL_FAILED",
      expect.objectContaining({
        metadata: expect.objectContaining({ error: expect.stringContaining("bounced") }),
      })
    );
  });

  it("returns 400 on invalid JSON", async () => {
    const req = new NextRequest("http://localhost/api/demo-request", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not json",
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
  });
});

describe("temporary PSE discovery-first intake", () => {
  const demo = "https://cal.com/founder/30min";
  const discovery = "https://cal.com/founder/pse-discovery-call";
  beforeEach(() => {
    vi.stubEnv("PSE_BOOKING_MODE", "discovery");
    vi.stubEnv("CALCOM_EVENT_URL", demo);
    vi.stubEnv("CALCOM_DISCOVERY_EVENT_URL", discovery);
    vi.stubEnv("LINK_SIGNING_SECRET", "");
    vi.mocked(signLeadRef).mockReturnValue(null); // as in production: no signing secret
  });
  it("returns the discovery link and sends the same CTA without a demo or video", async () => {
    const response = await POST(makeRequest(VALID_BODY));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.discoveryOnly).toBe(true);
    const url = new URL(body.schedulingUrl);
    expect(url.origin + url.pathname).toBe(discovery);
    expect(url.searchParams.get("email")).toBe("jane@acme.com");
    expect(url.searchParams.has("metadata[leadRef]")).toBe(false);
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(mockTransition).not.toHaveBeenCalled();
    const html = mockSend.mock.calls[1][0].html;
    expect(html).toContain("Book a 15-minute PSE discovery call");
    expect(html).toContain(discovery);
    expect(html).not.toContain(demo);
    expect(html).not.toContain("video.example");
  });
  it.each(["", demo + "/", "https://cal.com.evil.test/founder/discovery", "http://cal.com/founder/discovery", discovery + "?metadata[leadRef]=bad"])(
    "acknowledges receipt without fallback when the discovery URL is invalid: %s",
    async (bad) => {
      vi.stubEnv("CALCOM_DISCOVERY_EVENT_URL", bad);
      expect(await (await POST(makeRequest(VALID_BODY))).json()).toEqual({ success: true, discoveryOnly: true });
      expect(mockSend).toHaveBeenCalledTimes(2);
      expect(mockSend.mock.calls[1][0].html).toContain("A member of our team will follow up with scheduling details.");
      expect(mockSend.mock.calls[1][0].html).not.toContain("Book a 15-minute PSE discovery call");
      expect(mockSend.mock.calls[1][0].html).not.toContain(demo);
    }
  );
  it("never falls back to the demo event when only that one is configured", async () => {
    vi.stubEnv("CALCOM_DISCOVERY_EVENT_URL", undefined);
    expect(await (await POST(makeRequest(VALID_BODY))).json()).toEqual({ success: true, discoveryOnly: true });
    expect(mockSend.mock.calls[1][0].html).toContain("A member of our team will follow up with scheduling details.");
    expect(mockSend.mock.calls[1][0].html).not.toContain("cal.com");
  });
});
