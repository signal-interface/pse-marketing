// scripts/reconcile-calendar.mjs
//
// Read-only. Lists Cal.com bookings that never reached the delivery ledger,
// which can only happen if the database was unreachable when Cal.com called.
//
// Usage (booking UIDs copied from Cal.com, one per line):
//   POSTGRES_URL_NON_POOLING=... node scripts/reconcile-calendar.mjs < uids.txt

import { pathToFileURL } from "node:url";

/** UIDs from `text` with no delivery in any state. Deliveries of every state count. */
export function missingBookings(text, deliveries) {
  const known = new Set(deliveries.map((d) => d.delivery_key.split(":")[1]));
  return [...new Set(text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean))]
    .filter((uid) => !known.has(uid));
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
    const { rows } = await client.query("SELECT delivery_key, state FROM calendar_webhook_deliveries");
    const missing = missingBookings(input, rows);
    for (const uid of missing) console.log(`MISSING ${uid}`);
    console.log(`${missing.length} missing; ledger holds ${rows.length} deliveries.`);
    process.exitCode = missing.length ? 1 : 0;
  } finally {
    await client.end();
  }
}
