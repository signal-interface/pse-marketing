# Calendar webhook reconciliation

Every signature-verified Cal.com booking delivery is stored in
`calendar_webhook_deliveries` before it is applied. The table holds booking
identifiers and times, never attendee data.

| State | Meaning | Action |
|---|---|---|
| `APPLIED` | Reflected in `demo_requests` and `lead_events` | None |
| `PENDING` | Waiting for an earlier delivery, or interrupted | Replays on the next delivery and hourly (`/api/cron/calendar-replay`) |
| `REVIEW` | Not attributable (`unattributed`) not permitted (`invalid_transition`), about a lead that has since moved on (`lead_progressed`), or held behind another booking until its time passed (`start_time_passed`) | Operator decides |

## Daily check while bookings are open

```sql
SELECT id, trigger_event, booking_uid, start_time, lead_id, state, reason, received_at
FROM calendar_webhook_deliveries
WHERE state <> 'APPLIED' ORDER BY received_at;
```

Look each `booking_uid` up in Cal.com, which is the authority on whether the
meeting exists. A `PENDING` row older than a day means the delivery it depends
on never arrived.

## Deliveries that never reached the database

This needs the database to be unreachable through five attempts. Cal.com then
gets a 500 and the function log has `UNCAPTURED <trigger> <booking uid>`.

Run weekly while bookings are open, and after any database incident or
`UNCAPTURED` log line:

1. In Cal.com open Bookings (upcoming, past and cancelled) for the discovery
   event since the last check and copy each booking UID, one per line.
2. `POSTGRES_URL_NON_POOLING=... node scripts/reconcile-calendar.mjs < uids.txt`.
   It is read-only and compares against every delivery in every state.
3. For each `MISSING` UID, redeliver from Cal.com if it offers that; repeated
   deliveries are safe. Otherwise handle the meeting from Cal.com directly.

Never edit `lead_status` by hand.

The hourly replay logs a `calendar-replay` warning with the open counts.

## Release order

1. Apply migration 007. It is additive: earlier builds run unchanged on it, so
   rolling back the application needs no database change.
2. For a separate webhook-only receiver, run
   `scripts/sql/calendar-receiver-grants.sql` before it gets any delivery. The
   Marketing application connects as the table owner and does not need it.
3. On the isolated receiver with the isolated database, verify one real signed
   Cal.com creation, reschedule and cancellation on a hidden 15-minute event.
4. Set `CALCOM_WEBHOOK_SECRET` (same value as in Cal.com), `LINK_SIGNING_SECRET`,
   `CRON_SECRET` and `CALCOM_DISCOVERY_EVENT_URL` in production. Confirm the URL
   opens the 15-minute event.
5. Build with `PSE_BOOKING_MODE` unset. Confirm a signed Cal.com delivery is
   accepted, the replay route answers 200 with its secret and 401 without it,
   and `reconcile-calendar.mjs` runs clean.
6. Only then build with `PSE_BOOKING_MODE=discovery`. Changing the flag always
   needs a new build.

To roll back, promote the previous deployment. Stored deliveries stay intact.
