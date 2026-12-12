# Calendar webhook reconciliation

Every signature-verified Cal.com booking delivery is stored in
`calendar_webhook_deliveries` before it is applied. The table holds booking
identifiers and times, never attendee data.

| State | Meaning | Action |
|---|---|---|
| `APPLIED` | Reflected in `demo_requests` and `lead_events` | None |
| `PENDING` | Waiting for an earlier delivery, or interrupted | Replays on the next delivery and hourly (`/api/cron/calendar-replay`) |
| `REVIEW` | Not attributable (`unattributed`) not permitted (`invalid_transition`), or held behind another booking until its time passed (`start_time_passed`) | Operator decides |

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

If the database was unreachable when Cal.com called, nothing is stored and the
endpoint answered 500. Compare Cal.com's bookings list with `booking_uid` above.
If Cal.com offers redelivery for the failed call, use it; repeated deliveries
are safe. Otherwise handle the meeting from Cal.com. Never edit `lead_status`
by hand.

The hourly replay logs a `calendar-replay` warning with the open counts.

## Release order

1. Apply migration 007.
2. Set `CALCOM_WEBHOOK_SECRET` (same value as in Cal.com), `LINK_SIGNING_SECRET`
   and `CRON_SECRET`.
3. Build with `PSE_BOOKING_MODE` unset and confirm a signed Cal.com delivery
   is accepted. Until then the endpoint answers 401 and bookings are not tracked.
4. Only then build with `PSE_BOOKING_MODE=discovery`.

A separate webhook-only receiver needs `scripts/sql/calendar-receiver-grants.sql`.
The Marketing application connects as the table owner and does not.

Apply migration 007 before a build containing this handler receives webhooks.
Changing `PSE_BOOKING_MODE` requires a new build, not only a settings change.
