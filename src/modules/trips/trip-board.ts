import { Prisma } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { inList } from '../../common/utils/bounded';
import { toNumber } from '../../common/utils/money.util';
import { BoardStopRow, boardStopsSql, TripLoad, tripLoadsSql } from './open-trips';
import { invoicedByEarlierAttempt, missingPapers, Paper } from './stop-papers.service';
import { TripCoreService } from './trip-core.service';

/**
 * The boards (A6, 5 Dec 2026): the dispatch board's open trips and the security gate's trips on the bay, each in one answer with
 * its stops summarised, where the screens read every trip whole (GET /dispatch/trips/:id) one by one. A board holds BOARD_TRIPS
 * trips at most (truncated past it) and MAX_STOPS_PER_TRIP stops of each (stopsTruncated past it, and stopCount says how many
 * there are); a trip's lines, cash and history stay with GET /dispatch/trips/:id.
 */
export const BOARD_TRIPS = 200;

const BOARD_INCLUDE = { vehicle: true, stagingBay: true, takenFromYard: true, parkedAtYard: true, recordedYard: true } satisfies Prisma.DeliveryTripInclude;
type BoardTripRow = Prisma.DeliveryTripGetPayload<{ include: typeof BOARD_INCLUDE }>;

const yardOf = (y: { id: string; name: string } | null) => (y ? { id: y.id, name: y.name } : null);
const iso = (d: Date | null) => d?.toISOString() ?? null;

function toBoardStop(s: BoardStopRow, tripStatus: string) {
  return {
    stopId: s.id,
    orderId: s.orderId,
    orderNo: s.orderNo,
    priority: s.priority,
    status: s.status,
    customer: { id: s.customerId, name: s.customerName },
    paymentMode: s.paymentMode,
    grandTotal: toNumber(s.grandTotal),
    extraCharges: toNumber(s.extraCharges),
    collectable: toNumber(s.collectable),
    invoiceNo: s.invoiceNo,
    invoicedAt: iso(s.invoicedAt),
    irn: (s.einvoice as { irn?: string } | null)?.irn ?? null,
    ewbNo: (s.ewayBill as { ewbNo?: string } | null)?.ewbNo ?? null,
    papersMissing: missingPapers(s) as Paper[],
    loadProgress: { loaded: s.loaded, total: s.lines },
    flaggedLines: s.flagged,
    // Invoiced by a release of this trip that did not finish (0.2.0 step 5-11b): keeps its invoice, and is no returned order
    invoicedByEarlierAttempt: invoicedByEarlierAttempt(s, tripStatus),
  };
}
export type BoardStop = ReturnType<typeof toBoardStop>;

function toBoardTrip(t: BoardTripRow, stops: BoardStopRow[], stopCount: number, load: TripLoad | undefined, stopCap: number) {
  return {
    tripId: t.id,
    tripNumber: t.tripNumber,
    companyId: t.companyId,
    status: t.status,
    vehicle: {
      id: t.vehicle.id,
      regNumber: t.vehicle.regNumber,
      model: t.vehicle.model,
      payloadCapacity: toNumber(t.vehicle.payloadCapacity),
      currentOdometer: toNumber(t.vehicle.currentOdometer),
      currentYardId: t.vehicle.currentYardId,
    },
    driverId: t.driverId,
    routeName: t.routeName,
    collectorId: t.collectorId,
    stagingBay: yardOf(t.stagingBay),
    loadCheckedBy: t.loadCheckedBy,
    securityId: t.securityId,
    loadCheckedAt: iso(t.loadCheckedAt),
    releasedBy: t.releasedBy,
    releasedAt: iso(t.releasedAt),
    startOdometer: t.startOdometer === null ? null : toNumber(t.startOdometer),
    endOdometer: t.endOdometer === null ? null : toNumber(t.endOdometer),
    totalDistance: t.totalDistance === null ? null : toNumber(t.totalDistance),
    takenFromYard: yardOf(t.takenFromYard),
    recordedYard: yardOf(t.recordedYard),
    parkedAtYard: yardOf(t.parkedAtYard),
    yardMismatch: t.yardMismatch,
    startedAt: iso(t.startedAt),
    closedAt: iso(t.closedAt),
    createdAt: t.createdAt.toISOString(),
    // The live stops on it (liveStopCounts), and whether more than the stops below
    stopCount,
    stopsTruncated: stops.length > stopCap,
    // The load check, over the stops on the bay (PENDING, RECHECK) as GET /dispatch/trips/:id counts it, summed in SQL (tripLoadsSql)
    loadProgress: { loaded: load?.loaded ?? 0, total: load?.lines ?? 0 },
    recheckCount: load?.rechecks ?? 0,
    flaggedLines: load?.flagged ?? 0,
    // One more than the cap was read: the cap's stops are shown
    stops: stops.slice(0, stopCap).map((s) => toBoardStop(s, t.status)),
  };
}
export type BoardTrip = ReturnType<typeof toBoardTrip>;

/**
 * These trips (at most BOARD_TRIPS ids, from a keyset statement), in this order, with their live stops summarised: four
 * statements whatever the page (the trips by id, the stops of all of them with their lines counted, the live stop counts, the
 * load check's counts).
 */
export async function boardTrips(prisma: PrismaService, core: TripCoreService, ids: string[], stopCap: number): Promise<BoardTrip[]> {
  if (ids.length === 0) return [];
  const [found, stopRows, counts, loads] = await Promise.all([
    prisma.deliveryTrip.findMany({ where: { id: { in: inList(ids) } }, include: BOARD_INCLUDE, take: ids.length }),
    // One more than the cap of each trip: a trip with more is seen to be cut
    prisma.$queryRaw<BoardStopRow[]>(boardStopsSql(ids, stopCap + 1)),
    core.liveStopCounts(ids),
    prisma.$queryRaw<TripLoad[]>(tripLoadsSql(ids)),
  ]);
  const loadOf = new Map(loads.map((l) => [l.id, l]));
  const stopsOf = new Map<string, BoardStopRow[]>();
  for (const s of stopRows) stopsOf.set(s.tripId, [...(stopsOf.get(s.tripId) ?? []), s]);
  const byId = new Map(found.map((t) => [t.id, t]));
  // The keyset's order, not the id order findMany answers in
  return ids.flatMap((id) => {
    const t = byId.get(id);
    return t ? [toBoardTrip(t, stopsOf.get(id) ?? [], counts.get(id) ?? 0, loadOf.get(id), stopCap)] : [];
  });
}

/** Who the ids on each board trip are, for the screens: one look-up for the whole board (namesOf, a chunk at a time). */
export async function withPeople<T extends Pick<BoardTrip, 'driverId' | 'collectorId' | 'securityId' | 'loadCheckedBy' | 'releasedBy'>>(
  staff: { namesOf(ids: Array<string | null | undefined>): Promise<Map<string, string>> },
  trips: T[],
) {
  const names = await staff.namesOf(trips.flatMap((t) => [t.driverId, t.collectorId, t.securityId, t.loadCheckedBy, t.releasedBy]));
  const nameOf = (id: string | null) => (id ? (names.get(id) ?? null) : null);
  return trips.map((t) => ({
    ...t,
    driverName: nameOf(t.driverId),
    collectorName: nameOf(t.collectorId),
    securityName: nameOf(t.securityId),
    loadCheckedByName: nameOf(t.loadCheckedBy),
    releasedByName: nameOf(t.releasedBy),
  }));
}
