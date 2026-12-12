# Calendar webhook reconciliation

Every signature-verified Cal.com booking delivery is stored in
`calendar_webhook_deliveries` before it is applied. The table holds booking
identifiers and times, never attendee data. The lead's status is then derived
from all of its stored deliveries, so arrival order does not matter.

| State | Meaning | Action |
|---|---|---|
| `APPLIED` | Counted in the lead's booking history and recorded in `lead_events`. The lead shows its next live booking even if it has several | None |
| `PENDING` | Waiting for an earlier delivery, or interrupted | Replays on the next delivery and hourly (`/api/cron/calendar-replay`) |
| `REVIEW` | Not attributable (`unattributed`), naming a different lead than its booking (`reference_conflict`), without a readable start time (`unreadable_time`), not permitted (`invalid_transition`), about a lead that has since moved on (`lead_progressed`), or would reopen a nurtured lead without a future time (`start_time_passed`), or about a booking itself in review (`booking_in_review`) | Operator decides, see Repair |

## Daily check while bookings are open

```sql
SELECT id, trigger_event, booking_uid, start_time, lead_id, state, reason, received_at
FROM calendar_webhook_deliveries
WHERE state <> 'APPLIED' AND closed_by IS NULL ORDER BY received_at;
```

Look each `booking_uid` up in Cal.com, which is the authority on whether the
meeting exists. A `PENDING` row older than a day means the delivery it depends
on never arrived.

## Deliveries that never reached the database

This needs the database to be unreachable through five attempts. Cal.com then
gets a 500 and the function log has `UNCAPTURED <trigger> <booking uid>`.

Run weekly while bookings are open, and after any database incident or
`UNCAPTURED` log line:

1. In Cal.com open Bookings for the discovery event. For every booking made or
   changed since the last check, write one line: `<booking uid> active` or
   `<booking uid> cancelled`. Cal.com shows the original of a rescheduled
   booking as cancelled; enter it that way, plus its replacement. If the event
   has no bookings at all, write the single line `none`.
2. `POSTGRES_URL_NON_POOLING=... node scripts/reconcile-calendar.mjs < bookings.txt`.
   It is read-only and exits non-zero on any difference.
3. `MISSING` means a booking, reschedule or cancellation never arrived. Enter it
   with the matching repair below. `CONFLICT` and `OPEN` need a manual look
   first.

Save the first complete run, taken before discovery mode is enabled, as the
starting point for later checks.

## Repair

Each repair adds or releases one ledger entry under your name. The hourly replay
then settles the lead by the normal rules and records the same events a webhook
would, marked with your name. Cal.com remains the authority for the values.

```
POSTGRES_URL_NON_POOLING=... node scripts/reconcile-calendar.mjs --by "<name>" <repair>
```

| Situation | Repair |
|---|---|
| Booking never recorded | `created <uid> <start ISO time> <lead id>` |
| Reschedule never recorded | `rescheduled <old uid> <new uid> <start ISO time>` |
| Cancellation never recorded | `cancelled <uid>` |
| `REVIEW`, `unattributed` or `reference_conflict`, and you know the lead | `attribute <delivery id> <lead id>` |
| `REVIEW`, handled outside this system | `close <delivery id>` |

Run the comparison again after the next full hour. It should be clean.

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
   accepted, the webhook on the discovery event has all three booking triggers
   active, an actual scheduled replay appears in the logs, and the replay route
   answers 401 without its secret. `reconcile-calendar.mjs` must run clean.
   Confirm the 30-minute event has no webhook.
6. Only then build with `PSE_BOOKING_MODE=discovery`. Changing the flag always
   needs a new build. Then make one internal test booking through the site,
   reschedule it and cancel it, and confirm the lead and ledger after each step.

The webhook is registered on the discovery event only. The 30-minute event has
none, so its existing and future bookings are still tracked by hand in Cal.com.

To roll back, promote the previous deployment. Stored deliveries stay intact.
