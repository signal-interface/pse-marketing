// Runs the real webhook route, lifecycle SQL and migrations against a real
// PostgreSQL. Needs TEST_DATABASE_URL pointing at a disposable local database
// named pse_marketing_test; CI provides one and fails if it is missing.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { Pool } from "pg";

const url = process.env.TEST_DATABASE_URL;
if (process.env.CI && !url) throw new Error("TEST_DATABASE_URL is required in CI");

const h = vi.hoisted(() => ({
  pool: null as unknown as import("pg").Pool, // owner: fixtures and assertions
  app: null as unknown as import("pg").Pool, // restricted role: the code under test
  failOnce: [] as string[],
}));

vi.mock("@vercel/postgres", () => {
  type Q = { query: (text: string, values?: unknown[]) => Promise<unknown> };
  const tag = (q: () => Q) => async (s: TemplateStringsArray, ...v: unknown[]) => {
    const text = s.reduce((a, part, i) => a + (i ? `$${i}` : "") + part, "");
    const hit = h.failOnce.findIndex((needle) => text.includes(needle));
    if (hit >= 0) {
      h.failOnce.splice(hit, 1);
      throw new Error("simulated connection loss");
    }
    return q().query(text, v);
  };
  return {
    sql: tag(() => h.app as unknown as Q),
    db: {
      connect: async () => {
        const c = await h.app.connect();
        return {
          sql: tag(() => c as unknown as Q),
          query: c.query.bind(c),
          release: () => c.release(),
        };
      },
    },
  };
});

import { POST } from "@/app/api/webhooks/calendar/route";
import { GET as runReplay } from "@/app/api/cron/calendar-replay/route";
import { LEDGER_QUERY, buildRepair, reconcile } from "../../../../scripts/reconcile-calendar.mjs";
import { buildSchedulingUrl } from "@/lib/commercial/scheduling";

const DISCOVERY = "https://cal.com/pse/pse-discovery-call";
const DEMO = "https://cal.com/pse/pse-sales-demo";
const FUTURE = "2099-01-05T15:00:00Z";

async function addLead(email: string, status = "NEW"): Promise<number> {
  const { rows } = await h.pool.query(
    "INSERT INTO demo_requests (name, email, lead_status) VALUES ('T', $1, $2) RETURNING id",
    [email, status]
  );
  return rows[0].id;
}
const refFor = (id: number, email: string) =>
  new URL(buildSchedulingUrl({ id, email })!).searchParams.get("metadata[leadRef]")!;
async function lead(id: number) {
  const { rows } = await h.pool.query(
    "SELECT lead_status AS status, calendar_event_id AS uid FROM demo_requests WHERE id = $1", [id]
  );
  return rows[0];
}
async function events(id: number): Promise<string[]> {
  const { rows } = await h.pool.query(
    "SELECT event_type FROM lead_events WHERE lead_id = $1 ORDER BY id", [id]
  );
  return rows.map((r) => r.event_type);
}
async function deliveries(): Promise<string[]> {
  const { rows } = await h.pool.query(
    "SELECT trigger_event, booking_uid, state FROM calendar_webhook_deliveries ORDER BY id"
  );
  return rows.map((r) => `${r.trigger_event.replace("BOOKING_", "")} ${r.booking_uid} ${r.state}`);
}
async function send(trigger: string, payload: Record<string, unknown>) {
  const raw = JSON.stringify({
    triggerEvent: trigger,
    payload: { type: "pse-discovery-call", startTime: FUTURE, endTime: FUTURE, ...payload },
  });
  const res = await POST(new NextRequest("http://localhost/api/webhooks/calendar", {
    method: "POST",
    body: raw,
    headers: {
      "x-cal-signature-256": crypto.createHmac("sha256", "hook-test").update(raw).digest("hex"),
    },
  }));
  return { status: res.status, ...(await res.json()) };
}
const created = (id: number, email: string, uid: string, startTime = FUTURE) =>
  send("BOOKING_CREATED", { uid, startTime, attendees: [{ email }], metadata: { leadRef: refFor(id, email) } });
const moved = (from: string, to: string, startTime = FUTURE) =>
  send("BOOKING_RESCHEDULED", { uid: to, rescheduleUid: from, startTime });
const cancelled = (uid: string) => send("BOOKING_CANCELLED", { uid });

const BOOKED = { received: true, handled: true, status: 200 };

// Some cases replay over a hundred histories; allow for slow CI disks.
vi.setConfig({ testTimeout: 120_000 });

describe.skipIf(!url)("calendar webhook against PostgreSQL", () => {
  beforeAll(async () => {
    const target = new URL(url!);
    if (target.pathname !== "/pse_marketing_test" ||
        !["localhost", "127.0.0.1"].includes(target.hostname)) {
      throw new Error("Refusing to run: TEST_DATABASE_URL must be a local pse_marketing_test database");
    }
    h.pool = new Pool({ connectionString: url, max: 12 });
    await h.pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
    const dir = path.resolve(process.cwd(), "scripts/migrations");
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
      await h.pool.query(readFileSync(path.join(dir, file), "utf8"));
    }
    await h.pool.query(`DO $$ BEGIN CREATE ROLE calendar_receiver_test LOGIN NOINHERIT;
      EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
    await h.pool.query(
      readFileSync(path.resolve(process.cwd(), "scripts/sql/calendar-receiver-grants.sql"), "utf8")
        .replaceAll(':"receiver_role"', "calendar_receiver_test"));
    target.username = "calendar_receiver_test";
    h.app = new Pool({ connectionString: target.href, max: 12 });
  });
  afterAll(async () => { await h.app?.end(); await h.pool?.end(); });
  beforeEach(async () => {
    h.failOnce = [];
    vi.stubEnv("CALCOM_WEBHOOK_SECRET", "hook-test");
    vi.stubEnv("LINK_SIGNING_SECRET", "link-test");
    vi.stubEnv("PSE_BOOKING_MODE", "discovery");
    vi.stubEnv("CALCOM_DISCOVERY_EVENT_URL", DISCOVERY);
    vi.stubEnv("CALCOM_EVENT_URL", DEMO);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    await h.pool.query("TRUNCATE demo_requests RESTART IDENTITY CASCADE");
    await h.pool.query("TRUNCATE calendar_webhook_deliveries RESTART IDENTITY");
  });

  it("books, reschedules, cancels and rebooks the signed lead only", async () => {
    const other = await addLead("a@t.co");
    const id = await addLead("a@t.co");
    expect(await created(id, "a@t.co", "A")).toEqual(BOOKED);
    expect(await lead(id)).toEqual({ status: "MEETING_SCHEDULED", uid: "A" });
    expect(await moved("A", "B")).toEqual(BOOKED);
    expect(await lead(id)).toEqual({ status: "MEETING_SCHEDULED", uid: "B" });
    expect(await cancelled("B")).toEqual(BOOKED);
    expect(await lead(id)).toEqual({ status: "NURTURE", uid: "B" });
    expect(await created(id, "a@t.co", "C")).toEqual(BOOKED);
    expect(await lead(id)).toEqual({ status: "MEETING_SCHEDULED", uid: "C" });
    expect(await lead(other)).toEqual({ status: "NEW", uid: null });
  });

  // Every arrival order of one booking's life must end in the same state.
  const steps: Record<string, (id: number) => Promise<unknown>> = {
    create: (id) => created(id, "o@t.co", "A"),
    move: () => moved("A", "B"),
    cancel: () => cancelled("B"),
  };
  it.each([
    ["create", "move", "cancel"], ["create", "cancel", "move"],
    ["move", "create", "cancel"], ["move", "cancel", "create"],
    ["cancel", "create", "move"], ["cancel", "move", "create"],
  ])("converges when deliveries arrive as %s, %s, %s", async (...order) => {
    const id = await addLead("o@t.co");
    for (const step of order) await steps[step](id);
    expect(await lead(id)).toEqual({ status: "NURTURE", uid: "B" });
    expect((await events(id)).filter((e) => e.startsWith("MEETING_")).sort())
      .toEqual(["MEETING_BOOKED", "MEETING_CANCELLED", "MEETING_RESCHEDULED"]);
    expect((await deliveries()).every((d) => d.endsWith("APPLIED"))).toBe(true);
  });

  it("converges when the whole booking life arrives concurrently", async () => {
    for (let round = 0; round < 15; round++) {
      const email = `r${round}@t.co`;
      const id = await addLead(email);
      await Promise.all([
        cancelled(`B${round}`), moved(`A${round}`, `B${round}`), created(id, email, `A${round}`),
      ]);
      expect(await lead(id)).toEqual({ status: "NURTURE", uid: `B${round}` });
    }
  });

  it("records ten concurrent copies of one delivery once", async () => {
    const id = await addLead("c@t.co");
    const all = await Promise.all(Array.from({ length: 10 }, () => created(id, "c@t.co", "A")));
    expect(all.filter((r) => r.handled)).toHaveLength(1);
    expect(all.filter((r) => r.duplicate)).toHaveLength(9);
    expect(await events(id)).toEqual(["MEETING_BOOKED", "STATUS_TRANSITIONED"]);
  });

  it("acknowledges a late copy of the original booking as a duplicate after a reschedule", async () => {
    const id = await addLead("d@t.co");
    await created(id, "d@t.co", "A");
    await moved("A", "B");
    expect(await created(id, "d@t.co", "A")).toMatchObject({ status: 200, duplicate: true });
    expect(await lead(id)).toEqual({ status: "MEETING_SCHEDULED", uid: "B" });
  });

  it("absorbs a single transient database failure within the request", async () => {
    const id = await addLead("t@t.co");
    h.failOnce = ["UPDATE demo_requests"];
    expect(await created(id, "t@t.co", "A")).toEqual(BOOKED);
    expect(await events(id)).toEqual(["MEETING_BOOKED", "STATUS_TRANSITIONED"]);
  });

  it("recovers a captured booking on a later delivery when the provider never retries", async () => {
    const id = await addLead("f@t.co");
    const other = await addLead("g@t.co");
    h.failOnce = Array(3).fill("UPDATE demo_requests");
    expect((await created(id, "f@t.co", "A")).status).toBe(500);
    expect(await lead(id)).toEqual({ status: "NEW", uid: null });
    expect(await events(id)).toEqual([]);
    expect(await deliveries()).toEqual(["CREATED A PENDING"]);
    await h.pool.query(
      "UPDATE calendar_webhook_deliveries SET updated_at = NOW() - INTERVAL '5 minutes'");
    expect(await created(other, "g@t.co", "Z")).toEqual(BOOKED);
    expect(await lead(id)).toEqual({ status: "MEETING_SCHEDULED", uid: "A" });
    expect(await deliveries()).toEqual(["CREATED A APPLIED", "CREATED Z APPLIED"]);
  });

  it("holds a second booking and applies it when the first is cancelled", async () => {
    const id = await addLead("s@t.co");
    await created(id, "s@t.co", "A");
    expect(await created(id, "s@t.co", "C")).toMatchObject({ handled: true });
    expect(await lead(id)).toEqual({ status: "MEETING_SCHEDULED", uid: "A" });
    await cancelled("A");
    expect(await lead(id)).toEqual({ status: "MEETING_SCHEDULED", uid: "C" });
  });

  it("does not revive a held booking whose time has passed", async () => {
    const id = await addLead("p@t.co");
    await created(id, "p@t.co", "A");
    await send("BOOKING_CREATED", { uid: "C", startTime: "2020-01-01T00:00:00Z",
      attendees: [{ email: "p@t.co" }], metadata: { leadRef: refFor(id, "p@t.co") } });
    await cancelled("A");
    // C was never cancelled, so it stays the reference; the lead is not reopened.
    expect(await lead(id)).toEqual({ status: "NURTURE", uid: "C" });
  });

  it("never matches a supplied bad reference by email, now or on replay", async () => {
    const id = await addLead("v@t.co");
    const bad = ["", " ", `${id}.${"0".repeat(32)}`, null, 1, {}, [], refFor(9999, "v@t.co")];
    for (const [i, leadRef] of bad.entries()) {
      expect(await send("BOOKING_CREATED", {
        uid: `x${i}`, attendees: [{ email: "v@t.co" }], metadata: { leadRef },
      })).toEqual({ received: true, handled: false, status: 200 });
    }
    expect(await send("BOOKING_CREATED", {
      uid: "fwd", attendees: [{ email: "else@t.co" }], metadata: { leadRef: refFor(id, "v@t.co") },
    })).toMatchObject({ handled: false });
    expect(await lead(id)).toEqual({ status: "NEW", uid: null });
    await created(id, "v@t.co", "A");
    await send("BOOKING_CANCELLED", { uid: "A", metadata: { leadRef: "forged" } });
    await moved("Q", "R");
    expect(await lead(id)).toEqual({ status: "MEETING_SCHEDULED", uid: "A" });
    expect(await events(id)).toEqual(["MEETING_BOOKED", "STATUS_TRANSITIONED"]);
  });

  it("requires a signed reference on the discovery event, and keeps it for review", async () => {
    const id = await addLead("u@t.co");
    for (const type of ["pse-discovery-call", undefined, "something-else"]) {
      expect(await send("BOOKING_CREATED", {
        uid: `u-${type}`, type, attendees: [{ email: "u@t.co" }], metadata: {},
      })).toMatchObject({ handled: false });
    }
    expect(await lead(id)).toEqual({ status: "NEW", uid: null });
    expect((await deliveries()).every((d) => d.endsWith("REVIEW"))).toBe(true);
  });

  it("still attributes an unsigned booking of the 30-minute event by its unique email", async () => {
    const id = await addLead("l@t.co");
    expect(await send("BOOKING_CREATED", {
      uid: "L", type: "pse-sales-demo", attendees: [{ email: "L@t.co" }], metadata: {},
    })).toEqual(BOOKED);
    expect(await lead(id)).toEqual({ status: "MEETING_SCHEDULED", uid: "L" });
  });

  it("keeps an ambiguous unsigned 30-minute booking for review instead of guessing or losing it", async () => {
    vi.stubEnv("PSE_BOOKING_MODE", "");
    vi.stubEnv("CALCOM_DISCOVERY_EVENT_URL", "");
    const a = await addLead("m@t.co");
    const b = await addLead("m@t.co");
    expect(await send("BOOKING_CREATED", {
      uid: "M", type: "pse-sales-demo", attendees: [{ email: "m@t.co" }], metadata: {},
    })).toMatchObject({ handled: false });
    expect([await lead(a), await lead(b)]).toEqual([{ status: "NEW", uid: null }, { status: "NEW", uid: null }]);
    expect(await deliveries()).toEqual(["CREATED M REVIEW"]);
  });

  it("stores no attendee data in the delivery record", async () => {
    const id = await addLead("secret-person@t.co");
    await created(id, "secret-person@t.co", "A");
    const { rows } = await h.pool.query("SELECT * FROM calendar_webhook_deliveries");
    expect(JSON.stringify(rows)).not.toContain("secret-person");
    expect(JSON.stringify(rows)).not.toContain(refFor(id, "secret-person@t.co"));
  });

  const cron = (auth?: string) => runReplay(new NextRequest("http://localhost/api/cron/calendar-replay", {
    headers: auth ? { authorization: auth } : {},
  }));

  it("recovers an interrupted booking on schedule when no further delivery ever arrives", async () => {
    vi.stubEnv("CRON_SECRET", "cron-test");
    const id = await addLead("z@t.co");
    h.failOnce = Array(3).fill("UPDATE demo_requests");
    expect((await created(id, "z@t.co", "A")).status).toBe(500);
    await h.pool.query(
      "UPDATE calendar_webhook_deliveries SET updated_at = NOW() - INTERVAL '5 minutes', start_time = '2020-01-01T00:00:00Z'");
    const res = await cron("Bearer cron-test");
    expect(await res.json()).toEqual({ ok: true, pending: 0, review: 0 });
    expect(await lead(id)).toEqual({ status: "MEETING_SCHEDULED", uid: "A" });
  });

  it("refuses the scheduled replay without its secret", async () => {
    vi.stubEnv("CRON_SECRET", "");
    for (const auth of [undefined, "Bearer ", "Bearer undefined"]) expect((await cron(auth)).status).toBe(401);
    vi.stubEnv("CRON_SECRET", "cron-test");
    for (const auth of [undefined, "cron-test", "Bearer wrong"]) expect((await cron(auth)).status).toBe(401);
  });

  it("commits the lead change and its delivery record together", async () => {
    const id = await addLead("w@t.co");
    await created(id, "w@t.co", "A");
    h.failOnce = Array(3).fill("UPDATE calendar_webhook_deliveries");
    expect((await moved("A", "B")).status).toBe(500);
    expect(await lead(id)).toEqual({ status: "MEETING_SCHEDULED", uid: "A" });
    await moved("B", "C");
    expect(await lead(id)).toEqual({ status: "MEETING_SCHEDULED", uid: "C" });
    expect((await deliveries()).every((d) => d.endsWith("APPLIED"))).toBe(true);
  });

  it("reaches newer work past many stuck or expired rows", async () => {
    vi.stubEnv("CRON_SECRET", "cron-test");
    const old = await addLead("old@t.co");
    await h.pool.query(`
      INSERT INTO calendar_webhook_deliveries
        (delivery_key, trigger_event, booking_uid, start_time, lead_id, reason)
      SELECT 'BOOKING_CANCELLED:old' || n, 'BOOKING_CANCELLED', 'old' || n, NULL, $1, 'no_matching_booking'
      FROM generate_series(1, 120) n`, [old]);
    const id = await addLead("new@t.co");
    await h.pool.query(`
      INSERT INTO calendar_webhook_deliveries
        (delivery_key, trigger_event, booking_uid, start_time, lead_id, updated_at)
      VALUES ('BOOKING_CREATED:N', 'BOOKING_CREATED', 'N', $2, $1, NOW() - INTERVAL '5 minutes')`, [id, FUTURE]);
    expect(await (await cron("Bearer cron-test")).json()).toEqual({ ok: true, pending: 120, review: 0 });
    expect(await lead(id)).toEqual({ status: "MEETING_SCHEDULED", uid: "N" });
    expect(await lead(old)).toEqual({ status: "NEW", uid: null });
  });

  it("gives the receiver role nothing beyond the webhook's needs", async () => {
    for (const q of [
      "INSERT INTO demo_requests (name, email) VALUES ('a', 'b')", "DELETE FROM demo_requests",
      "UPDATE demo_requests SET email = 'z'", "SELECT name FROM demo_requests",
      "SELECT metadata FROM lead_events", "UPDATE lead_events SET source = 'z'", "DELETE FROM lead_events",
      "DELETE FROM calendar_webhook_deliveries", "UPDATE calendar_webhook_deliveries SET booking_uid = 'z'",
      "SELECT * FROM discovery_questionnaire_tokens", "CREATE TABLE z (a int)",
      "ALTER TABLE demo_requests ADD z int",
    ]) await expect(h.app.query(q), q).rejects.toThrow(/permission denied|must be owner/);
  });

  it.each(["DISCOVERY_COMPLETE", "QUALIFIED", "DISQUALIFIED", "QUESTIONNAIRE_COMPLETED"])(
    "sends late cancellations and reschedules of a lead now %s to review",
    async (status) => {
      const id = await addLead("late@t.co");
      await created(id, "late@t.co", "A");
      await h.pool.query("UPDATE demo_requests SET lead_status = $2 WHERE id = $1", [id, status]);
      expect(await cancelled("A")).toMatchObject({ handled: false });
      expect(await moved("A", "B")).toMatchObject({ handled: false });
      expect(await lead(id)).toEqual({ status, uid: "A" });
      expect((await deliveries()).slice(1)).toEqual(["CANCELLED A REVIEW", "RESCHEDULED B REVIEW"]);
    });

  it("attributes and captures in one statement, so a lookup cannot fail on its own", async () => {
    const id = await addLead("one@t.co");
    h.failOnce = ["demo_requests", "demo_requests"];
    expect(await created(id, "one@t.co", "A")).toEqual(BOOKED);
  });

  it("names the booking in the log when the database is unreachable", async () => {
    const id = await addLead("down@t.co");
    h.failOnce = Array(5).fill("INSERT INTO calendar_webhook_deliveries");
    expect((await created(id, "down@t.co", "LOST")).status).toBe(500);
    const logged = vi.mocked(console.error).mock.calls.flat().map(String).join(" ");
    expect(logged).toContain("UNCAPTURED BOOKING_CREATED LOST");
    expect(logged).not.toContain("down@t.co");
    expect(reconcile("LOST active", await ledger())).toEqual(["MISSING LOST: booking never recorded"]);
  });

  const ledger = async () => (await h.pool.query(LEDGER_QUERY)).rows;

  it("finds lost bookings, cancellations and reschedules, and nothing else", async () => {
    const id = await addLead("led@t.co");
    await created(id, "led@t.co", "A");
    await moved("A", "B");
    // Cal.com lists a rescheduled original as cancelled.
    expect(reconcile("A cancelled\nB active\n\n", await ledger())).toEqual([]);
    expect(reconcile("A cancelled\nB cancelled", await ledger()))
      .toEqual(["MISSING B: cancellation never recorded"]);
    expect(reconcile("B cancelled\nC active", await ledger())).toEqual([
      "MISSING B: cancellation never recorded", "MISSING C: booking never recorded",
    ]);
    await cancelled("B");
    expect(reconcile("A cancelled\nB cancelled", await ledger())).toEqual([]);
    expect(reconcile("B active", await ledger())).toEqual(["CONFLICT B: active in Cal.com, cancelled here"]);
  });

  it("reports recorded deliveries that were never applied", async () => {
    await cancelled("Q");
    expect(reconcile("Q cancelled", await ledger())).toEqual([
      "MISSING Q: booking never recorded", "OPEN Q: BOOKING_CANCELLED is PENDING (no_matching_booking)",
    ]);
  });

  it("rejects malformed reconciliation input instead of reporting a clean result", () => {
    for (const bad of ["", "A", "A maybe", "A active extra", "none\nA active"]) expect(() => reconcile(bad, [])).toThrow();
  });

  it.each([["cancel first", true], ["move first", false]])(
    "keeps a live replacement scheduled when the original slot is also cancelled: %s",
    async (_name, cancelFirst) => {
      const id = await addLead("rep@t.co");
      await created(id, "rep@t.co", "A");
      if (cancelFirst) await cancelled("A");
      await moved("A", "B");
      if (!cancelFirst) await cancelled("A");
      expect(await lead(id)).toEqual({ status: "MEETING_SCHEDULED", uid: "B" });
      await cancelled("B");
      expect(await lead(id)).toEqual({ status: "NURTURE", uid: "B" });
    });

  it("does not reopen a nurtured lead for a meeting time that already passed", async () => {
    const id = await addLead("gone@t.co");
    await created(id, "gone@t.co", "A");
    await cancelled("A");
    expect(await moved("A", "B", "2020-01-01T00:00:00Z")).toMatchObject({ handled: false });
    expect(await lead(id)).toEqual({ status: "NURTURE", uid: "A" });
  });

  // Every arrival order of longer histories, against the state Cal.com ends in.
  const permutations = <T,>(xs: T[]): T[][] => xs.length < 2 ? [xs]
    : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((rest) => [x, ...rest]));
  it.each([
    ["two reschedules, then cancelled", ["+A", "A>B", "B>C", "-C"], "NURTURE", "C"],
    ["two reschedules, original also cancelled", ["+A", "A>B", "-A", "B>C"], "MEETING_SCHEDULED", "C"],
    ["cancelled, then booked again", ["+A", "-A", "+D"], "MEETING_SCHEDULED", "D"],
    ["rescheduled, cancelled, then booked again", ["+A", "A>B", "-B", "+D"], "MEETING_SCHEDULED", "D"],
    ["original cancelled late, other booking over, replacement live", ["+A", "-A", "+D", "-D", "A>B"], "MEETING_SCHEDULED", "B"],
    ["two reschedules, every slot cancelled", ["+A", "A>B", "B>C", "-A", "-C"], "NURTURE", "C"],
  ])("converges in every order: %s", async (_name, history, status, uid) => {
    const wrong: string[] = [];
    for (const order of permutations(history)) {
      await h.pool.query("TRUNCATE demo_requests RESTART IDENTITY CASCADE");
      const id = await addLead("perm@t.co");
      for (const step of order) {
        if (step[0] === "+") await created(id, "perm@t.co", step[1]);
        else if (step[0] === "-") await cancelled(step[1]);
        else await moved(step[0], step[2]);
      }
      const got = await lead(id);
      const open = (await deliveries()).filter((d) => !d.endsWith("APPLIED"));
      const trail = (await events(id)).filter((e) => e.startsWith("MEETING_")).length;
      if (got.status !== status || got.uid !== uid || open.length || trail !== history.length) {
        wrong.push(`${order.join(" ")} => ${got.status} ${got.uid} open: ${open.join()} events: ${trail}`);
      }
    }
    expect(wrong).toEqual([]);
  }, 60_000);

  it.each([[null], [""], ["not a time"], ["2020-01-01T00:00:00Z"]])(
    "sends a reschedule that would reopen a nurtured lead at time %j to review", async (startTime) => {
      const id = await addLead("nan@t.co");
      await created(id, "nan@t.co", "A");
      await cancelled("A");
      expect(await send("BOOKING_RESCHEDULED", { uid: "B", rescheduleUid: "A", startTime })).toMatchObject({ handled: false });
      expect(await lead(id)).toEqual({ status: "NURTURE", uid: "A" });
      expect((await deliveries()).at(-1)).toBe("RESCHEDULED B REVIEW");
    });

  it("does not reopen a lead the team nurtured while its old booking was still live", async () => {
    const id = await addLead("man@t.co");
    await created(id, "man@t.co", "A");
    await created(id, "man@t.co", "C");
    await h.pool.query("UPDATE demo_requests SET lead_status = 'NURTURE' WHERE id = $1", [id]);
    await cancelled("C");
    expect(await lead(id)).toEqual({ status: "NURTURE", uid: "A" });
  });

  it("keeps a signed reference from attaching someone else's booking history", async () => {
    const a = await addLead("a1@t.co");
    const b = await addLead("b1@t.co");
    await created(a, "a1@t.co", "A");
    await send("BOOKING_CANCELLED", { uid: "A", attendees: [{ email: "b1@t.co" }], metadata: { leadRef: refFor(b, "b1@t.co") } });
    expect(await lead(a)).toEqual({ status: "MEETING_SCHEDULED", uid: "A" });
    expect(await lead(b)).toEqual({ status: "NEW", uid: null });
  });

  // Random valid Cal.com histories with overlapping bookings, delivered
  // shuffled, duplicated and concurrently. Seeded, so a failure reproduces.
  it("matches Cal.com after random histories in random order", async () => {
    let seed = Number(process.env.CALENDAR_FUZZ_SEED ?? 20261211);
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * n);
    };
    const wrong: string[] = [];
    for (let round = 0; round < Number(process.env.CALENDAR_FUZZ_ROUNDS ?? 60); round++) {
      await h.pool.query("TRUNCATE demo_requests RESTART IDENTITY CASCADE");
      const id = await addLead("fuzz@t.co");
      const live: string[] = ["u0"];
      const dropped: string[] = [];
      const start = new Map<string, string>();
      const at = (uid: string) => {
        if (!start.has(uid)) start.set(uid, new Date(Date.UTC(2099, 0, 1 + rand(300), start.size)).toISOString());
        return start.get(uid)!;
      };
      const first = at("u0");
      const steps: (() => Promise<unknown>)[] = [() => created(id, "fuzz@t.co", "u0", first)];
      const names = ["+u0"];
      for (let n = 1, total = 2 + rand(6); n < total; n++) {
        const uid = `u${n}`;
        const time = at(uid);
        const roll = rand(3);
        if (live.length === 0 || roll === 0) {
          steps.push(() => created(id, "fuzz@t.co", uid, time)); live.push(uid); names.push(`+${uid}`);
          continue;
        }
        const [target] = live.splice(rand(live.length), 1);
        if (roll === 1) { steps.push(() => moved(target, uid, time)); live.push(uid); names.push(`${target}>${uid}`); }
        else { steps.push(() => cancelled(target)); dropped.push(target); names.push(`-${target}`); }
      }
      const order = steps.map((_, i) => i);
      order.push(...order.filter(() => rand(4) === 0));
      for (let i = order.length - 1; i > 0; i--) { const j = rand(i + 1); [order[i], order[j]] = [order[j], order[i]]; }
      for (let i = 0; i < order.length; ) {
        const batch = order.slice(i, (i += 1 + rand(3)));
        await Promise.all(batch.map((k) => steps[k]()));
      }
      const got = await lead(id);
      const open = (await deliveries()).filter((d) => !d.endsWith("APPLIED")).length;
      const trail = (await events(id)).filter((e) => e.startsWith("MEETING_")).length;
      const byTime = (uids: string[]) => [...uids].sort((a, b) => start.get(a)!.localeCompare(start.get(b)!));
      const ok = live.length
        ? got.status === "MEETING_SCHEDULED" && got.uid === byTime(live)[0]
        : got.status === "NURTURE" && got.uid === byTime(dropped).at(-1);
      if (!ok || open || trail !== steps.length) {
        wrong.push(`${order.map((k) => names[k]).join(" ")} => ${got.status} ${got.uid} live=${live} open=${open} events=${trail}/${steps.length}`);
      }
    }
    expect(wrong).toEqual([]);
  }, 600_000);

  it("never lets a delivery held for review become the active booking", async () => {
    const id = await addLead("rev@t.co");
    await created(id, "rev@t.co", "A");
    await h.pool.query("UPDATE demo_requests SET lead_status = 'DISCOVERY_COMPLETE' WHERE id = $1", [id]);
    expect(await moved("A", "B")).toMatchObject({ handled: false });
    await h.pool.query("UPDATE demo_requests SET lead_status = 'NURTURE' WHERE id = $1", [id]);
    await created(id, "rev@t.co", "C");
    expect(await lead(id)).toEqual({ status: "MEETING_SCHEDULED", uid: "C" });
    await cancelled("C");
    expect((await lead(id)).status).toBe("NURTURE");
    expect(await deliveries()).toContain("RESCHEDULED B REVIEW");
  });

  it("settles late events about a booking that predates the ledger", async () => {
    const id = await addLead("old@t.co", "MEETING_SCHEDULED");
    await h.pool.query("UPDATE demo_requests SET calendar_event_id = 'A' WHERE id = $1", [id]);
    expect(await moved("A", "B")).toEqual(BOOKED);
    expect(await cancelled("A")).toEqual(BOOKED);
    expect(await lead(id)).toEqual({ status: "MEETING_SCHEDULED", uid: "B" });
    expect(await cancelled("B")).toEqual(BOOKED);
    expect(await lead(id)).toEqual({ status: "NURTURE", uid: "B" });
    expect((await deliveries()).every((d) => d.endsWith("APPLIED"))).toBe(true);
  });

  it.each([[null], [""], ["not a time"], ["1"], ["2099-02-30T10:00:00Z"], ["2099-13-01T10:00:00Z"], ["2099-01-05"],
    ["2099-01-05T10:00:00"], ["2099-01-05T25:00:00Z"], ["January 5, 2099 10:00 UTC"]])("sends any booking with unreadable time %j to review", async (startTime) => {
    const id = await addLead("bad@t.co");
    expect(await send("BOOKING_CREATED", { uid: "X", startTime, attendees: [{ email: "bad@t.co" }],
      metadata: { leadRef: refFor(id, "bad@t.co") } })).toMatchObject({ handled: false });
    expect(await lead(id)).toEqual({ status: "NEW", uid: null });
    await created(id, "bad@t.co", "A");
    expect(await send("BOOKING_RESCHEDULED", { uid: "B", rescheduleUid: "A", startTime })).toMatchObject({ handled: false });
    expect(await lead(id)).toEqual({ status: "MEETING_SCHEDULED", uid: "A" });
    expect((await deliveries()).filter((d) => d.endsWith("REVIEW"))).toEqual(["CREATED X REVIEW", "RESCHEDULED B REVIEW"]);
  });

  it("keeps the same reference whatever the order when every booking has ended", async () => {
    const uids = new Set<string>();
    for (const order of permutations(["+A", "-A", "+D", "-D"])) {
      await h.pool.query("TRUNCATE demo_requests RESTART IDENTITY CASCADE");
      const id = await addLead("end@t.co");
      for (const step of order) await (step[0] === "+" ? created(id, "end@t.co", step[1]) : cancelled(step[1]));
      const got = await lead(id);
      uids.add(`${got.status} ${got.uid}`);
    }
    expect([...uids]).toEqual(["NURTURE D"]);
  });

  it.each(["DISCOVERY_COMPLETE", "QUALIFIED", "DISQUALIFIED"])(
    "never moves a lead now %s for a booking it did not accept, in any order", async (status) => {
      for (const order of permutations(["+X", "-X", "X>Y"])) {
        for (const legacy of [null, "P"]) {
          await h.pool.query("TRUNCATE demo_requests RESTART IDENTITY CASCADE");
          const id = await addLead("adv@t.co", status);
          await h.pool.query("UPDATE demo_requests SET calendar_event_id = $2 WHERE id = $1", [id, legacy]);
          for (const step of order) {
            await (step === "+X" ? created(id, "adv@t.co", "X") : step === "-X" ? cancelled("X") : moved("X", "Y"));
          }
          expect(await lead(id)).toEqual({ status, uid: legacy });
          expect(await events(id)).toEqual([]);
          expect((await deliveries()).every((d) => d.endsWith("REVIEW"))).toBe(true);
        }
      }
    });

  // The team changes the lead between random deliveries.
  it("respects sales progress under random deliveries", async () => {
    let seed = Number(process.env.CALENDAR_FUZZ_SEED ?? 20261211);
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * n);
    };
    const advanced = ["DISCOVERY_COMPLETE", "QUALIFIED", "DISQUALIFIED"];
    const wrong: string[] = [];
    for (let round = 0; round < Number(process.env.CALENDAR_FUZZ_ROUNDS ?? 60); round++) {
      await h.pool.query("TRUNCATE demo_requests RESTART IDENTITY CASCADE");
      const id = await addLead("team@t.co");
      const uids = ["a", "b", "c", "d", "e"];
      const log: string[] = [];
      for (let n = 0; n < 9; n++) {
        const [x, y] = [uids[rand(5)], uids[rand(5)]];
        const before = await lead(id);
        const roll = rand(5);
        if (roll === 0) {
          const to = [...advanced, "NURTURE", "QUESTIONNAIRE_COMPLETED"][rand(5)];
          await h.pool.query("UPDATE demo_requests SET lead_status = $2 WHERE id = $1", [id, to]);
          log.push(to);
          continue;
        }
        if (roll <= 2) { log.push(`+${x}`); await created(id, "team@t.co", x); }
        else if (roll === 3 && x !== y) { log.push(`${x}>${y}`); await moved(x, y); }
        else { log.push(`-${x}`); await cancelled(x); }
        const after = await lead(id);
        if (advanced.includes(before.status) && (after.status !== before.status || after.uid !== before.uid)) {
          wrong.push(`${log.join(" ")}: ${before.status} ${before.uid} => ${after.status} ${after.uid}`);
        }
        if (after.status === "MEETING_SCHEDULED") {
          const { rows } = await h.pool.query(
            `SELECT 1 FROM calendar_webhook_deliveries WHERE booking_uid = $1 AND state = 'APPLIED'
             AND trigger_event <> 'BOOKING_CANCELLED'`, [after.uid]);
          const { rows: over } = await h.pool.query(
            `SELECT 1 FROM calendar_webhook_deliveries WHERE state = 'APPLIED' AND (
               (trigger_event = 'BOOKING_CANCELLED' AND booking_uid = $1) OR previous_booking_uid = $1)`, [after.uid]);
          if (!rows.length || over.length) wrong.push(`${log.join(" ")}: scheduled on ${after.uid}, accepted=${rows.length} over=${over.length}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  }, 600_000);

  it("repairs lost deliveries through the ledger, attributed to the operator", async () => {
    vi.stubEnv("CRON_SECRET", "cron-test");
    const id = await addLead("fix@t.co");
    const repair = async (args: string[]) => {
      const { text, values } = buildRepair(args, "Tom Rivera");
      const { rowCount } = await h.pool.query(text, values);
      await h.pool.query("UPDATE calendar_webhook_deliveries SET updated_at = NOW() - INTERVAL '5 minutes' WHERE state = 'PENDING'");
      await cron("Bearer cron-test");
      return rowCount;
    };
    expect(await repair(["created", "A", FUTURE, String(id)])).toBe(1);
    expect(await lead(id)).toEqual({ status: "MEETING_SCHEDULED", uid: "A" });
    expect(await repair(["rescheduled", "A", "B", FUTURE])).toBe(1);
    expect(await lead(id)).toEqual({ status: "MEETING_SCHEDULED", uid: "B" });
    expect(await repair(["cancelled", "B"])).toBe(1);
    expect(await lead(id)).toEqual({ status: "NURTURE", uid: "B" });
    expect(await repair(["cancelled", "B"])).toBe(0);
    expect(await cancelled("B")).toMatchObject({ duplicate: true });
    const { rows } = await h.pool.query(
      "SELECT DISTINCT metadata->>'recordedBy' AS by FROM lead_events WHERE event_type LIKE 'MEETING_%'");
    expect(rows).toEqual([{ by: "Tom Rivera" }]);
  });

  it("lets an operator attribute or close a delivery held for review", async () => {
    vi.stubEnv("CRON_SECRET", "cron-test");
    const id = await addLead("own@t.co");
    await send("BOOKING_CREATED", { uid: "U", attendees: [{ email: "own@t.co" }], metadata: {} });
    await send("BOOKING_CREATED", { uid: "V", attendees: [{ email: "x@t.co" }], metadata: {} });
    const { rows } = await h.pool.query("SELECT id FROM calendar_webhook_deliveries ORDER BY id");
    for (const args of [["attribute", String(rows[0].id), String(id)], ["close", String(rows[1].id)]]) {
      const { text, values } = buildRepair(args, "Tom Rivera");
      expect((await h.pool.query(text, values)).rowCount).toBe(1);
    }
    await h.pool.query("UPDATE calendar_webhook_deliveries SET updated_at = NOW() - INTERVAL '5 minutes'");
    expect(await (await cron("Bearer cron-test")).json()).toEqual({ ok: true, pending: 0, review: 0 });
    expect(await lead(id)).toEqual({ status: "MEETING_SCHEDULED", uid: "U" });
    expect(reconcile("U active", await ledger())).toEqual([]);
  });

  it("rejects malformed repairs", () => {
    for (const bad of [[], ["created", "A"], ["created", "A", "soon", "1"], ["created", "A", "2099-02-30T10:00:00Z", "1"], ["created", "A", "2099-01-05T10:00:00", "1"], ["created", "A", FUTURE, "x"],
      ["rescheduled", "A", "A", FUTURE], ["cancelled"], ["cancelled", "A", "B"], ["close", "x"], ["drop", "A"]]) {
      expect(() => buildRepair(bad, "Tom Rivera")).toThrow();
    }
    expect(() => buildRepair(["cancelled", "A"], " ")).toThrow();
  });

  it("accepts an explicitly empty Cal.com inventory, but only if nothing is live here", async () => {
    expect(reconcile("none", await ledger())).toEqual([]);
    const id = await addLead("zero@t.co");
    await created(id, "zero@t.co", "A");
    expect(reconcile("none\n", await ledger())).toEqual(["EXTRA A: live here, absent from Cal.com"]);
    await cancelled("A");
    expect(reconcile("none", await ledger())).toEqual([]);
  });

  // The booking UID, vouched for by Cal.com's signature, decides the lead. A
  // valid reference to another lead is a conflict, never a transfer.
  it.each([["in order", false], ["reschedule first", true]])(
    "holds a change that references a different lead than the booking's: %s", async (_name, early) => {
      const a = await addLead("same@t.co");
      const b = await addLead("same@t.co");
      const conflicting = () => send("BOOKING_RESCHEDULED", {
        uid: "new", rescheduleUid: "old", attendees: [{ email: "same@t.co" }], metadata: { leadRef: refFor(b, "same@t.co") } });
      if (early) await conflicting();
      await created(a, "same@t.co", "old");
      if (!early) expect(await conflicting()).toMatchObject({ handled: false });
      expect(await lead(a)).toEqual({ status: "MEETING_SCHEDULED", uid: "old" });
      expect(await lead(b)).toEqual({ status: "NEW", uid: null });
      expect(await deliveries()).toContain("RESCHEDULED new REVIEW");
      await cancelled("new");
      expect(await lead(b)).toEqual({ status: "NEW", uid: null });
      // The operator confirms the booking's own lead; everything then settles.
      const { rows } = await h.pool.query("SELECT id FROM calendar_webhook_deliveries WHERE state = 'REVIEW'");
      const { text, values } = buildRepair(["attribute", String(rows[0].id), String(a)], "Tom Rivera");
      expect((await h.pool.query(text, values)).rowCount).toBe(1);
      await h.pool.query("UPDATE calendar_webhook_deliveries SET updated_at = NOW() - INTERVAL '5 minutes'");
      vi.stubEnv("CRON_SECRET", "cron-test");
      expect(await (await cron("Bearer cron-test")).json()).toEqual({ ok: true, pending: 0, review: 0 });
      expect(await lead(a)).toEqual({ status: "NURTURE", uid: "new" });
      expect(await lead(b)).toEqual({ status: "NEW", uid: null });
    });

  it("never transfers a booking between leads sharing an email, concurrently", async () => {
    for (let round = 0; round < 25; round++) {
      await h.pool.query("TRUNCATE demo_requests RESTART IDENTITY CASCADE");
      await h.pool.query("TRUNCATE calendar_webhook_deliveries RESTART IDENTITY");
      const a = await addLead("same@t.co");
      const b = await addLead("same@t.co");
      await Promise.all([
        created(a, "same@t.co", "old"),
        send("BOOKING_RESCHEDULED", { uid: "new", rescheduleUid: "old", attendees: [{ email: "same@t.co" }],
          metadata: { leadRef: refFor(b, "same@t.co") } }),
        cancelled("new"),
      ]);
      expect(await lead(a)).toEqual({ status: "MEETING_SCHEDULED", uid: "old" });
      expect(await lead(b)).toEqual({ status: "NEW", uid: null });
      expect(await deliveries()).toContain("RESCHEDULED new REVIEW");
    }
  });

  it("applies a change whose reference agrees with the booking", async () => {
    const id = await addLead("ok@t.co");
    await created(id, "ok@t.co", "A");
    expect(await send("BOOKING_RESCHEDULED", { uid: "B", rescheduleUid: "A", attendees: [{ email: "ok@t.co" }],
      metadata: { leadRef: refFor(id, "ok@t.co") } })).toEqual(BOOKED);
    expect(await lead(id)).toEqual({ status: "MEETING_SCHEDULED", uid: "B" });
  });
});
