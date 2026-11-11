-- =============================================================================
-- logistics-dispatch-service: cross-service READ CONTRACT (AGENT.md §3.5)
--
-- Other services may read choice_logistics_db ONLY through the v_* views below,
-- connecting as the read-only role `choice_logistics_reader`. Tables stay private.
--
-- Apply after `prisma migrate deploy` (idempotent):
--   psql "$LOGISTICS_DATABASE_URL" -f prisma/sql/contract-views.sql
-- =============================================================================

-- New columns are appended: CREATE OR REPLACE VIEW cannot reorder existing ones.

-- Delivery stops for document-scan-service (matching a scanned proof of delivery to its stop).
-- trip_id is delivery_trips.id, the tripId the API returns; trip_no is the printed trip number.
-- order_id is the order's id in order-sales-service, not its number. A moved or removed stop keeps its
-- row, so one order can have a row per trip. invoice_no is null until the trip is released.
-- grand_total is the order value snapshot at assignment, without delivery charges added at staging.
CREATE OR REPLACE VIEW v_delivery_stops AS
SELECT
  s.id                 AS stop_id,
  t."companyId"        AS company_id,
  s."tripId"           AS trip_id,
  t."tripNumber"       AS trip_no,
  s."orderId"          AS order_id,
  s."invoiceNo"        AS invoice_no,
  s.status::text       AS stop_status,
  s."deliveredAt"      AS delivered_at,
  p."podVerifiedAt"    AS pod_verified_at,
  s."customerId"       AS customer_id,
  s."orderNo"          AS order_no,
  (s."grandTotal" + s."extraCharges")::numeric(12, 2) AS grand_total,
  t."driverId"         AS driver_id
FROM trip_stops s
JOIN delivery_trips t ON t.id = s."tripId"
LEFT JOIN proofs_of_delivery p ON p."stopId" = s.id;

-- How many of a company's trips are in each status (consumed by order-sales-service for the billing desk overview).
CREATE OR REPLACE VIEW v_trip_status_counts AS
SELECT
  t."companyId"  AS company_id,
  t.status::text AS status,
  COUNT(*)::int  AS trip_count
FROM delivery_trips t
GROUP BY t."companyId", t.status;

-- Trips as auth-staff-service sees them (duties and the crew board): who is on each, never money.
-- security_id is who holds the load check; null until the first claim or tick.
CREATE OR REPLACE VIEW v_crew_trips AS
SELECT
  t.id            AS trip_id,
  t."companyId"   AS company_id,
  t."tripNumber"  AS trip_number,
  t.status::text  AS status,
  t."routeName"   AS route_name,
  v."regNumber"   AS vehicle_reg,
  t."driverId"    AS driver_id,
  t."securityId"  AS security_id,
  t."closedAt"    AS closed_at,
  t."vehicleId"   AS vehicle_id,
  t."collectorId" AS collector_id
FROM delivery_trips t
JOIN vehicles v ON v.id = t."vehicleId";

-- Vehicles and yards for a godown transfer (consumed by inventory-godown-service): the number on the challan's e-Way
-- Bill, and the yard the vehicle is recorded at, which a transfer checks and moves as a trip does.
CREATE OR REPLACE VIEW v_vehicles AS
SELECT
  v.id              AS vehicle_id,
  v."regNumber"     AS reg_number,
  v."currentYardId" AS current_yard_id
FROM vehicles v;

CREATE OR REPLACE VIEW v_yards AS
SELECT
  y.id     AS yard_id,
  y.name   AS name,
  y.active AS active
FROM yards y;

-- What happened on trips, stops, yards and vehicles, for the activity log (analytics-reporting-service).
-- company_id is null for yards and vehicles, which both books share.
CREATE OR REPLACE VIEW v_trip_audit AS
SELECT
  a.id            AS audit_id,
  a."companyId"   AS company_id,
  a.action        AS action,
  a.detail        AS detail,
  a."actorId"     AS actor_id,
  a."tripId"      AS trip_id,
  a."fromTripId"  AS from_trip_id,
  a."orderId"     AS order_id,
  a."vehicleId"   AS vehicle_id,
  a."yardId"      AS yard_id,
  a."transferId"  AS transfer_id,
  a.at            AS at
FROM trip_audit_logs a;

-- Read-only role for sibling services (set a real password via your secrets manager)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'choice_logistics_reader') THEN
    -- No password: it cannot sign in until `npm run db:reader-password` sets one from the secrets manager
    CREATE ROLE choice_logistics_reader LOGIN PASSWORD NULL;
  END IF;
END
$$;

-- Its own limits, whoever connects and by which path. Consumers reach PostgreSQL through PgBouncer in transaction
-- mode, which passes no startup setting, so a reader cannot set statement_timeout when it connects. A consumer that
-- needs longer sets its own limit inside a short transaction (set_config(..., true)); none can stay idle in one for long
ALTER ROLE choice_logistics_reader SET statement_timeout = '2s';
ALTER ROLE choice_logistics_reader SET idle_in_transaction_session_timeout = '60s';

GRANT CONNECT ON DATABASE choice_logistics_db TO choice_logistics_reader;
GRANT USAGE ON SCHEMA public TO choice_logistics_reader;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM choice_logistics_reader;
GRANT SELECT ON v_delivery_stops, v_trip_status_counts, v_crew_trips, v_vehicles, v_yards, v_trip_audit TO choice_logistics_reader;

-- =============================================================================
-- analytics-reporting-service: dashboard and activity. Same reader role.
-- closed_at, started_at and at are timestamp(3) holding UTC. Vehicles and yards belong to no book.
-- =============================================================================

CREATE OR REPLACE VIEW v_analytics_trips AS
SELECT
  t.id             AS trip_id,
  t."companyId"    AS company_id,
  t."tripNumber"   AS trip_number,
  t."routeName"    AS route_name,
  t.status::text   AS status,
  v."regNumber"    AS vehicle_reg,
  t."driverId"     AS driver_id,
  t."collectorId"  AS collector_id,
  t."totalDistance" AS total_distance,
  t."startedAt"    AS started_at,
  t."closedAt"     AS closed_at,
  t."assignedBy"   AS assigned_by,
  t."loadCheckedBy" AS load_checked_by,
  t."releasedBy"   AS released_by
FROM delivery_trips t
JOIN vehicles v ON v.id = t."vehicleId";

CREATE OR REPLACE VIEW v_analytics_vehicles AS
SELECT
  v.id           AS vehicle_id,
  v."regNumber"  AS reg_number,
  v.status::text AS status
FROM vehicles v;

-- On-the-road overrides, per company.
CREATE OR REPLACE VIEW v_analytics_trip_overrides AS
SELECT
  o.id            AS override_id,
  t."companyId"   AS company_id,
  o.action::text  AS action,
  o.at            AS at
FROM trip_override_logs o
JOIN delivery_trips t ON t.id = o."tripId";

-- Vehicle taken from a yard other than the one on record, on a trip or a godown transfer, for the dashboard's exceptions.
CREATE OR REPLACE VIEW v_analytics_location_mismatches AS
SELECT
  a.id           AS event_id,
  COALESCE(a."companyId", vt."companyId") AS company_id,
  a.detail       AS detail,
  a.at           AS at
FROM trip_audit_logs a
LEFT JOIN vehicle_transfers vt ON vt.id = a."transferId"
WHERE a.action = 'YARD_MISMATCH';

-- Activity feed, the same shape in every service (see customer-receivables-service): this service's own trail. A line about
-- one order that the order trail also writes is left out, so the log shows it once, with both statuses. e-Invoice and
-- e-Way Bill lines come from compliance's event, which also covers an IRN obtained later.
CREATE OR REPLACE VIEW v_activity_logistics AS
SELECT
  'trip-audit:' || a.id AS entry_key,
  COALESCE(a."companyId", vt."companyId") AS company_id,
  a.at             AS at,
  a.action         AS action,
  a."actorId"      AS actor_id,
  NULL::text       AS actor_role,
  a."orderId"      AS order_id,
  a.detail         AS detail,
  NULL::numeric    AS cost_value,
  jsonb_strip_nulls(jsonb_build_object(
    'tripId', a."tripId", 'tripNumber', t."tripNumber", 'fromTripId', a."fromTripId", 'fromTripNumber', ft."tripNumber",
    'vehicleId', COALESCE(a."vehicleId", t."vehicleId"), 'vehicleReg', v."regNumber", 'yardId', a."yardId", 'transferId', a."transferId"
  )) AS refs,
  a.id             AS entry_id
FROM trip_audit_logs a
LEFT JOIN delivery_trips t ON t.id = a."tripId"
LEFT JOIN delivery_trips ft ON ft.id = a."fromTripId"
LEFT JOIN vehicles v ON v.id = COALESCE(a."vehicleId", t."vehicleId")
LEFT JOIN vehicle_transfers vt ON vt.id = a."transferId"
WHERE a."orderId" IS NULL OR a.action IN ('LOADED_OUTSIDE_GATE', 'EWB_PART_B_UPDATED');

GRANT SELECT ON v_analytics_trips, v_analytics_vehicles, v_analytics_trip_overrides, v_analytics_location_mismatches, v_activity_logistics TO choice_logistics_reader;
