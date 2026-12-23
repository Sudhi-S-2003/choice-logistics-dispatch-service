import { Injectable, NotFoundException, ConflictException, UnprocessableEntityException } from '@nestjs/common';
import { Prisma, TripStatus, VehicleEventType, YardKind } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { OutboxService } from '../../infrastructure/messaging/outbox.service';
import {
  ACTIVE_TRIP_STATUSES,
  DEFAULT_COMPANY,
  DOCUMENT_SERIES,
  ERROR_CODES,
  KAFKA_EVENTS,
  KAFKA_TOPICS,
  LIVE_STOP_STATUSES,
  PRE_RELEASE_STATUSES,
} from '../../common/constants/business.constants';
import { inChunks, inList } from '../../common/utils/bounded';
import { calendarYear } from '../../common/utils/business-dates';
import { fromDbDate } from '../../common/utils/date.util';
import { toNumber } from '../../common/utils/money.util';
import { invoicedByEarlierAttempt, missingPapers, Paper } from './stop-papers.service';

type Tx = Prisma.TransactionClient;

export const TRIP_DETAIL_INCLUDE = {
  vehicle: true,
  stagingBay: true,
  takenFromYard: true,
  parkedAtYard: true,
  recordedYard: true,
  stops: {
    orderBy: { priority: 'asc' },
    // An item can be on an order twice, once a godown: the line id keeps the two in place when one is ticked
    include: { lines: { orderBy: [{ sku: 'asc' }, { orderLineId: 'asc' }] }, pod: { include: { collections: true } } },
  },
} satisfies Prisma.DeliveryTripInclude;

export type TripDetail = Prisma.DeliveryTripGetPayload<{ include: typeof TRIP_DETAIL_INCLUDE }>;
export type StopDetail = TripDetail['stops'][number];

/**
 * Shared trip plumbing: lookups, numbering, guarded status moves, vehicle history and events.
 */
@Injectable()
export class TripCoreService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
  ) {}

  /**
   * The stopCount of each of these trips, wherever a screen shows one (GET /dispatch/trips, GET /dispatch/override-options, GET
   * /driver/trips, and activeTrip on GET /fleet/board and GET /fleet/vehicles/:id/locations): the stops still on it. A stop
   * removed, moved or returned to the depot keeps its row for the history, and is not counted. Of the trips shown only: a
   * relation's _count would add up every trip there has been.
   */
  async liveStopCounts(tripIds: string[]): Promise<Map<string, number>> {
    const counts = await inChunks(tripIds, (run) =>
      this.prisma.tripStop.groupBy({
        by: ['tripId'],
        where: { tripId: { in: inList(run) }, status: { in: LIVE_STOP_STATUSES } },
        _count: { _all: true },
        orderBy: { tripId: 'asc' },
        take: run.length,
      }),
    );
    return new Map(counts.map((c) => [c.tripId, c._count._all]));
  }

  async findTripOrThrow(id: string, tx: Tx = this.prisma): Promise<TripDetail> {
    const trip = await tx.deliveryTrip.findUnique({ where: { id }, include: TRIP_DETAIL_INCLUDE });
    if (!trip) {
      throw new NotFoundException({ error: ERROR_CODES.TRIP_NOT_FOUND, message: `Trip ${id} does not exist` });
    }
    return trip;
  }

  /**
   * A trip on the caller's book. The other company's trip reads as not found, so ids can't be probed.
   */
  async findCompanyTripOrThrow(id: string, companyId: string): Promise<TripDetail> {
    const trip = await this.findTripOrThrow(id);
    if (trip.companyId !== companyId) {
      throw new NotFoundException({ error: ERROR_CODES.TRIP_NOT_FOUND, message: `Trip ${id} does not exist` });
    }
    return trip;
  }

  /**
   * A stop's status changed by this step, from the status it was read in (0.2.0 F13): a delivery, a move or a removal since wins
   * and this step is refused, never written over it.
   */
  async moveStopFrom(tx: Tx, stop: { id: string; status: string; orderNo: string }, data: Prisma.TripStopUpdateManyMutationInput) {
    const res = await tx.tripStop.updateMany({ where: { id: stop.id, status: stop.status as Prisma.EnumStopStatusFilter['equals'] }, data });
    if (res.count !== 1) {
      throw new ConflictException({
        error: ERROR_CODES.TRIP_INVALID_STATE,
        message: `${stop.orderNo} changed while this was being done (delivered, moved or taken off); reload and try again.`,
      });
    }
  }

  /**
   * One open stop per order across every trip (0.2.0 F16): the unique index trip_stops_one_open_per_order refuses a second, so a
   * write that put an order on a second truck at the same moment as another is answered ORDER_ALREADY_ON_TRIP, as the check
   * before it would have answered.
   */
  static isOrderOnAnotherTrip(err: unknown): boolean {
    if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') return false;
    const target = err.meta?.target;
    return String(target).includes('one_open_per_order') || (Array.isArray(target) && target.length === 1 && target[0] === 'orderId');
  }

  /** A trip whose release is minting its invoices takes no change to its stops (0.2.0 F10): 409 TRIP_RELEASING. */
  assertNotReleasing(trip: { tripNumber: string; releasingSince: Date | null }) {
    if (trip.releasingSince) {
      throw new ConflictException({
        error: ERROR_CODES.TRIP_RELEASING,
        message: `${trip.tripNumber} is being released: its invoices are being issued. Try again in a moment.`,
      });
    }
  }

  /**
   * The same inside a transaction that changes the trip or its stops, under the trip's row lock: a release that claimed the trip
   * first wins, and one that comes after waits for this transaction (the release's claim is an update of the same row). Every caller
   * changes a trip still at the gate, so the trip must still be there: one released since it was read (the release finished between
   * the read and this transaction) is refused 409 TRIP_INVALID_STATE, never changed as if it were loading (0.2.0 step 5-11b: a
   * revoke read before the release, applied after it, took the stop off a released truck; tried again, it brings it back to the depot).
   */
  async holdNotReleasing(tx: Tx, trip: { id: string; tripNumber: string }) {
    const held = await tx.deliveryTrip.updateMany({ where: { id: trip.id, releasingSince: null, status: { in: PRE_RELEASE_STATUSES } }, data: { updatedAt: new Date() } });
    if (held.count === 1) return;
    const now = await tx.deliveryTrip.findUnique({ where: { id: trip.id }, select: { releasingSince: true } });
    this.assertNotReleasing({ tripNumber: trip.tripNumber, releasingSince: now?.releasingSince ?? null });
    throw new ConflictException({ error: ERROR_CODES.TRIP_INVALID_STATE, message: `${trip.tripNumber} was released or changed meanwhile; reload it and try again.` });
  }

  /**
   * Room on a trip for one more stop (A6): 409 TRIP_FULL when it already carries `max` live stops (MAX_STOPS_PER_TRIP, the most a
   * trip is made with, and what the boards show of one). In a transaction the trip's row is locked first, so two stops added or
   * moved at once cannot both take its last place; without one it is the early check, before an invoice is minted.
   */
  async assertRoomForStop(trip: { id: string; tripNumber: string }, max: number, tx?: Tx) {
    if (tx) await tx.$queryRaw`SELECT id FROM delivery_trips WHERE id = ${trip.id}::uuid LIMIT 1 FOR NO KEY UPDATE`;
    const live = await (tx ?? this.prisma).tripStop.count({ where: { tripId: trip.id, status: { in: LIVE_STOP_STATUSES } }, orderBy: { tripId: 'asc' }, take: max });
    if (live >= max) {
      throw new ConflictException({
        error: ERROR_CODES.TRIP_FULL,
        message: `${trip.tripNumber} already has ${max} stops, the most one trip takes; put this order on another trip.`,
        details: { maxStops: max },
      });
    }
  }

  /** For a transaction's catch: the second open stop of an order becomes ORDER_ALREADY_ON_TRIP; anything else is rethrown. */
  static rethrowOrderOnAnotherTrip(err: unknown): never {
    if (TripCoreService.isOrderOnAnotherTrip(err)) {
      throw new ConflictException({
        error: ERROR_CODES.ORDER_ALREADY_ON_TRIP,
        message: 'One of these orders was put on another trip at the same moment; reload and choose again.',
      });
    }
    throw err;
  }

  assertStopInCompany(stop: { orderId: string; trip: { companyId: string } }, companyId: string) {
    if (stop.trip.companyId !== companyId) {
      throw new NotFoundException({ error: ERROR_CODES.STOP_NOT_FOUND, message: `Order ${stop.orderId} is not on any active trip` });
    }
  }

  /**
   * The live stop (on an active trip) currently carrying an order, if any.
   */
  findLiveStop(orderId: string, tx: Tx = this.prisma) {
    return tx.tripStop.findFirst({
      where: { orderId, status: { in: LIVE_STOP_STATUSES }, trip: { status: { in: ACTIVE_TRIP_STATUSES } } },
      include: { trip: { include: { vehicle: true } }, lines: true },
    });
  }

  async findLiveStopOrThrow(orderId: string, tx: Tx = this.prisma) {
    const stop = await this.findLiveStop(orderId, tx);
    if (!stop) {
      throw new NotFoundException({
        error: ERROR_CODES.STOP_NOT_FOUND,
        message: `Order ${orderId} is not on any active trip`,
      });
    }
    return stop;
  }

  assertTripStatus(trip: { tripNumber: string; status: TripStatus }, allowed: TripStatus[], code: string = ERROR_CODES.TRIP_INVALID_STATE) {
    if (!allowed.includes(trip.status)) {
      throw new ConflictException({
        error: code,
        message: `${trip.tripNumber} is ${trip.status}; expected ${allowed.join(' or ')}`,
        details: { tripNumber: trip.tripNumber, status: trip.status },
      });
    }
  }

  /** One entry of the activity log, in the transaction that makes the change. */
  audit(
    tx: Tx,
    entry: { action: string; detail: string; actorId: string; companyId?: string | null; tripId?: string | null; fromTripId?: string | null; orderId?: string | null; vehicleId?: string | null; yardId?: string | null; transferId?: string | null },
  ) {
    return tx.tripAuditLog.create({ data: entry });
  }

  /**
   * A vehicle and its driver are busy from assignment until the trip closes, in either book, and a vehicle also until its
   * transfer is received. Inside the transaction that assigns, behind locks, so two desks cannot both take the same truck.
   */
  async assertFree(tx: Tx, vehicle: { id: string; regNumber: string } | null, driver: { id: string; name: string } | null, exceptTripId?: string) {
    const except = exceptTripId ? { id: { not: exceptTripId } } : {};
    if (vehicle) {
      await tx.$queryRaw`SELECT id FROM vehicles WHERE id = ${vehicle.id}::uuid FOR UPDATE`;
      const onTrip = await tx.deliveryTrip.findFirst({ where: { vehicleId: vehicle.id, status: { in: ACTIVE_TRIP_STATUSES }, ...except }, select: { tripNumber: true } });
      if (onTrip) {
        throw new ConflictException({ error: ERROR_CODES.VEHICLE_BUSY, message: `${vehicle.regNumber} is already on an open trip (${onTrip.tripNumber}).` });
      }
      const transfer = await tx.vehicleTransfer.findFirst({ where: { vehicleId: vehicle.id, status: 'IN_TRANSIT' }, select: { challanNo: true } });
      if (transfer) {
        throw new ConflictException({ error: ERROR_CODES.VEHICLE_BUSY, message: `${vehicle.regNumber} is on transfer ${transfer.challanNo} until the other godown receives it.` });
      }
    }
    if (driver) {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${driver.id}))::text`;
      const busy = await tx.deliveryTrip.findFirst({ where: { driverId: driver.id, status: { in: ACTIVE_TRIP_STATUSES }, ...except }, select: { tripNumber: true } });
      if (busy) {
        throw new ConflictException({ error: ERROR_CODES.DRIVER_BUSY, message: `${driver.name} is already on an open trip (${busy.tripNumber}).` });
      }
    }
  }

  /**
   * The yard a vehicle is being parked at, or the bay a trip is being staged on, in use and held to the end of the transaction:
   * its removal, or a change of its kind, waits; one that came first is seen here (null).
   */
  async holdYard(tx: Tx, id: string, kind: YardKind): Promise<{ id: string; name: string } | null> {
    const [yard] = await tx.$queryRaw<{ id: string; name: string }[]>`SELECT id, name FROM yards WHERE id = ${id}::uuid AND active AND kind::text = ${kind} FOR SHARE`;
    return yard ?? null;
  }

  async holdParkingYard(tx: Tx, id: string) {
    const yard = await this.holdYard(tx, id, 'PARKING');
    if (!yard) throw new NotFoundException({ error: ERROR_CODES.YARD_NOT_FOUND, message: `Parking yard ${id} does not exist` });
    return yard;
  }

  /**
   * After a stop leaves an unreleased trip: the sign-off no longer stands, and a trip with nothing left on it is
   * cancelled, which frees its vehicle and driver.
   */
  async afterStopLeft(tx: Tx, tripId: string, actorId: string) {
    const trip = await tx.deliveryTrip.findUnique({ where: { id: tripId }, include: { vehicle: { select: { regNumber: true } } } });
    if (!trip || !PRE_RELEASE_STATUSES.includes(trip.status)) return;
    const left = await tx.tripStop.count({ where: { tripId, status: { in: ['PENDING', 'RECHECK'] } }, orderBy: { tripId: 'asc' }, take: 1 });
    if (left === 0) {
      await this.moveStatus(tx, trip, TripStatus.CANCELLED, { loadCheckedAt: null, loadCheckedBy: null, closedAt: new Date() });
      await this.audit(tx, {
        action: 'TRIP_CANCELLED',
        detail: `${trip.tripNumber} cancelled before release: no orders left on ${trip.vehicle.regNumber}`,
        actorId,
        companyId: trip.companyId,
        tripId,
      });
      await this.publish(tx, KAFKA_EVENTS.TRIP_CANCELLED, tripId, { tripId, tripNumber: trip.tripNumber, by: actorId });
    } else if (trip.status === TripStatus.LOAD_CHECKED) {
      await this.moveStatus(tx, trip, TripStatus.LOADING, { loadCheckedAt: null, loadCheckedBy: null });
    }
  }


  /**
   * Optimistic status move: the row must still be in `from`.
   */
  async moveStatus(tx: Tx, trip: { id: string; tripNumber: string; status: TripStatus }, to: TripStatus, data: Prisma.DeliveryTripUncheckedUpdateManyInput = {}) {
    const res = await tx.deliveryTrip.updateMany({ where: { id: trip.id, status: trip.status }, data: { ...data, status: to } });
    if (res.count !== 1) {
      throw new ConflictException({
        error: ERROR_CODES.TRIP_INVALID_STATE,
        message: `${trip.tripNumber} was modified concurrently; reload and retry`,
      });
    }
  }

  requireReason(reason: string | undefined | null): string {
    const value = reason?.trim();
    if (!value) {
      throw new UnprocessableEntityException({
        error: ERROR_CODES.OVERRIDE_REASON_REQUIRED,
        message: 'A reason is mandatory for on-road overrides',
      });
    }
    return value;
  }

  /**
   * TRIP-2026-0045, numbered per company within the calendar year; FS trips read TRIP-FS-2026-0001.
   */
  async nextTripNumber(tx: Tx, companyId: string): Promise<string> {
    const year = calendarYear();
    const value = await this.nextValue(tx, `${DOCUMENT_SERIES.TRIP}:${companyId}:${year}`);
    const prefix = companyId === DEFAULT_COMPANY ? DOCUMENT_SERIES.TRIP : `${DOCUMENT_SERIES.TRIP}-${companyId}`;
    return `${prefix}-${year}-${String(value).padStart(4, '0')}`;
  }

  private async nextValue(tx: Tx, key: string): Promise<number> {
    const seq = await tx.documentSequence.upsert({
      where: { key },
      create: { key, lastValue: 1 },
      update: { lastValue: { increment: 1 } },
    });
    return seq.lastValue;
  }

  recordVehicleEvent(
    tx: Tx,
    data: {
      vehicleId: string;
      eventType: VehicleEventType;
      byUserId: string;
      tripId?: string | null;
      fromYardId?: string | null;
      toYardId?: string | null;
      odometer?: Prisma.Decimal | number | null;
      reason?: string | null;
    },
  ) {
    return tx.vehicleHistory.create({ data });
  }

  /**
   * `key` is the trip id for every event, so one trip's events reach consumers in order
   * (a delivery can never overtake the release that created its bill).
   * Call inside the transaction that makes the change.
   */
  async publish(tx: Tx, eventType: string, key: string, payload: Record<string, unknown>) {
    await this.outbox.add(tx, {
      topic: KAFKA_TOPICS.LOGISTICS_TRIP_EVENTS,
      key,
      headers: { eventType },
      value: { eventType, ...payload, timestamp: new Date().toISOString() },
    });
  }

  /** One row of a dispatch trip list, with its stops from liveStopCounts. */
  toTripSummary(t: Prisma.DeliveryTripGetPayload<{ include: { vehicle: true } }>, stopCount: number) {
    return {
      tripId: t.id,
      tripNumber: t.tripNumber,
      companyId: t.companyId,
      status: t.status,
      vehicleId: t.vehicleId,
      vehicleReg: t.vehicle.regNumber,
      driverId: t.driverId,
      routeName: t.routeName,
      collectorId: t.collectorId,
      stopCount,
      loadCheckedAt: t.loadCheckedAt?.toISOString() ?? null,
      releasedAt: t.releasedAt?.toISOString() ?? null,
      startedAt: t.startedAt?.toISOString() ?? null,
      closedAt: t.closedAt?.toISOString() ?? null,
      createdAt: t.createdAt.toISOString(),
    };
  }

  toStopView(s: StopDetail, tripStatus = '') {
    const loaded = s.lines.filter((l) => l.loaded).length;
    return {
      stopId: s.id,
      orderId: s.orderId,
      orderNo: s.orderNo,
      priority: s.priority,
      status: s.status,
      deliveryStatus: s.pod?.podVerifiedAt ? 'POD_VERIFIED' : s.status,
      statusNote: s.statusNote,
      customer: {
        id: s.customerId,
        name: s.customerName,
        phone: s.customerPhone,
        callLink: s.customerPhone ? `tel:${s.customerPhone.replace(/[^\d+]/g, '')}` : null,
        address: s.customerAddress,
        gstin: s.customerGstin,
      },
      paymentMode: s.paymentMode,
      paymentTerms: s.paymentMode === 'CREDIT' ? 'CREDIT' : 'COD',
      grandTotal: toNumber(s.grandTotal),
      extraCharges: toNumber(s.extraCharges),
      collectable: toNumber(s.collectable),
      channel: s.channel,
      invoiceNo: s.invoiceNo,
      // The stop's invoiced state (0.2.0 piece 13), with invoiceNo; what the screens and the papers look-ups test, never the number
      invoicedAt: s.invoicedAt?.toISOString() ?? null,
      irn: (s.einvoice as { irn?: string } | null)?.irn ?? null,
      ewbNo: (s.ewayBill as { ewbNo?: string } | null)?.ewbNo ?? null,
      // What the stop still waits for before it may travel (INVOICE, IRN, EWAY_BILL); empty when it has its papers
      papersMissing: missingPapers(s) as Paper[],
      loadProgress: { loaded, total: s.lines.length },
      // Invoiced by a release of this trip that did not finish (0.2.0 step 5-11b): keeps its invoice, and is no returned order
      invoicedByEarlierAttempt: invoicedByEarlierAttempt(s, tripStatus),
      lines: s.lines.map((l) => ({
        lineId: l.orderLineId,
        sku: l.sku,
        itemName: l.itemName,
        uom: l.uom,
        qty: Number(l.qty.toFixed(3)),
        loaded: l.loaded,
        loadedBy: l.loadedBy,
        flagged: l.flagged,
        flagIssue: l.flagIssue,
        flagReason: l.flagReason,
      })),
      pod: s.pod
        ? {
            receiverName: s.pod.receiverName,
            podPhotoUrl: s.pod.podPhotoUrl,
            geo: s.pod.geo,
            notes: s.pod.notes,
            deliveredAt: s.pod.deliveredAt.toISOString(),
            podVerifiedAt: s.pod.podVerifiedAt?.toISOString() ?? null,
            collections: s.pod.collections.map((c) => ({
              mode: c.mode,
              amount: toNumber(c.amount),
              reference: c.reference,
              bankName: c.bankName,
              chequeDate: fromDbDate(c.chequeDate),
              photoUrl: c.photoUrl,
            })),
          }
        : null,
    };
  }

  toTripView(t: TripDetail) {
    const lines = t.stops.flatMap((s) => (s.status === 'PENDING' || s.status === 'RECHECK' ? s.lines : []));
    const loaded = lines.filter((l) => l.loaded).length;
    const collections = t.stops.flatMap((s) => (s.pod?.collections ?? []).map((c) => ({ c, s })));
    const sumOf = (mode: string) => collections.filter(({ c }) => c.mode === mode).reduce((acc, { c }) => acc.plus(c.amount), new Prisma.Decimal(0));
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
      stagingBay: t.stagingBay ? { id: t.stagingBay.id, name: t.stagingBay.name } : null,
      securityCheckStatus: t.loadCheckedAt
        ? `LOAD_CHECKED (${loaded}/${lines.length} lines loaded)`
        : `PENDING (${loaded}/${lines.length} lines loaded)`,
      loadCheckedBy: t.loadCheckedBy,
      securityId: t.securityId,
      loadCheckedAt: t.loadCheckedAt?.toISOString() ?? null,
      releasedBy: t.releasedBy,
      releasedAt: t.releasedAt?.toISOString() ?? null,
      startOdometer: t.startOdometer === null ? null : toNumber(t.startOdometer),
      endOdometer: t.endOdometer === null ? null : toNumber(t.endOdometer),
      totalDistance: t.totalDistance === null ? null : toNumber(t.totalDistance),
      takenFromYard: t.takenFromYard ? { id: t.takenFromYard.id, name: t.takenFromYard.name } : null,
      recordedYard: t.recordedYard ? { id: t.recordedYard.id, name: t.recordedYard.name } : null,
      yardMismatch: t.yardMismatch,
      parkedAtYard: t.parkedAtYard ? { id: t.parkedAtYard.id, name: t.parkedAtYard.name } : null,
      // Live as deliveries are made, not only at the close: UPI goes straight to the bank, cheques are never cash
      cashCollected: toNumber(sumOf('CASH')),
      chequeTotal: toNumber(sumOf('CHEQUE')),
      cheques: collections
        .filter(({ c }) => c.mode === 'CHEQUE')
        .map(({ c, s }) => ({
          orderId: s.orderId,
          invoiceNo: s.invoiceNo,
          customer: s.customerName,
          number: c.reference ?? '',
          bankName: c.bankName ?? '',
          chequeDate: fromDbDate(c.chequeDate) ?? '',
          amount: toNumber(c.amount),
          photoUrl: c.photoUrl ?? '',
        })),
      // Stops the supervisor took off this trip on the road: returned to the depot (movedTo null) or moved
      removedStops: t.stops
        .filter((s) => s.status === 'RETURNED_TO_DEPOT' || s.status === 'MOVED')
        .map((s) => ({
          orderId: s.orderId,
          orderNo: s.orderNo,
          invoiceNo: s.invoiceNo,
          customer: s.customerName,
          movedTo: s.status === 'MOVED' ? s.movedToTrip : null,
          detail: s.statusNote,
          at: s.updatedAt.toISOString(),
        })),
      collected: {
        cash: t.cashCollected === null ? null : toNumber(t.cashCollected),
        upi: t.upiCollected === null ? null : toNumber(t.upiCollected),
        cheque: t.chequeCollected === null ? null : toNumber(t.chequeCollected),
      },
      stops: t.stops.map((s) => this.toStopView(s, t.status)),
      startedAt: t.startedAt?.toISOString() ?? null,
      closedAt: t.closedAt?.toISOString() ?? null,
      createdAt: t.createdAt.toISOString(),
    };
  }
}
