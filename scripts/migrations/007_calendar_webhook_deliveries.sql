-- 007_calendar_webhook_deliveries
-- Durable record of every signature-verified Cal.com booking delivery.
-- Cal.com does not guarantee order or redelivery, so a delivery that cannot be
-- applied yet (cancellation before its reschedule, failure part-way) is kept
-- and replayed instead of being acknowledged and lost.
--
-- Holds booking identifiers and times only. No attendee name, email or raw
-- payload is stored.
--
-- state: PENDING = replayed automatically when its booking becomes known
--        APPLIED = reflected in demo_requests / lead_events
--        REVIEW  = not attributable or not permitted; operator decision

CREATE TABLE IF NOT EXISTS calendar_webhook_deliveries (
  id BIGSERIAL PRIMARY KEY,
  delivery_key TEXT NOT NULL UNIQUE,
  trigger_event TEXT NOT NULL CHECK (trigger_event IN (
    'BOOKING_CREATED', 'BOOKING_RESCHEDULED', 'BOOKING_CANCELLED'
  )),
  booking_uid TEXT NOT NULL,
  previous_booking_uid TEXT,
  start_time TEXT,
  end_time TEXT,
  lead_id INTEGER REFERENCES demo_requests(id) ON DELETE CASCADE,
  -- Lead named by a reference on a reschedule or cancellation. The booking UID
  -- decides the lead; a different claim is held for review.
  claimed_lead_id INTEGER,
  state TEXT NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING', 'APPLIED', 'REVIEW')),
  reason TEXT,
  -- 'webhook', or the operator who entered a delivery Cal.com never landed.
  recorded_by TEXT NOT NULL DEFAULT 'webhook',
  -- Operator who settled a REVIEW delivery outside this system.
  closed_by TEXT,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS calendar_webhook_deliveries_open_idx
  ON calendar_webhook_deliveries (state, received_at) WHERE state <> 'APPLIED';
