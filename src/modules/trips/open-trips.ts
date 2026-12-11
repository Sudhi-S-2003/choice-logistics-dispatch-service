import { Prisma } from '@prisma/client';
import { escapeLike } from '../../common/dto/list-query';

/**
 * The trips still open (the paging audit, 24 Nov 2026): one a vehicle at most, a few among all there ever were. The predicates
 * are written here exactly as the partial indexes delivery_trips_open_idx and delivery_trips_loading_idx have them (ACTIVE_TRIP_STATUSES
 * and PRE_RELEASE_STATUSES), so trips closed over the years are never read. A position is a row comparison on the whole order.
 */
const OPEN = Prisma.sql`t.status IN ('LOADING', 'LOAD_CHECKED', 'STAGED', 'OUT_FOR_DELIVERY')`;
const ON_THE_BAY = Prisma.sql`t.status IN ('LOADING', 'LOAD_CHECKED')`;

export interface OpenTripFilter {
  driverId?: string;
  vehicleId?: string;
  search?: string; // Trip number or route name
  range?: { gte?: Date; lt?: Date }; // On createdAt
}

function where(companyId: string, f: OpenTripFilter): Prisma.Sql {
  const conditions: Prisma.Sql[] = [Prisma.sql`t."companyId" = ${companyId}`];
  if (f.vehicleId) conditions.push(Prisma.sql`t."vehicleId" = ${f.vehicleId}::uuid`);
  if (f.driverId) conditions.push(Prisma.sql`t."driverId" = ${f.driverId}::uuid`);
  if (f.range?.gte) conditions.push(Prisma.sql`t."createdAt" >= ${f.range.gte}`);
  if (f.range?.lt) conditions.push(Prisma.sql`t."createdAt" < ${f.range.lt}`);
  if (f.search) {
    const like = `%${escapeLike(f.search)}%`;
    conditions.push(Prisma.sql`(t."tripNumber" ILIKE ${like} OR t."routeName" ILIKE ${like})`);
  }
  return Prisma.join(conditions, ' AND ');
}

/** One page of a book's open trips, newest first. */
export function openTripPageSql(companyId: string, f: OpenTripFilter, after: { createdAt: string; id: string } | null, take: number, skip: number): Prisma.Sql {
  return Prisma.sql`
    SELECT t.id, t."createdAt" AS "createdAt" FROM delivery_trips t
     WHERE ${OPEN} AND ${where(companyId, f)}
       ${after ? Prisma.sql`AND (t."createdAt", t.id) < (${after.createdAt}::timestamptz, ${after.id}::uuid)` : Prisma.empty}
     ORDER BY t."createdAt" DESC, t.id DESC
     LIMIT ${take} OFFSET ${skip}`;
}

export function openTripCountSql(companyId: string, f: OpenTripFilter, take: number): Prisma.Sql {
  return Prisma.sql`SELECT COUNT(*)::int AS n FROM (SELECT 1 FROM delivery_trips t WHERE ${OPEN} AND ${where(companyId, f)} ORDER BY t."createdAt" DESC, t.id DESC LIMIT ${take}) c`;
}

/** Every open trip, of both books, for the assign dialog: bounded by the fleet. */
export function openTripsSql(take: number): Prisma.Sql {
  return Prisma.sql`
    SELECT t.id, t."tripNumber" AS "tripNumber", t.status::text AS status, t."vehicleId" AS "vehicleId", t."driverId" AS "driverId" FROM delivery_trips t
     WHERE ${OPEN}
     ORDER BY t."createdAt" DESC, t.id DESC
     LIMIT ${take}`;
}

/** The transfers on the road, of both books, for the assign dialog: bounded by the fleet (vehicle_transfers_open_idx). */
export function transfersInTransitSql(take: number): Prisma.Sql {
  return Prisma.sql`
    SELECT x.id, x."challanNo" AS "challanNo", x."vehicleId" AS "vehicleId" FROM vehicle_transfers x
     WHERE x.status = 'IN_TRANSIT'
     ORDER BY x."dispatchedAt" DESC, x.id DESC
     LIMIT ${take}`;
}

/** One page of the trips on the bay: loading first, then load-checked (the enum sorts as declared), oldest first. */
export function loadingTripPageSql(companyId: string, f: OpenTripFilter, after: { status: string; createdAt: string; id: string } | null, take: number, skip: number): Prisma.Sql {
  return Prisma.sql`
    SELECT t.id, t.status::text AS status, t."createdAt" AS "createdAt" FROM delivery_trips t
     WHERE ${ON_THE_BAY} AND ${where(companyId, f)}
       ${after ? Prisma.sql`AND (t.status, t."createdAt", t.id) > (${after.status}::"TripStatus", ${after.createdAt}::timestamptz, ${after.id}::uuid)` : Prisma.empty}
     ORDER BY t.status, t."createdAt", t.id
     LIMIT ${take} OFFSET ${skip}`;
}

export function loadingTripCountSql(companyId: string, f: OpenTripFilter, take: number): Prisma.Sql {
  return Prisma.sql`SELECT COUNT(*)::int AS n FROM (SELECT 1 FROM delivery_trips t WHERE ${ON_THE_BAY} AND ${where(companyId, f)} ORDER BY t.status, t."createdAt", t.id LIMIT ${take}) c`;
}

/** What is on each trip of a page: its stops still to check or checked, and their lines. */
export interface TripLoad {
  id: string;
  orders: number;
  rechecks: number;
  lines: number;
  loaded: number;
  flagged: number;
}

export function tripLoadsSql(tripIds: string[]): Prisma.Sql {
  // One trip at a time (a LATERAL on trip_stops' tripId index), so a short list of trips never walks the whole table
  // whatever the planner guesses; a trip with no stop on the bay answers no row, as before.
  return Prisma.sql`
    SELECT k.id, c.orders, c.rechecks, c.lines, c.loaded, c.flagged
      FROM unnest(${tripIds}::uuid[]) AS k(id)
     CROSS JOIN LATERAL (
       SELECT COUNT(DISTINCT s.id)::int AS orders, (COUNT(DISTINCT s.id) FILTER (WHERE s.status = 'RECHECK'))::int AS rechecks,
              COUNT(l.id)::int AS lines, (COUNT(l.id) FILTER (WHERE l.loaded))::int AS loaded, (COUNT(l.id) FILTER (WHERE l.flagged))::int AS flagged
         FROM trip_stops s
         LEFT JOIN trip_stop_lines l ON l."stopId" = s.id
        WHERE s."tripId" = k.id AND s.status IN ('PENDING', 'RECHECK')) c
     WHERE c.orders > 0
     LIMIT ${tripIds.length}`;
}

/** A live stop of a board's trip, with its lines counted (boardStopsSql). */
export interface BoardStopRow {
  id: string;
  tripId: string;
  orderId: string;
  orderNo: string;
  priority: number;
  status: string;
  customerId: string;
  customerName: string;
  paymentMode: string;
  grandTotal: Prisma.Decimal;
  extraCharges: Prisma.Decimal;
  collectable: Prisma.Decimal;
  invoiceNo: string | null;
  invoicedAt: Date | null;
  einvoice: unknown;
  ewayBill: unknown;
  createdAt: Date;
  lines: number;
  loaded: number;
  flagged: number;
}

/**
 * The live stops of each of these trips (A6: the boards), at most `perTrip` of each by drop order, with their lines counted, in
 * one statement for the whole page: each trip's stops by trip_stops_tripId_orderId_key, each stop's lines by
 * trip_stop_lines_stopId_orderLineId_key. Live is LIVE_STOP_STATUSES, written out (a stop moved, removed or returned keeps its
 * row for the history, and is not on the board).
 */
export function boardStopsSql(tripIds: string[], perTrip: number): Prisma.Sql {
  return Prisma.sql`
    SELECT s.id, s."tripId" AS "tripId", s."orderId" AS "orderId", s."orderNo" AS "orderNo", s.priority, s.status::text AS status,
           s."customerId" AS "customerId", s."customerName" AS "customerName", s."paymentMode" AS "paymentMode",
           s."grandTotal" AS "grandTotal", s."extraCharges" AS "extraCharges", s.collectable, s."invoiceNo" AS "invoiceNo",
           s."invoicedAt" AS "invoicedAt", s.einvoice, s."ewayBill" AS "ewayBill", s."createdAt" AS "createdAt", l.lines, l.loaded, l.flagged
      FROM unnest(${tripIds}::uuid[]) AS k(id)
     CROSS JOIN LATERAL (
       SELECT * FROM trip_stops x WHERE x."tripId" = k.id AND x.status IN ('PENDING', 'RECHECK', 'DELIVERED')
        ORDER BY x.priority, x.id LIMIT ${perTrip}) s
     CROSS JOIN LATERAL (
       SELECT COUNT(*)::int AS lines, (COUNT(*) FILTER (WHERE y.loaded))::int AS loaded, (COUNT(*) FILTER (WHERE y.flagged))::int AS flagged
         FROM trip_stop_lines y WHERE y."stopId" = s.id) l
     ORDER BY s."tripId", s.priority, s.id
     LIMIT ${tripIds.length * perTrip}`;
}

/** The security phone's badge: the trips of a book loading now, counted on delivery_trips_loading_idx up to `take`. */
export function loadingCountSql(companyId: string, take: number): Prisma.Sql {
  return Prisma.sql`SELECT COUNT(*)::int AS n FROM (SELECT 1 FROM delivery_trips t WHERE ${ON_THE_BAY} AND t."companyId" = ${companyId} AND t.status = 'LOADING' LIMIT ${take}) c`;
}
