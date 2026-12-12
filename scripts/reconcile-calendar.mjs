// scripts/reconcile-calendar.mjs
//
// Read-only. Compares Cal.com's bookings with the delivery ledger. A gap can
// only appear if the database was unreachable when Cal.com called.
//
// Input, one booking per line: "<booking uid> active" or "<booking uid> cancelled".
// Cal.com lists the original of a rescheduled booking as cancelled; enter it so.
//
//   POSTGRES_URL_NON_POOLING=... node scripts/reconcile-calendar.mjs < bookings.txt

import { pathToFileURL } from "node:url";

export const LEDGER_QUERY = `
  SELECT trigger_event, booking_uid, previous_booking_uid, state, reason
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
    if (d.state !== "APPLIED") {
      problems.push(`OPEN ${d.booking_uid}: ${d.trigger_event} is ${d.state} (${d.reason ?? "interrupted"})`);
    }
  }
  return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { createClient } = await import("@vercel/postgres");
  const connectionString = process.env.POSTGRES_URL_NON_POOLING;
  if (!connectionString) throw new Error("Missing POSTGRES_URL_NON_POOLING.");
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const client = createClient({ connectionString });
  await client.connect();
  try {
    const { rows } = await client.query(LEDGER_QUERY);
    const problems = reconcile(input, rows);
    for (const line of problems) console.log(line);
    console.log(`${problems.length} difference(s); ledger holds ${rows.length} deliveries.`);
    process.exitCode = problems.length ? 1 : 0;
  } finally {
    await client.end();
  }
}
