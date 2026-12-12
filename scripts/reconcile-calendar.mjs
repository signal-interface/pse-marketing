// scripts/reconcile-calendar.mjs
//
// Compares Cal.com's bookings with the delivery ledger, read-only. A gap can
// only appear if the database was unreachable when Cal.com called.
//
// Input, one booking per line: "<booking uid> active" or "<booking uid> cancelled".
// Cal.com lists the original of a rescheduled booking as cancelled; enter it so.
// If Cal.com has no bookings at all, the only line is "none".
//
//   POSTGRES_URL_NON_POOLING=... node scripts/reconcile-calendar.mjs < bookings.txt
//
// Repair: one audited ledger change, applied to the lead by the hourly replay.
// It never writes a lead directly.
//
//   ... node scripts/reconcile-calendar.mjs --by "<your name>" <repair>
//     created <uid> <start ISO time> <lead id>
//     rescheduled <old uid> <new uid> <start ISO time>
//     cancelled <uid>
//     attribute <delivery id> <lead id>   a REVIEW delivery with no lead
//     close <delivery id>                 a REVIEW delivery handled elsewhere

import { pathToFileURL } from "node:url";

export const LEDGER_QUERY = `
  SELECT trigger_event, booking_uid, previous_booking_uid, state, reason, closed_by
  FROM calendar_webhook_deliveries ORDER BY id`;

/** Every difference between Cal.com's bookings and what was recorded or applied. */
export function reconcile(text, ledger) {
  const lines = [...new Set(text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean))];
  if (lines.length === 0) throw new Error("No bookings supplied.");
  const booked = new Set();
  const ended = new Set();
  const cancelled = new Set();
  for (const d of ledger) {
    if (d.trigger_event === "BOOKING_CANCELLED") {
      cancelled.add(d.booking_uid);
      ended.add(d.booking_uid);
    } else {
      booked.add(d.booking_uid);
      if (d.previous_booking_uid) ended.add(d.previous_booking_uid);
    }
  }
  const problems = [];
  if (lines.length === 1 && lines[0] === "none") {
    for (const uid of booked) if (!ended.has(uid)) problems.push(`EXTRA ${uid}: live here, absent from Cal.com`);
    lines.length = 0;
  }
  for (const line of lines) {
    const match = /^(\S+)\s+(active|cancelled)$/.exec(line);
    if (!match) throw new Error(`Expected "<uid> active" or "<uid> cancelled", got: ${line}`);
    const [, uid, status] = match;
    if (!booked.has(uid)) problems.push(`MISSING ${uid}: booking never recorded`);
    if (status === "cancelled" && !ended.has(uid)) problems.push(`MISSING ${uid}: cancellation never recorded`);
    if (status === "active" && ended.has(uid)) {
      problems.push(`CONFLICT ${uid}: active in Cal.com, ${cancelled.has(uid) ? "cancelled" : "rescheduled"} here`);
    }
  }
  for (const d of ledger) {
    if (d.state !== "APPLIED" && !d.closed_by) {
      problems.push(`OPEN ${d.booking_uid}: ${d.trigger_event} is ${d.state} (${d.reason ?? "interrupted"})`);
    }
  }
  return problems;
}

/** One parameterised statement for a repair, or an error for anything unclear. */
export function buildRepair(args, operator) {
  const by = (operator ?? "").trim();
  const [kind, ...rest] = args;
  const usage = () => new Error(`Unrecognised repair: ${args.join(" ") || "(none)"}`);
  const isTime = (t) => {
    const m = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.exec(t);
    if (!m || Number.isNaN(Date.parse(t))) return false;
    const day = new Date(`${m[1]}T00:00:00Z`);
    return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(m[1]);
  };
  const isId = (v) => /^[1-9]\d{0,9}$/.test(v);
  if (!by) throw new Error("--by <your name> is required.");
  const record = (trigger, key, uid, previous, start, leadId) => ({
    text: `INSERT INTO calendar_webhook_deliveries
      (delivery_key, trigger_event, booking_uid, previous_booking_uid, start_time, lead_id, recorded_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (delivery_key) DO NOTHING`,
    values: [`${trigger}:${key}`, trigger, uid, previous, start, leadId, by],
  });
  if (kind === "created" && rest.length === 3 && isTime(rest[1]) && isId(rest[2])) {
    return record("BOOKING_CREATED", rest[0], rest[0], null, rest[1], Number(rest[2]));
  }
  if (kind === "rescheduled" && rest.length === 3 && rest[0] !== rest[1] && isTime(rest[2])) {
    return record("BOOKING_RESCHEDULED", `${rest[1]}:${rest[2]}`, rest[1], rest[0], rest[2], null);
  }
  if (kind === "cancelled" && rest.length === 1) {
    return record("BOOKING_CANCELLED", rest[0], rest[0], null, null, null);
  }
  if (kind === "attribute" && rest.length === 2 && rest.every(isId)) {
    return {
      text: `UPDATE calendar_webhook_deliveries
        SET lead_id = $2, claimed_lead_id = NULL, state = 'PENDING', reason = NULL, recorded_by = $3, updated_at = NOW()
        WHERE id = $1 AND state = 'REVIEW' AND lead_id IS NULL AND closed_by IS NULL
          AND reason IN ('unattributed', 'reference_conflict')`,
      values: [Number(rest[0]), Number(rest[1]), by],
    };
  }
  if (kind === "close" && rest.length === 1 && isId(rest[0])) {
    return {
      text: `UPDATE calendar_webhook_deliveries SET closed_by = $2, updated_at = NOW()
        WHERE id = $1 AND state = 'REVIEW' AND closed_by IS NULL`,
      values: [Number(rest[0]), by],
    };
  }
  throw usage();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { createClient } = await import("@vercel/postgres");
  const connectionString = process.env.POSTGRES_URL_NON_POOLING;
  if (!connectionString) throw new Error("Missing POSTGRES_URL_NON_POOLING.");
  const args = process.argv.slice(2);
  const repair = args.length === 0 ? null
    : buildRepair(args.slice(2), args[0] === "--by" ? args[1] : "");
  let input = "";
  if (!repair) for await (const chunk of process.stdin) input += chunk;
  const client = createClient({ connectionString });
  await client.connect();
  try {
    if (repair) {
      const { rowCount } = await client.query(repair.text, repair.values);
      console.log(rowCount === 1 ? "Recorded. The hourly replay applies it." : "No change: already recorded or not eligible.");
      process.exitCode = rowCount === 1 ? 0 : 1;
    } else {
    const { rows } = await client.query(LEDGER_QUERY);
    const problems = reconcile(input, rows);
    for (const line of problems) console.log(line);
    console.log(`${problems.length} difference(s); ledger holds ${rows.length} deliveries.`);
    process.exitCode = problems.length ? 1 : 0;
    }
  } finally {
    await client.end();
  }
}
