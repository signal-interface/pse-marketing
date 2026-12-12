-- Least-privilege grants for a webhook-only receiver. Not a migration: the
-- Marketing application itself connects as the table owner and needs none of
-- this. Run as owner after migration 007:
--   psql -v receiver_role=<role> -f scripts/sql/calendar-receiver-grants.sql
GRANT USAGE ON SCHEMA public TO :"receiver_role";
GRANT SELECT (id,email,lead_status,calendar_event_id,meeting_scheduled_at) ON demo_requests TO :"receiver_role";
GRANT UPDATE (calendar_event_id,lead_status,meeting_scheduled_at,updated_at) ON demo_requests TO :"receiver_role";
GRANT INSERT (lead_id,event_type,from_status,to_status,actor_type,actor_id,source,request_id,external_id,metadata) ON lead_events TO :"receiver_role";
GRANT SELECT (id,event_type,external_id) ON lead_events TO :"receiver_role";
GRANT USAGE ON SEQUENCE lead_events_id_seq TO :"receiver_role";
GRANT SELECT (id,delivery_key,trigger_event,booking_uid,previous_booking_uid,start_time,end_time,lead_id,claimed_lead_id,state,reason,recorded_by,closed_by,updated_at) ON calendar_webhook_deliveries TO :"receiver_role";
GRANT INSERT (delivery_key,trigger_event,booking_uid,previous_booking_uid,start_time,end_time,lead_id,claimed_lead_id,state,reason) ON calendar_webhook_deliveries TO :"receiver_role";
GRANT UPDATE (state,reason,lead_id,updated_at) ON calendar_webhook_deliveries TO :"receiver_role";
GRANT USAGE ON SEQUENCE calendar_webhook_deliveries_id_seq TO :"receiver_role";
