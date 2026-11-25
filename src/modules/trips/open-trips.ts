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
  if (f.vehicleId) conditions.push(Prisma.sql`t."vehicleId" = ${f.vehicleId}`);
  if (f.driverId) conditions.push(Prisma.sql`t."driverId" = ${f.driverId}`);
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
       ${after ? Prisma.sql`AND (t."createdAt", t.id) < (${after.createdAt}::timestamptz, ${after.id})` : Prisma.empty}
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
       ${after ? Prisma.sql`AND (t.status, t."createdAt", t.id) > (${after.status}::"TripStatus", ${after.createdAt}::timestamptz, ${after.id})` : Prisma.empty}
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
  return Prisma.sql`
    SELECT s."tripId" AS id, COUNT(DISTINCT s.id)::int AS orders, (COUNT(DISTINCT s.id) FILTER (WHERE s.status = 'RECHECK'))::int AS rechecks,
           COUNT(l.id)::int AS lines, (COUNT(l.id) FILTER (WHERE l.loaded))::int AS loaded, (COUNT(l.id) FILTER (WHERE l.flagged))::int AS flagged
      FROM trip_stops s
      LEFT JOIN trip_stop_lines l ON l."stopId" = s.id
     WHERE s."tripId" = ANY(${tripIds}::text[]) AND s.status IN ('PENDING', 'RECHECK')
     GROUP BY s."tripId"
     LIMIT ${tripIds.length}`;
}
