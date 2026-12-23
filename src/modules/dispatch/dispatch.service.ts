import { BadRequestException, Injectable, NotFoundException, ConflictException, ForbiddenException, Logger, UnprocessableEntityException } from '@nestjs/common';
import { Prisma, TripStatus, Vehicle, VehicleStatus } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { DispatchOrder, OrderPageFilter, orderPosition, OrderReaderService } from '../../infrastructure/readers/order-reader.service';
import { StaffMember, StaffReaderService, shortName } from '../../infrastructure/readers/staff-reader.service';
import { ComplianceReaderService, LiveOrderDocument } from '../../infrastructure/readers/compliance-reader.service';
import { openTripCountSql, openTripPageSql, openTripsSql, transfersInTransitSql } from '../trips/open-trips';
import { TripCoreService, TripDetail } from '../trips/trip-core.service';
import { BOARD_TRIPS, BoardTrip, boardTrips, withPeople } from '../trips/trip-board';
import { DutyMoveGuardService } from '../trips/duty-move-guard.service';
import { RequestUser } from '../../common/decorators/current-user.decorator';
import { MoveTripDutyDto } from '../security/dto/security.dto';
import { StopAssemblerService } from '../trips/stop-assembler.service';
import { invoicedFigures, InvoiceMintingService, MintedInvoice } from '../trips/invoice-minting.service';
import { invoicedByEarlierAttempt, Paper, StopPapersService } from '../trips/stop-papers.service';
import {
  CreateTripDto,
  ListTripsQueryDto,
  MAX_STOPS_PER_TRIP,
  TripBoardQueryDto,
  OverrideOptionsQueryDto,
  ListStagingQueryDto,
  ResequenceTripDto,
  AddStopDto,
  RemoveStopDto,
  MoveStopDto,
} from './dto/dispatch.dto';
import {
  ACTIVE_TRIP_STATUSES,
  ASSIGNABLE_ORDER_STATUSES,
  BEFORE_START_STATUSES,
  ERROR_CODES,
  KAFKA_EVENTS,
  LIVE_STOP_STATUSES,
  PRE_RELEASE_STATUSES,
  COLLECTOR_PERMISSION,
  COUNTER_PERMISSION,
} from '../../common/constants/business.constants';
import { PERMISSIONS } from '../../common/constants/permissions.constant';
import { toNumber } from '../../common/utils/money.util';
import { boundedList } from '../../common/dto/bounded-list';
import { compositeKeyset, CursorPaginationQueryDto, isInstant } from '../../common/dto/cursor-query.dto';
import { dateRange, searchAcross } from '../../common/dto/list-query';
import { inChunks, inList } from '../../common/utils/bounded';
import { countOf } from '../../common/utils/plural.util';
import { invoiceText } from '../../common/utils/invoice-number.util';
import { readPapersInForce } from '../fleet/vehicle-papers';

// Vehicles, open trips and vehicles in transit offered by the assign dialog
const FLEET_LIMIT = 500;
// The stops of one trip: MAX_STOPS_PER_TRIP at once, and those added to it on the road
const MAX_STOPS_ON_TRIP = MAX_STOPS_PER_TRIP * 10;
// The trips one order was put on, the newest of them (orderId filter)
const MAX_ORDER_TRIPS = 100;

export interface Actor {
  id: string;
  role: string;
}

/** Who drives (0.2.0 D2-31b): trip:drive, by name. The supervisor's wildcard does not make a driver, nor does the run sheet a helper sees. */
const isDriver = (p: StaffMember) => p.isActive && p.permissions.includes(PERMISSIONS.DRIVE);
const holdsOrWildcard = (p: StaffMember, code: string) => p.permissions.includes(code) || p.permissions.includes('*') || p.permissions.includes('*.*');

/** A stop's e-Way Bill on the screens (withEwayBill): needed, its status, and for an issued bill its id, validity and expiry. */
export interface EwayBillState {
  ewayBillNeeded: boolean | null;
  ewayStatus: string | null;
  ewayBillId: string | null;
  ewayValidUpto: string | null;
  // The end of its extend window (validUpto + EWB_EXTEND_WINDOW_HOURS_AFTER, compliance's view); Extend is offered until then
  ewayExtendableUntil: string | null;
  // EXPIRED, or ACTIVE past validUpto (the expiry sweep runs on a timer): release refuses it (409 EWAY_BILL_EXPIRED_ON_STOP)
  ewayExpired: boolean | null;
}

/** Nothing known of a stop's e-Way Bill (the compliance reader off, unreachable, or no standing invoice). */
export const NO_EWAY_STATE: EwayBillState = { ewayBillNeeded: null, ewayStatus: null, ewayBillId: null, ewayValidUpto: null, ewayExtendableUntil: null, ewayExpired: null };

/** An invoiced stop's bill as compliance's view holds it (0.2.0 step 5-11b): the same rule as the release check (kept-bills.ts). */
export function ewayBillState(held: LiveOrderDocument, now: Date = new Date()): EwayBillState {
  const valid = held.ewayValidUpto ? new Date(held.ewayValidUpto) : null;
  const expired = held.ewayStatus === 'EXPIRED' || (held.ewayStatus === 'ACTIVE' && !!valid && valid.getTime() < now.getTime());
  return {
    ewayBillNeeded: held.ewayStatus !== null,
    ewayStatus: held.ewayStatus,
    ewayBillId: held.ewayBillId ?? null,
    ewayValidUpto: valid?.toISOString() ?? null,
    ewayExtendableUntil: held.ewayExtendableUntil ? new Date(held.ewayExtendableUntil).toISOString() : null,
    ewayExpired: held.ewayStatus === null ? null : expired,
  };
}

@Injectable()
export class DispatchService {
  private readonly logger = new Logger(DispatchService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: OrderReaderService,
    private readonly staff: StaffReaderService,
    private readonly core: TripCoreService,
    private readonly assembler: StopAssemblerService,
    private readonly minting: InvoiceMintingService,
    private readonly dutyMoves: DutyMoveGuardService,
    private readonly complianceView: ComplianceReaderService,
    private readonly papers: StopPapersService,
  ) {}

  // ---------------------------------------------------------------------------
  // Staging queues
  // ---------------------------------------------------------------------------

  /** Verified delivery orders not yet on a truck, and invoiced orders returned to the depot. */
  async getStaging(companyId: string, query: ListStagingQueryDto) {
    return this.orderPage(companyId, ASSIGNABLE_ORDER_STATUSES, true, { ...this.orderFilter(query), unassignedOnly: true }, query);
  }

  async getCounterPickups(companyId: string, query: ListStagingQueryDto) {
    return this.orderPage(companyId, ['VERIFIED', 'LOAD_CHECKED'], false, this.orderFilter(query), query);
  }

  /** A page of order-sales' orders, by number or by cursor on the list's whole order (priority, wanted by, the sort, id). */
  private async orderPage(companyId: string, statuses: string[], deliveryRequired: boolean, filter: OrderPageFilter, query: CursorPaginationQueryDto) {
    const ks = compositeKeyset(query, filter.sortBy, filter.sortOrder, 3);
    const found = await this.orders.pageOrders(companyId, statuses, deliveryRequired, filter, ks.position, ks.take, ks.skip);
    return ks.respond(found.map((o) => ({ id: o.orderId, values: orderPosition(o, filter.sortBy) })), await this.annotate(found.slice(0, query.limit)), (take) =>
      this.orders.countOrders(companyId, statuses, deliveryRequired, filter, take),
    );
  }

  // ---------------------------------------------------------------------------
  // Trips
  // ---------------------------------------------------------------------------

  async listTrips(companyId: string, query: ListTripsQueryDto) {
    const where = this.tripWhere(companyId, query);
    if (query.orderId) {
      // Its trips first, by trip_stops (orderId, status): a handful, where a walk of the trips in date order would read them all
      const stops = await this.prisma.tripStop.findMany({ where: { orderId: query.orderId }, orderBy: { id: 'desc' }, select: { tripId: true }, take: MAX_ORDER_TRIPS });
      where.id = { in: inList(stops.map((s) => s.tripId)) };
    }

    // By cursor or to a fixed depth on (createdAt, id), each filter on its own index; several statuses one range each
    const { rows: trips, pagination, nextCursor } = await boundedList(
      query,
      { sortBy: query.sortBy, sortOrder: query.sortOrder, date: true },
      where,
      (args) => this.prisma.deliveryTrip.findMany({ ...args, include: { vehicle: true } }),
      (args) => this.prisma.deliveryTrip.count(args),
      { each: (query.status ?? []).map((status) => ({ status: status as TripStatus })), keys: (args) => this.prisma.deliveryTrip.findMany({ ...args, select: { id: true, createdAt: true } }) },
    );
    const [names, stops] = await Promise.all([this.staff.namesOf(trips.flatMap((t) => [t.driverId, t.collectorId])), this.core.liveStopCounts(trips.map((t) => t.id))]);
    const items = trips.map((t) => ({
      ...this.core.toTripSummary(t, stops.get(t.id) ?? 0),
      driverName: names.get(t.driverId) ?? null,
      collectorName: t.collectorId ? (names.get(t.collectorId) ?? null) : null,
    }));
    return { items, pagination, nextCursor };
  }

  async getTrip(id: string, companyId: string) {
    const view = this.core.toTripView(await this.core.findCompanyTripOrThrow(id, companyId));
    // Until the release a line says which godown it was picked in: the load check tells two lines of one item apart by it
    const loading = (PRE_RELEASE_STATUSES as string[]).includes(view.status);
    const [documented, eway, godowns] = await Promise.all([
      this.withDocuments(view.stops),
      this.withEwayBill(companyId, view.stops),
      loading ? this.orders.godownsOf(view.stops.map((s) => s.orderId)) : null,
    ]);
    const stops = documented.map((s, i) => {
      const { ewayBillNeeded, ewayStatus, ewayBillId, ewayValidUpto, ewayExtendableUntil, ewayExpired } = eway[i];
      const lines = godowns ? s.lines.map((l) => ({ ...l, godownId: godowns.get(l.lineId) ?? null })) : s.lines;
      return { ...s, lines, ewayBillNeeded, ewayStatus, ewayBillId, ewayValidUpto, ewayExtendableUntil, ewayExpired };
    });
    return this.withNames({ ...view, stops });
  }

  /**
   * The dispatch board (A6, 5 Dec 2026): the book's open trips, newest first (delivery_trips_open_idx), BOARD_TRIPS at most with
   * truncated past it, and the last `closed` closed ones, each with its live stops summarised, their papers and the people's names,
   * in one answer, where the screen read every trip whole one by one. The full trip stays GET /dispatch/trips/:id.
   */
  async board(companyId: string, query: TripBoardQueryDto) {
    const [openKeys, closedKeys] = await Promise.all([
      this.prisma.$queryRaw<{ id: string }[]>(openTripPageSql(companyId, {}, null, BOARD_TRIPS + 1, 0)),
      query.closed > 0
        ? this.prisma.deliveryTrip.findMany({ where: { companyId, status: TripStatus.TRIP_CLOSED }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true }, take: query.closed })
        : Promise.resolve([] as { id: string }[]),
    ]);
    const ids = [...openKeys.slice(0, BOARD_TRIPS), ...closedKeys].map((k) => k.id);
    const trips = await boardTrips(this.prisma, this.core, ids, MAX_STOPS_PER_TRIP);
    return { items: await withPeople(this.staff, await this.withBoardPapers(companyId, trips)), truncated: openKeys.length > BOARD_TRIPS };
  }

  /** The board's stops with their papers (withDocuments and withEwayBill, MAX_IN stops a statement), each back on its trip. */
  private async withBoardPapers(companyId: string, trips: BoardTrip[]) {
    const documented = await inChunks(trips.flatMap((t) => t.stops), (run) => this.withDocuments(run));
    const papered = await inChunks(documented, (run) => this.withEwayBill(companyId, run));
    const byStop = new Map(papered.map((s) => [s.stopId, s]));
    return trips.map((t) => ({ ...t, stops: t.stops.map((s) => byStop.get(s.stopId) ?? { ...s, ...NO_EWAY_STATE }) }));
  }

  /**
   * Each invoiced stop's invoice number, IRN and e-Way Bill number. The stop keeps what its release received; what came later reaches
   * the order instead (order-sales stamps compliance's document_minted: Tally's number from 0.2.0 step 4-2, an IRN or e-Way Bill the
   * retry worker obtained), so a stop still without one reads the order's through v_dispatch_orders, for the same invoice only (one
   * invoice per order: a stop with no number takes the order's). The stop itself is stamped at the trip start and the delivery
   * (StopPapersService.stamp). Null when neither has one.
   */
  async withDocuments<S extends { orderId: string; invoiceNo: string | null; invoicedAt: string | null; irn: string | null; ewbNo: string | null; papersMissing: Paper[] }>(stops: S[]): Promise<S[]> {
    // Invoiced is the stop's state (invoicedAt, 0.2.0 piece 13); the order's documents count for the same invoice number only
    const lacking = stops.filter((s) => s.invoicedAt && (!s.invoiceNo || !s.irn || !s.ewbNo));
    if (lacking.length === 0) return stops;
    const documents = await this.orders.documentsOf(lacking.map((s) => s.orderId));
    return stops.map((s) => {
      const held = documents.get(s.orderId);
      if (!s.invoicedAt || !held || (s.invoiceNo && held.invoiceNo !== s.invoiceNo)) return s;
      const invoiceNo = s.invoiceNo ?? held.invoiceNo;
      const irn = s.irn ?? held.irn;
      const ewbNo = s.ewbNo ?? held.ewbNo;
      return { ...s, invoiceNo, irn, ewbNo, papersMissing: s.papersMissing.filter((p) => !(p === 'INVOICE' && invoiceNo) && !(p === 'IRN' && irn) && !(p === 'EWAY_BILL' && ewbNo)) };
    });
  }

  /**
   * Whether each stop's invoice needs an e-Way Bill, by compliance's rule (documents.service.ts commit()), and the bill's
   * status. A stop with its invoice (released, or returned to the depot keeping it) reads v_live_order_documents for that
   * invoice (or the order's standing one while the stop's number is pending from Tally): no e-Way Bill row means none is needed. A stop not yet invoiced is needed when its invoice's value, freight
   * included, will be above the book's v_system_settings eway_threshold, with no status yet. Every trip stop is a delivery order, and a release never
   * brings a number in from Tally, so neither of compliance's exceptions applies here. Null when the compliance reader is
   * off (COMPLIANCE_READ_DATABASE_URL unset), unreachable, or holds no standing invoice of that number. An invoiced stop's bill
   * also gives its id, validity and extend window, and whether it has expired (0.2.0 step 5-11b: the board's "e-Way Bill expired"
   * badge and its Extend, ewayBillState).
   */
  async withEwayBill<S extends { orderId: string; invoiceNo: string | null; invoicedAt: string | null; grandTotal: number; extraCharges: number }>(
    companyId: string,
    stops: S[],
  ): Promise<Array<S & EwayBillState>> {
    const notKnown = NO_EWAY_STATE;
    if (!this.complianceView.enabled || stops.length === 0) return stops.map((s) => ({ ...s, ...notKnown }));
    const [threshold, documents] = await Promise.all([
      stops.some((s) => !s.invoicedAt) ? this.complianceView.ewayThreshold(companyId) : Promise.resolve(null),
      this.complianceView.liveDocuments(companyId, stops.filter((s) => s.invoicedAt).map((s) => s.orderId)),
    ]);
    return stops.map((s) => {
      // Invoiced (invoicedAt, 0.2.0 piece 13): the standing document of that number; not yet: by the threshold
      if (s.invoicedAt) {
        const held = documents.get(s.orderId);
        // A stop whose number is still pending from Tally (0.2.0 step 4-2) has the order's one standing document
        if (!held || (s.invoiceNo && held.docNo !== s.invoiceNo)) return { ...s, ...notKnown };
        return { ...s, ...ewayBillState(held) };
      }
      if (!threshold) return { ...s, ...notKnown };
      return { ...s, ...notKnown, ewayBillNeeded: new Prisma.Decimal(s.grandTotal).plus(s.extraCharges).greaterThan(threshold) };
    });
  }

  /** Who the ids on a trip are, for the screens. */
  async withNames<T extends { driverId: string; collectorId: string | null; securityId: string | null; loadCheckedBy: string | null; releasedBy: string | null }>(view: T) {
    const names = await this.staff.namesOf([view.driverId, view.collectorId, view.securityId, view.loadCheckedBy, view.releasedBy]);
    const nameOf = (id: string | null) => (id ? (names.get(id) ?? null) : null);
    return {
      ...view,
      driverName: nameOf(view.driverId),
      collectorName: nameOf(view.collectorId),
      securityName: nameOf(view.securityId),
      loadCheckedByName: nameOf(view.loadCheckedBy),
      releasedByName: nameOf(view.releasedBy),
    };
  }

  /**
   * What the assign dialog offers: vehicles, drivers with any open trip, and who can collect a trip's cash. Each list holds
   * FLEET_LIMIT at most; one more is read, and `truncated` says when any is cut (Q25), never cut silently. Drivers and collectors
   * are filtered by their permissions in SQL (StaffReaderService.activeHolding), not from a list of everyone.
   */
  async fleet() {
    const [vehicleRows, driverRows, collectorRows, tripRows, transferRows] = await Promise.all([
      // Vehicles in service only: a retired one cannot take a trip
      this.prisma.vehicle.findMany({ where: { active: true }, include: { currentYard: true }, orderBy: [{ regNumber: 'asc' }, { id: 'asc' }], take: FLEET_LIMIT + 1 }),
      // A driver holds trip:drive by name: the supervisor's wildcard does not make one, nor a helper's run sheet
      this.staff.activeHolding({ all: [PERMISSIONS.DRIVE] }, FLEET_LIMIT + 1),
      // Whoever may collect (the permission, or the wildcard), but not the billing counter itself, which is "no collector"
      this.staff.activeHolding({ any: [COLLECTOR_PERMISSION, '*', '*.*'], none: [COUNTER_PERMISSION] }, FLEET_LIMIT + 1),
      // Open trips and vehicles in transit: bounded by the fleet, capped as the vehicles are, each on its partial index
      this.prisma.$queryRaw<{ id: string; tripNumber: string; status: TripStatus; vehicleId: string; driverId: string }[]>(openTripsSql(FLEET_LIMIT + 1)),
      this.prisma.$queryRaw<{ id: string; challanNo: string; vehicleId: string }[]>(transfersInTransitSql(FLEET_LIMIT + 1)),
    ]);
    const truncated = [vehicleRows, driverRows, collectorRows, tripRows, transferRows].some((rows) => rows.length > FLEET_LIMIT);
    if (truncated) this.logger.warn(`The assign dialog is cut: more than ${FLEET_LIMIT} vehicles, drivers, collectors, open trips or transfers`);
    const [vehicles, drivers, collectors, activeTrips, transfers] = [vehicleRows, driverRows, collectorRows, tripRows, transferRows].map((rows) => rows.slice(0, FLEET_LIMIT)) as [
      typeof vehicleRows,
      typeof driverRows,
      typeof collectorRows,
      typeof tripRows,
      typeof transferRows,
    ];
    // One open trip a vehicle and a driver at most (the open-trip guards), one transfer a vehicle: looked up, not searched
    const tripOfVehicle = new Map(activeTrips.map((t) => [t.vehicleId, t]));
    const tripOfDriver = new Map(activeTrips.map((t) => [t.driverId, t]));
    const transferOf = new Map(transfers.map((t) => [t.vehicleId, t]));
    const tripSummary = (t: (typeof activeTrips)[number] | undefined) => (t ? { tripId: t.id, tripNumber: t.tripNumber, status: t.status } : null);
    // Papers that have run out (insurance, fitness, permit...): the assign dialog warns before the vehicle goes out
    const papers = await readPapersInForce(this.prisma, vehicles.map((v) => v.id));
    return {
      truncated,
      vehicles: vehicles.map((v) => {
        const transfer = transferOf.get(v.id);
        return {
          expiredPapers: (papers.get(v.id) ?? []).filter((p) => p.expired).map((p) => ({ kind: p.kind, validUntil: p.validUntil })),
          id: v.id,
          regNumber: v.regNumber,
          model: v.model,
          payloadCapacity: toNumber(v.payloadCapacity),
          currentOdometer: toNumber(v.currentOdometer),
          status: v.status,
          currentYardId: v.currentYardId,
          yardName: v.currentYard?.name ?? null,
          activeTrip: tripSummary(tripOfVehicle.get(v.id)),
          activeTransfer: transfer ? { transferId: transfer.id, challanNo: transfer.challanNo } : null,
        };
      }),
      drivers: drivers.map((d) => ({ id: d.id, name: d.name, activeTrip: tripSummary(tripOfDriver.get(d.id)) })),
      // Permissions only, never role names. The fleet serves both books, so each carries its books and creating a trip checks
      // the trip's one
      collectors: collectors.map((p) => ({ id: p.id, name: p.name, companies: p.companies })),
    };
  }

  /**
   * Step 1 (Staging): consolidates verified orders onto a vehicle and driver. No invoices yet. A vehicle and its driver
   * are busy from here until the trip closes.
   */
  async createTrip(actor: Actor, companyId: string, dto: CreateTripDto) {
    const routeName = dto.routeName.trim();
    if (!routeName) throw new UnprocessableEntityException({ error: ERROR_CODES.ROUTE_NAME_REQUIRED, message: 'Enter a route name' });
    this.assertUniqueStops(dto.stops.map((s) => s.orderId));
    this.assertUniquePriorities(dto.stops.map((s) => s.priority));

    const vehicle = await this.prisma.vehicle.findUnique({ where: { id: dto.vehicleId } });
    if (!vehicle) {
      throw new NotFoundException({ error: ERROR_CODES.VEHICLE_NOT_FOUND, message: `Vehicle ${dto.vehicleId} does not exist` });
    }
    if (!vehicle.active) {
      throw new ConflictException({ error: ERROR_CODES.VEHICLE_RETIRED, message: `${vehicle.regNumber} is retired` });
    }
    if (vehicle.status === VehicleStatus.MAINTENANCE) {
      throw new ConflictException({ error: ERROR_CODES.VEHICLE_UNAVAILABLE, message: `${vehicle.regNumber} is under maintenance` });
    }
    const collectorId = dto.collectorId || null;
    const people = await this.staff.findPeople([dto.driverId, ...(collectorId ? [collectorId] : [])]);
    const driver = people.get(dto.driverId);
    if (!driver || !isDriver(driver)) {
      throw new NotFoundException({ error: ERROR_CODES.DRIVER_NOT_FOUND, message: `Driver ${dto.driverId} does not exist` });
    }
    this.assertCollector(collectorId, collectorId ? people.get(collectorId) : undefined, driver, companyId);

    const stops = await this.assembler.assemble(companyId, dto.stops);
    const driverName = shortName(driver.name);
    const collectorName = collectorId ? shortName(people.get(collectorId)!.name) : null;

    const trip = await this.prisma.$transaction(async (tx) => {
      if (dto.stagingBayId && !(await this.core.holdYard(tx, dto.stagingBayId, 'STAGING_BAY'))) {
        throw new NotFoundException({ error: ERROR_CODES.YARD_NOT_FOUND, message: `Staging bay ${dto.stagingBayId} does not exist` });
      }
      await this.core.assertFree(tx, vehicle, { id: driver.id, name: driverName });
      const tripNumber = await this.core.nextTripNumber(tx, companyId);
      const created = await tx.deliveryTrip.create({
        data: {
          tripNumber,
          companyId,
          vehicleId: vehicle.id,
          driverId: dto.driverId,
          routeName,
          collectorId,
          stagingBayId: dto.stagingBayId ?? null,
          assignedBy: actor.id,
          stops: { create: stops.map((s) => s.data) },
        },
      });
      await this.core.recordVehicleEvent(tx, {
        vehicleId: vehicle.id,
        eventType: 'TRIP_ASSIGNED',
        tripId: created.id,
        byUserId: actor.id,
        reason: routeName,
      });
      const detail = await this.core.findTripOrThrow(created.id, tx);
      for (const s of detail.stops) {
        await this.core.audit(tx, {
          action: 'ASSIGNED_FOR_LOADING',
          detail: `${tripNumber} stop ${s.priority} on ${vehicle.regNumber}; waiting for the security load check${s.invoicedAt ? ` (already invoiced as ${invoiceText(s.invoiceNo)}; the e-Way Bill Part B is updated at release)` : ''}`,
          actorId: actor.id,
          companyId,
          tripId: created.id,
          orderId: s.orderId,
        });
      }
      // Trip-level entry after the per-order ones, so the newest-first log leads with it
      await this.core.audit(tx, {
        action: 'TRIP_ASSIGNED',
        detail: `${tripNumber} (${routeName}) on ${vehicle.regNumber} with ${driverName}; ${countOf(detail.stops.length, 'stop')} loading: ${detail.stops.map((s) => s.orderNo).join(', ')}; cash to ${collectorName ? `${collectorName} (collector)` : 'the billing counter'}`,
        actorId: actor.id,
        companyId,
        tripId: created.id,
      });
      await this.publishAssigned(tx, detail, detail.stops.map((s) => s.orderId), actor.id);
      return detail;
    }).catch(TripCoreService.rethrowOrderOnAnotherTrip);

    const view = this.core.toTripView(trip);
    return {
      tripId: trip.id,
      tripNumber: trip.tripNumber,
      vehicleReg: trip.vehicle.regNumber,
      driverId: trip.driverId,
      status: trip.status,
      orderCount: trip.stops.length,
      stops: trip.stops.map((s) => ({ orderId: s.orderId, orderNo: s.orderNo, priority: s.priority })),
      securityCheckStatus: view.securityCheckStatus,
      createdAt: trip.createdAt.toISOString(),
    };
  }

  /** C2: the collector receives the driver's cash and hands it to billing; billing itself is the counter (no collector). */
  private assertCollector(collectorId: string | null, collector: StaffMember | undefined, driver: StaffMember, companyId: string) {
    if (!collectorId) return;
    if (!collector || !collector.isActive) {
      throw new NotFoundException({ error: ERROR_CODES.COLLECTOR_NOT_FOUND, message: `Collector ${collectorId} does not exist` });
    }
    if (collector.id === driver.id) {
      throw new UnprocessableEntityException({ error: ERROR_CODES.COLLECTOR_IS_DRIVER, message: 'The driver cannot collect their own cash; choose someone else or the billing counter.' });
    }
    // The counter first: its own cash is "Billing counter", whatever else the person may do
    if (collector.permissions.includes(COUNTER_PERMISSION)) {
      throw new UnprocessableEntityException({ error: ERROR_CODES.COLLECTOR_IS_BILLING, message: `${shortName(collector.name)} is billing: choose "Billing counter" for cash that comes straight to the counter.` });
    }
    // And works in this trip's book: someone without it could be named but could not hand the cash in there
    if (!holdsOrWildcard(collector, COLLECTOR_PERMISSION) || !collector.companies.includes(companyId)) {
      throw new UnprocessableEntityException({ error: ERROR_CODES.COLLECTOR_NOT_ALLOWED, message: `${shortName(collector.name)} may not collect driver cash in this book; choose someone who may, or the billing counter.` });
    }
  }

  /**
   * Moves a trip's driver when auth-staff-service closes a handover: only for an open request, by its receiver or the
   * supervisor, only before the trip starts and only to a free driver. Idempotent on the trip and the receiver, and only
   * from the driver named, so a late retry changes nothing.
   */
  async moveDriver(user: RequestUser, tripId: string, companyId: string, dto: MoveTripDutyDto) {
    const trip = await this.core.findCompanyTripOrThrow(tripId, companyId);
    await this.dutyMoves.assertBackedByHandover(user, 'TRIP', trip.id, companyId, dto);
    if (trip.driverId === dto.toUserId) return { tripId: trip.id, tripNumber: trip.tripNumber, driverId: dto.toUserId };
    this.core.assertTripStatus(trip, BEFORE_START_STATUSES, ERROR_CODES.TRIP_STARTED);
    await this.prisma.$transaction(async (tx) => {
      await this.core.assertFree(tx, null, { id: dto.toUserId, name: 'That driver' }, trip.id);
      const moved = await tx.deliveryTrip.updateMany({
        where: { id: trip.id, status: { in: BEFORE_START_STATUSES }, driverId: dto.fromUserId },
        data: { driverId: dto.toUserId },
      });
      if (moved.count !== 1) {
        throw new ConflictException({ error: ERROR_CODES.DUTY_HOLDER_CHANGED, message: `${trip.tripNumber} is no longer with the driver handing it over` });
      }
      await this.core.publish(tx, KAFKA_EVENTS.TRIP_DUTY_MOVED, trip.id, {
        tripId: trip.id,
        duty: 'TRIP',
        fromUserId: dto.fromUserId,
        toUserId: dto.toUserId,
        handoverId: dto.handoverId,
        by: user.id,
      });
      // The only path that changes a trip's driver after assignment: the orders on it now ride with the new driver
      const live = await tx.tripStop.findMany({
        where: { tripId: trip.id, status: { in: LIVE_STOP_STATUSES } },
        select: { orderId: true },
        orderBy: [{ priority: 'asc' }, { id: 'asc' }],
        take: MAX_STOPS_ON_TRIP,
      });
      await this.core.publish(tx, KAFKA_EVENTS.TRIP_DRIVER_CHANGED, trip.id, {
        tripId: trip.id,
        driverId: dto.toUserId,
        orderIds: live.map((s) => s.orderId),
      });
    });
    return { tripId: trip.id, tripNumber: trip.tripNumber, driverId: dto.toUserId };
  }

  /**
   * Step 3 (One-click release): only a load-checked trip. Mints invoice / IRN / e-Way Bill per stop, in stop order, and
   * frees the driver to depart. An order returned to the depot keeps its documents: only Part B follows the goods. Every order
   * still to invoice is checked first (no expired stock), and every order invoiced already for its e-Way Bill (409
   * EWAY_BILL_EXPIRED_ON_STOP when it has expired, 0.2.0 step 5-11b), in one call before the claim, so a refusal leaves no
   * number behind and the trip open to changes.
   */
  async releaseTrip(actor: Actor, token: string, tripId: string, companyId: string) {
    const trip = await this.core.findCompanyTripOrThrow(tripId, companyId);
    if (trip.status === TripStatus.LOADING) {
      throw new ConflictException({ error: ERROR_CODES.TRIP_NOT_LOAD_CHECKED, message: `${trip.tripNumber} has not been load-checked by security yet.` });
    }
    if (trip.status !== TripStatus.LOAD_CHECKED) {
      throw new ConflictException({ error: ERROR_CODES.TRIP_INVALID_STATE, message: `${trip.tripNumber} is already released.` });
    }

    const liveStops = trip.stops.filter((s) => s.status === 'PENDING');
    const held = trip.stops.filter((s) => s.status === 'RECHECK');
    if (liveStops.length === 0 || held.length > 0) {
      throw new ConflictException({
        error: ERROR_CODES.TRIP_NOT_LOAD_CHECKED,
        message: `${held.map((s) => s.orderNo).join(', ') || 'The trip'} still need${held.length === 1 ? 's' : ''} the security load check.`,
      });
    }

    // Not invoiced yet (invoicedAt, the state, 0.2.0 piece 13): a stop invoiced before (returned to the depot) keeps its documents
    const toInvoice = liveStops.filter((s) => !s.invoicedAt);
    const [fresh] = await Promise.all([this.assembler.freshTotals(toInvoice), this.minting.assertReleasable(token, trip.companyId, liveStops)]);
    const priced = liveStops.map((s) => ({ ...s, ...fresh.get(s.orderId) }));

    // The trip is releasing before the first number is asked for (0.2.0 F10): from here no stop changes and no revoke is taken
    // (order-sales reads `releasing`; this service retries an event meanwhile), so no invoice is issued for an order that then
    // leaves the truck. One left releasing by a release that stopped part-way is taken up again here: minting is idempotent
    if (!trip.releasingSince) {
      const claimed = await this.prisma.deliveryTrip.updateMany({ where: { id: trip.id, status: TripStatus.LOAD_CHECKED, releasingSince: null }, data: { releasingSince: new Date() } });
      if (claimed.count !== 1) throw new ConflictException({ error: ERROR_CODES.TRIP_INVALID_STATE, message: `${trip.tripNumber} changed meanwhile; reload it.` });
    }
    const minted: MintedInvoice[] = [];
    try {
      for (const stop of priced) {
        const m = await this.minting.mintForStop(token, trip.companyId, stop, trip.vehicle);
        // Invoiced by a release of this trip that did not finish (0.2.0 step 5-11b): its first release, so no "returned order", and
        // its customer gets the invoice now (TRIP_RELEASED reused stays false)
        if (m.reused && invoicedByEarlierAttempt(stop, trip.status)) Object.assign(m, { reused: false, earlierAttempt: true });
        minted.push(m);
      }
    } catch (err) {
      // Not released: the trip is open to changes again, and every number already issued stays on its stop, so the next
      // release goes out with it ("no new invoice") and none is lost
      await this.prisma.$transaction(async (tx) => {
        for (const m of minted) await this.recordMinted(tx, priced.find((s) => s.id === m.stopId)!, m);
        await tx.deliveryTrip.updateMany({ where: { id: trip.id, status: TripStatus.LOAD_CHECKED }, data: { releasingSince: null } });
      });
      throw err;
    }
    const names = await this.staff.namesOf([trip.driverId]);

    const releasedAt = new Date();
    const released = await this.prisma.$transaction(async (tx) => {
      for (const m of minted) {
        const stop = priced.find((s) => s.id === m.stopId)!;
        await this.recordMinted(tx, stop, m);
        await this.auditMinted(tx, actor.id, trip, stop, m, `released on ${trip.tripNumber} stop ${stop.priority} on ${trip.vehicle.regNumber}`, `out again on ${trip.tripNumber} stop ${stop.priority} on ${trip.vehicle.regNumber}, no new invoice`);
      }
      await this.core.moveStatus(tx, trip, TripStatus.STAGED, { releasedBy: actor.id, releasedAt, releasingSince: null });
      await this.core.audit(tx, {
        action: 'TRIP_RELEASED',
        detail: `${trip.tripNumber} (${trip.routeName}) on ${trip.vehicle.regNumber} with ${names.get(trip.driverId) ?? trip.driverId}; ${countOf(minted.length, 'stop')}: ${minted.map((m) => m.invoiceNo ?? `${priced.find((s) => s.id === m.stopId)?.orderNo ?? m.orderId} ${invoiceText(null)}`).join(', ')}`,
        actorId: actor.id,
        companyId: trip.companyId,
        tripId: trip.id,
      });
      const detail = await this.core.findTripOrThrow(trip.id, tx);
      const reused = new Set(minted.filter((m) => m.reused).map((m) => m.orderId));
      await this.publishReleased(tx, detail, detail.stops.filter((s) => s.status === 'PENDING'), actor.id, releasedAt, reused);
      return detail;
    }).catch(async (err: unknown) => {
      // Not released after all: the numbers stay on their stops and the trip takes changes again, as when minting fails
      await this.prisma
        .$transaction(async (tx) => {
          for (const m of minted) await this.recordMinted(tx, priced.find((s) => s.id === m.stopId)!, m);
          await tx.deliveryTrip.updateMany({ where: { id: trip.id, status: TripStatus.LOAD_CHECKED }, data: { releasingSince: null } });
        })
        .catch((e: Error) => this.logger.error(`${trip.tripNumber}: the numbers of a release that failed were not kept: ${e.message}`));
      throw err;
    });

    const invoices = minted.map((m) => ({ orderId: m.orderId, invoiceNo: m.invoiceNo, irn: m.irn, ewbNo: m.ewbNo, ...(m.reused ? { reused: true } : {}), ...(m.earlierAttempt ? { earlierAttempt: true } : {}) }));
    return {
      tripId: released.id,
      tripNumber: released.tripNumber,
      vehicleReg: released.vehicle.regNumber,
      status: released.status,
      releasedBy: actor.id,
      releasedAt: releasedAt.toISOString(),
      generatedInvoices: invoices,
      invoicesGenerated: invoices,
    };
  }

  /** A number the release was given, on its stop: its invoice, IRN, e-Way Bill and the figures it was issued at. */
  private recordMinted(tx: Prisma.TransactionClient, stop: Parameters<typeof invoicedFigures>[0], m: MintedInvoice) {
    return tx.tripStop.update({
      where: { id: m.stopId },
      // A number pending from Tally (0.2.0 step 4-2) is never written as null: the trip start or the delivery stamps it
      data: { ...(m.invoiceNo ? { invoiceNo: m.invoiceNo } : {}), invoicedAt: m.invoicedAt, einvoice: m.einvoice ?? Prisma.JsonNull, ewayBill: m.ewayBill ?? Prisma.JsonNull, ...invoicedFigures(stop, m) },
    });
  }

  /** What a release writes to the log for one stop: new documents, or the same ones with Part B following the goods. */
  private async auditMinted(
    tx: Prisma.TransactionClient,
    actorId: string,
    trip: { id: string; companyId: string },
    stop: { orderId: string },
    m: MintedInvoice,
    newText: string,
    reusedText: string,
  ) {
    const entry = { actorId, companyId: trip.companyId, tripId: trip.id, orderId: stop.orderId };
    if (m.reused) {
      await this.core.audit(tx, { ...entry, action: 'RERELEASED', detail: `Already invoiced as ${invoiceText(m.invoiceNo)}; ${reusedText}` });
      await this.auditPartB(tx, entry, m);
      return;
    }
    await this.core.audit(tx, { ...entry, action: 'ASSIGNED_TO_VEHICLE', detail: `Invoice ${invoiceText(m.invoiceNo)}; ${newText}` });
    if (m.irn) {
      const ackNo = (m.einvoice as { ackNo?: string } | null)?.ackNo ?? '';
      await this.core.audit(tx, { ...entry, action: 'EINVOICE_GENERATED', detail: `${invoiceText(m.invoiceNo)}: IRN ${m.irn.slice(0, 8)}…${m.irn.slice(-4)}, Ack ${ackNo}` });
    }
    if (m.ewbNo) {
      const vehicleNo = (m.ewayBill as { vehicleNo?: string } | null)?.vehicleNo;
      await this.core.audit(tx, { ...entry, action: 'EWAY_BILL_GENERATED', detail: `EWB ${m.ewbNo} for ${invoiceText(m.invoiceNo)}${vehicleNo ? `; Part B ${vehicleNo}` : ''}` });
    }
  }

  private async auditPartB(tx: Prisma.TransactionClient, entry: { actorId: string; companyId: string; tripId: string; orderId: string }, m: MintedInvoice) {
    if (!m.partB) return;
    await this.core.audit(tx, {
      ...entry,
      action: 'EWB_PART_B_UPDATED',
      detail: `EWB ${m.ewbNo} for ${invoiceText(m.invoiceNo)}: Part B ${m.partB.from ?? 'none'} → ${m.partB.to}; same invoice and e-Way Bill`,
    });
  }

  /**
   * Re-sequences the stops. Billing may do it while the trip is still at the godown; once it is on the road only the supervisor
   * changes it, as the demo's overrides (overrides.ts requireSupervisor). canOverride: the caller holds dispatch:trip_override.
   */
  async resequence(actor: Actor, tripId: string, companyId: string, dto: ResequenceTripDto, canOverride: boolean) {
    const trip = await this.core.findCompanyTripOrThrow(tripId, companyId);
    this.core.assertTripStatus(trip, ACTIVE_TRIP_STATUSES);
    if (trip.status === TripStatus.OUT_FOR_DELIVERY && !canOverride) {
      throw new ForbiddenException({ error: ERROR_CODES.SUPERVISOR_ONLY, message: 'Only the supervisor can change a trip that is on the road.' });
    }
    this.assertUniqueStops(dto.stops.map((s) => s.orderId));
    this.assertUniquePriorities(dto.stops.map((s) => s.priority));

    const byOrder = new Map(trip.stops.map((s) => [s.orderId, s]));
    const unknown = dto.stops.filter((s) => !byOrder.has(s.orderId));
    if (unknown.length > 0) {
      throw new NotFoundException({
        error: ERROR_CODES.STOP_NOT_FOUND,
        message: `${trip.tripNumber} has no stop for ${unknown.map((s) => s.orderId).join(', ')}`,
      });
    }

    await this.prisma.$transaction(async (tx) => {
      for (const s of dto.stops) {
        await tx.tripStop.update({ where: { id: byOrder.get(s.orderId)!.id }, data: { priority: s.priority } });
      }
      await tx.tripOverrideLog.create({
        data: { companyId: trip.companyId, tripId: trip.id, action: 'RESEQUENCE', reason: dto.reason?.trim() || 'Stops re-sequenced', byUserId: actor.id },
      });
      await this.core.publish(tx, KAFKA_EVENTS.STOPS_RESEQUENCED, trip.id, {
        tripId: trip.id,
        stops: dto.stops.map((s) => ({ orderId: s.orderId, priority: s.priority })),
      });
    });

    return this.getTrip(trip.id, companyId);
  }

  // ---------------------------------------------------------------------------
  // Supervisor overrides on trips that are on the road (mandatory reason)
  // ---------------------------------------------------------------------------

  /**
   * What the override dialogs offer: open trips a stop can move to, paged by page or cursor and limit, and the orders that
   * can be added, paged on their own by addablePage or addableCursor and addableLimit (the trips' limit when not given).
   */
  async overrideOptions(companyId: string, query: OverrideOptionsQueryDto) {
    const ks = compositeKeyset(query, 'createdAt', 'desc', 1);
    const after = ks.position ? { createdAt: String(ks.position.values[0]), id: ks.position.id } : null;
    if (after && !isInstant(after.createdAt)) throw new BadRequestException({ error: 'INVALID_CURSOR', message: 'The cursor is not valid' });
    const filter = { driverId: query.driverId, vehicleId: query.vehicleId, search: query.search, range: dateRange(query.from, query.to) };
    const addableQuery = Object.assign(new CursorPaginationQueryDto(), { page: query.addablePage ?? 1, limit: query.addableLimit ?? query.limit, cursor: query.addableCursor });
    const [keys, addable] = await Promise.all([
      this.prisma.$queryRaw<{ id: string; createdAt: Date }[]>(openTripPageSql(companyId, filter, after, ks.take, ks.skip)),
      this.orderPage(companyId, ASSIGNABLE_ORDER_STATUSES, true, { sortBy: 'createdAt', sortOrder: 'asc', unassignedOnly: true }, addableQuery),
    ]);
    const ids = keys.slice(0, query.limit).map((k) => k.id);
    const [found, stops] = await Promise.all([
      this.prisma.deliveryTrip.findMany({ where: { id: { in: inList(ids) } }, include: { vehicle: true }, take: ids.length }),
      this.core.liveStopCounts(ids),
    ]);
    const byId = new Map(found.map((t) => [t.id, t]));
    const trips = ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
    const names = await this.staff.namesOf(trips.flatMap((t) => [t.driverId, t.collectorId]));
    const items = trips.map((t) => ({
      ...this.core.toTripSummary(t, stops.get(t.id) ?? 0),
      driverName: names.get(t.driverId) ?? null,
      collectorName: t.collectorId ? (names.get(t.collectorId) ?? null) : null,
      onRoad: t.status === TripStatus.OUT_FOR_DELIVERY,
      // A trip still at the gate checks a moved stop itself
      goesThroughGate: PRE_RELEASE_STATUSES.includes(t.status),
    }));
    return {
      ...(await ks.respond(
        keys.map((k) => ({ id: k.id, values: [k.createdAt.toISOString()] })),
        items,
        async (take) => (await this.prisma.$queryRaw<{ n: number }[]>(openTripCountSql(companyId, filter, take)))[0].n,
      )),
      addable: addable.items,
      addableTotal: addable.pagination.totalItems,
      addablePagination: addable.pagination,
      addableNextCursor: addable.nextCursor,
    };
  }

  private assertOnRoad(trip: { tripNumber: string; status: TripStatus }) {
    if (trip.status !== TripStatus.OUT_FOR_DELIVERY) {
      throw new ConflictException({ error: ERROR_CODES.NOT_ON_ROAD, message: `${trip.tripNumber} is not on the road; overrides are for trips that have started.` });
    }
  }

  /** An undelivered stop on a trip that is on the road; or, when asked, one whose papers are pending on a trip that is released. */
  private async undeliveredStop(orderId: string, companyId: string, orPapersPending = false) {
    const stop = await this.core.findLiveStop(orderId);
    if (!stop) throw new ConflictException({ error: ERROR_CODES.NOT_ON_ROAD, message: 'This order is not on a trip that is on the road.' });
    this.core.assertStopInCompany(stop, companyId);
    if (stop.status === 'DELIVERED') {
      throw new ConflictException({ error: ERROR_CODES.ALREADY_DELIVERED, message: `${stop.orderNo} was already delivered.` });
    }
    const held = orPapersPending && stop.trip.status === TripStatus.STAGED && (await this.papers.check([stop]))[0].missing.length > 0;
    if (stop.trip.status !== TripStatus.OUT_FOR_DELIVERY && !held) {
      throw new ConflictException({ error: ERROR_CODES.NOT_ON_ROAD, message: `${stop.orderNo} is not on a trip that is on the road.` });
    }
    return stop;
  }

  /** The next stop number after the stops still on the trip. */
  private nextPriority(stops: Array<{ priority: number; status: string }>) {
    return Math.max(0, ...stops.filter((s) => s.status === 'PENDING' || s.status === 'RECHECK' || s.status === 'DELIVERED').map((s) => s.priority)) + 1;
  }

  /**
   * A verified order, or one returned to the depot, goes onto a truck on the road. The supervisor's word stands in for
   * the gate's load check; then it is released as billing's release would, on this vehicle. A returned order keeps its documents.
   */
  async addStop(actor: Actor, token: string, tripId: string, companyId: string, dto: AddStopDto) {
    const reason = this.core.requireReason(dto.reason);
    const trip = await this.core.findCompanyTripOrThrow(tripId, companyId);
    this.assertOnRoad(trip);
    // A full trip is refused before an invoice is minted; again under the trip's lock below
    await this.core.assertRoomForStop(trip, MAX_STOPS_PER_TRIP);

    const priority = this.nextPriority(trip.stops);
    const [assembled] = await this.assembler.assemble(trip.companyId, [{ orderId: dto.orderId, priority, extraCharges: dto.extraCharges }]);
    const { lines, ...stopData } = assembled.data;
    const { grandTotal, extraCharges, collectable } = stopData;
    const money = { paymentMode: stopData.paymentMode, grandTotal, extraCharges, collectable };
    // An order returned to the depot goes out on its own e-Way Bill: an expired one is refused before Part B (0.2.0 step 5-11b)
    if (stopData.invoicedAt) await this.minting.assertReleasable(token, trip.companyId, [{ orderId: dto.orderId, orderNo: stopData.orderNo }], 'add');
    const minted = await this.minting.mintForStop(token, trip.companyId, { ...stopData, ...money, invoiceNo: stopData.invoiceNo ?? null, invoicedAt: (stopData.invoicedAt as Date | null | undefined) ?? null }, trip.vehicle);

    const now = new Date();
    const reg = trip.vehicle.regNumber;
    const names = await this.staff.namesOf([actor.id]);
    const supervisor = names.get(actor.id) ?? actor.id;
    const checklist = (lines as { create: Array<Record<string, unknown>> }).create.map((l) => ({ ...l, loaded: true, loadedBy: actor.id, loadedAt: now })) as Prisma.TripStopLineCreateWithoutStopInput[];

    const stop = await this.prisma.$transaction(async (tx) => {
      await this.core.assertRoomForStop(trip, MAX_STOPS_PER_TRIP, tx);
      // An earlier removed/moved row for the same order on this trip is superseded (the override log keeps history)
      await tx.tripStop.deleteMany({ where: { tripId: trip.id, orderId: dto.orderId, status: { in: ['REMOVED', 'MOVED', 'RETURNED_TO_DEPOT'] } } });
      const created = await tx.tripStop.create({
        data: {
          ...stopData,
          tripId: trip.id,
          // Null while Tally has not given the number (0.2.0 step 4-2): the delivery waits for it at its papers check, then stamps it
          invoiceNo: minted.invoiceNo ?? stopData.invoiceNo ?? null,
          invoicedAt: minted.invoicedAt,
          einvoice: minted.einvoice ?? Prisma.JsonNull,
          ewayBill: minted.ewayBill ?? Prisma.JsonNull,
          ...invoicedFigures(money, minted),
          statusNote: reason,
          lines: { create: checklist },
        },
      });
      await tx.tripOverrideLog.create({ data: { companyId: trip.companyId, tripId: trip.id, orderId: dto.orderId, action: 'ADD_STOP', reason, byUserId: actor.id } });
      const entry = { actorId: actor.id, companyId: trip.companyId, tripId: trip.id, orderId: dto.orderId };
      await this.core.audit(tx, { ...entry, action: 'LOADED_OUTSIDE_GATE', detail: `Loaded on ${reg} (${trip.tripNumber} stop ${priority}) outside the gate check; confirmed by ${supervisor}: ${reason}` });
      await this.auditMinted(tx, actor.id, trip, created, minted, `added to ${trip.tripNumber} stop ${priority} on ${reg} by the supervisor`, `added to ${trip.tripNumber} stop ${priority} on ${reg}, no new invoice`);
      await this.core.audit(tx, { ...entry, action: 'OUT_FOR_DELIVERY', detail: `${trip.tripNumber} is on the road; stop ${priority} added by the supervisor` });
      await this.core.audit(tx, {
        actorId: actor.id,
        companyId: trip.companyId,
        tripId: trip.id,
        action: 'STOP_ADDED',
        detail: `${trip.tripNumber} stop ${priority}: ${created.orderNo} (${created.customerName}) added on the road, loaded on ${reg} outside the gate check; ${minted.reused ? `same invoice ${invoiceText(minted.invoiceNo)}` : `invoice ${invoiceText(minted.invoiceNo)}`}. Reason: ${reason}`,
      });
      // STOP_ADDED follows TRIP_RELEASED, in the transaction that records the invoice
      await this.publishReleased(tx, trip, [created], actor.id, now, new Set(minted.reused ? [dto.orderId] : []));
      await this.core.publish(tx, KAFKA_EVENTS.STOP_ADDED, trip.id, {
        tripId: trip.id,
        tripNumber: trip.tripNumber,
        tripStatus: trip.status,
        orderId: dto.orderId,
        priority,
        reason,
        by: actor.id,
        // The driver of the trip the order is now on
        driverId: trip.driverId,
      });
      return created;
    }).catch(TripCoreService.rethrowOrderOnAnotherTrip);

    return {
      tripId: trip.id,
      tripNumber: trip.tripNumber,
      orderId: dto.orderId,
      orderNo: stop.orderNo,
      stopId: stop.id,
      stop: priority,
      priority,
      invoiceNo: minted.invoiceNo,
      ewbNo: minted.ewbNo,
      irn: minted.irn,
      reused: minted.reused,
      status: stop.status,
      // The e-Way Bill's Part B moved to this truck (0.2.0 piece 13a): compliance's tallyAlter of the bill, REQUESTED when the sale in
      // Tally waits for its alteration; null when Part B did not move or the sale was not sent
      ewayBillTallyAlter: minted.partB?.tallyAlter ?? null,
    };
  }

  /**
   * An undelivered stop comes back to the depot. It keeps its invoice, IRN and e-Way Bill, and its stock stays billed. From a trip
   * on the road; and from one released and waiting, only a stop whose papers are pending, so one refused document does not hold
   * the truck, its driver and the other stops for good.
   */
  async removeStop(actor: Actor, orderId: string, companyId: string, dto: RemoveStopDto) {
    const reason = this.core.requireReason(dto.reason);
    const stop = await this.undeliveredStop(orderId, companyId, true);
    const names = await this.staff.namesOf([actor.id]);
    const irn = (stop.einvoice as { irn?: string } | null)?.irn;
    const ewb = (stop.ewayBill as { ewbNo?: string } | null)?.ewbNo;

    await this.prisma.$transaction(async (tx) => {
      await this.core.moveStopFrom(tx, stop, { status: 'RETURNED_TO_DEPOT', statusNote: reason });
      await tx.tripOverrideLog.create({
        data: { companyId: stop.trip.companyId, tripId: stop.tripId, orderId, action: 'REMOVE_STOP', reason, byUserId: actor.id },
      });
      await this.core.audit(tx, {
        action: 'STOP_REMOVED',
        detail: `Taken off ${stop.trip.tripNumber} (stop ${stop.priority} on ${stop.trip.vehicle.regNumber}) and returned to the depot by ${names.get(actor.id) ?? actor.id}: ${reason}. Keeps invoice ${invoiceText(stop.invoiceNo)}${irn ? ', its IRN' : ''}${ewb ? ` and EWB ${ewb}` : ''}; stock stays billed`,
        actorId: actor.id,
        companyId: stop.trip.companyId,
        tripId: stop.tripId,
        orderId,
      });
      await this.core.publish(tx, KAFKA_EVENTS.STOP_REMOVED, stop.tripId, {
        tripId: stop.tripId,
        tripNumber: stop.trip.tripNumber,
        orderId,
        reason,
        by: actor.id,
      });
    });

    return {
      orderId,
      // From the stop, as add-stop and move-stop answer: the order number at assignment and the invoice from its release
      orderNo: stop.orderNo,
      invoiceNo: stop.invoiceNo ?? null,
      tripId: stop.tripId,
      status: 'RETURNED_TO_DEPOT',
      message: `${stop.orderNo} removed from ${stop.trip.tripNumber}; goods return to depot with their invoice.`,
    };
  }

  /**
   * An undelivered stop goes to another open trip. On one still at the gate it is checked with that trip's load and Part
   * B follows at its release; on one released, the supervisor's word stands in for the gate; on either released or on the
   * road, Part B follows now. Cash on delivery follows the order: whoever delivers it collects.
   */
  async moveStop(actor: Actor, token: string, orderId: string, companyId: string, dto: MoveStopDto) {
    const reason = this.core.requireReason(dto.reason);
    const stop = await this.undeliveredStop(orderId, companyId);
    const target = await this.core.findCompanyTripOrThrow(dto.toTripId, companyId);
    if (target.id === stop.tripId) {
      throw new ConflictException({ error: ERROR_CODES.SAME_TRIP, message: `${stop.orderNo} is already on ${target.tripNumber}.` });
    }
    if (!ACTIVE_TRIP_STATUSES.includes(target.status)) {
      throw new ConflictException({
        error: ERROR_CODES.TRIP_INVALID_STATE,
        message: `${target.tripNumber} is ${target.status === TripStatus.TRIP_CLOSED ? 'closed' : 'cancelled'}; choose a trip that is loading, released or on the road.`,
      });
    }
    // A full trip is refused before Part B moves; again under the trip's lock below
    await this.core.assertRoomForStop(target, MAX_STOPS_PER_TRIP);

    const gate = PRE_RELEASE_STATUSES.includes(target.status);
    const staged = target.status === TripStatus.STAGED;
    const toStatus = target.status === TripStatus.LOAD_CHECKED ? TripStatus.LOADING : target.status;
    // Part B cannot follow the goods on an e-Way Bill that has expired: refused in plain words before it is asked (0.2.0 step 5-11b)
    if (!gate && stop.invoicedAt) await this.minting.assertReleasable(token, companyId, [{ id: stop.id, orderId: stop.orderId, orderNo: stop.orderNo }], 'move');
    const minted: MintedInvoice | null = gate ? null : await this.minting.keepDocuments(token, companyId, stop, target.vehicle);
    const ewayBill = minted ? (minted.ewayBill ?? Prisma.JsonNull) : ((stop.ewayBill as Prisma.InputJsonValue) ?? Prisma.JsonNull);

    const priority = this.nextPriority(target.stops);
    const now = new Date();
    const names = await this.staff.namesOf([actor.id]);
    const supervisor = names.get(actor.id) ?? actor.id;
    const where = `${target.tripNumber} stop ${priority} on ${target.vehicle.regNumber}`;

    await this.prisma.$transaction(async (tx) => {
      // A target still at the gate may be releasing (0.2.0 F10): no stop joins it while its invoices are issued
      if (gate) await this.core.holdNotReleasing(tx, target);
      await this.core.assertRoomForStop(target, MAX_STOPS_PER_TRIP, tx);
      await this.core.moveStopFrom(tx, stop, { status: 'MOVED', statusNote: `${reason} → ${target.tripNumber}`, movedToTrip: target.tripNumber });
      const existing = await tx.tripStop.findUnique({ where: { tripId_orderId: { tripId: target.id, orderId } } });
      const data = {
        priority,
        status: 'PENDING' as const,
        statusNote: `Moved from ${stop.trip.tripNumber}: ${reason}`,
        movedToTrip: null,
        extraCharges: stop.extraCharges,
        orderNo: stop.orderNo,
        customerId: stop.customerId,
        customerName: stop.customerName,
        customerPhone: stop.customerPhone,
        customerAddress: stop.customerAddress,
        customerGstin: stop.customerGstin,
        customerStateCode: stop.customerStateCode,
        distanceKm: stop.distanceKm,
        paymentMode: stop.paymentMode,
        grandTotal: stop.grandTotal,
        collectable: stop.collectable,
        isInterState: stop.isInterState,
        channel: stop.channel,
        seriesPrefix: stop.seriesPrefix,
        invoiceNo: stop.invoiceNo,
        // The invoiced state travels with the number (0.2.0 piece 13), and without it while the number is pending from Tally (step 4-2)
        invoicedAt: stop.invoicedAt,
        einvoice: (stop.einvoice as Prisma.InputJsonValue) ?? Prisma.JsonNull,
        ewayBill,
      };
      const lines = stop.lines.map((l) => ({
        orderLineId: l.orderLineId,
        sku: l.sku,
        itemName: l.itemName,
        uom: l.uom,
        qty: l.qty,
        loaded: !gate,
        loadedBy: gate ? null : (l.loadedBy ?? actor.id),
        loadedAt: gate ? null : (l.loadedAt ?? now),
      }));
      if (existing) {
        await tx.tripStopLine.deleteMany({ where: { stopId: existing.id } });
        await tx.tripStop.update({ where: { id: existing.id }, data: { ...data, lines: { create: lines } } });
      } else {
        await tx.tripStop.create({ data: { ...data, tripId: target.id, orderId, lines: { create: lines } } });
      }
      if (target.status === TripStatus.LOAD_CHECKED) {
        await this.core.moveStatus(tx, target, TripStatus.LOADING, { loadCheckedAt: null, loadCheckedBy: null });
      }
      await tx.tripOverrideLog.create({
        data: { companyId: stop.trip.companyId, tripId: stop.tripId, orderId, action: 'MOVE_STOP', toTripId: target.id, reason, byUserId: actor.id },
      });
      const entry = { actorId: actor.id, companyId, tripId: target.id, orderId };
      await this.core.audit(tx, {
        ...entry,
        fromTripId: stop.tripId,
        action: 'STOP_MOVED',
        detail: `Moved from ${stop.trip.tripNumber} (stop ${stop.priority} on ${stop.trip.vehicle.regNumber}) to ${where} by ${supervisor}: ${reason}${gate ? '; waiting for the security load check' : ''}`,
      });
      if (staged) {
        await this.core.audit(tx, { ...entry, action: 'LOADED_OUTSIDE_GATE', detail: `Loaded on ${target.vehicle.regNumber} (${target.tripNumber} stop ${priority}) outside the gate check; confirmed by ${supervisor}: ${reason}` });
      }
      if (minted) await this.auditPartB(tx, entry, minted);
      await this.core.publish(tx, KAFKA_EVENTS.STOP_MOVED, stop.tripId, {
        orderId,
        fromTripId: stop.tripId,
        toTripId: target.id,
        toTripNumber: target.tripNumber,
        toTripStatus: toStatus,
        priority,
        reason,
        by: actor.id,
        // The driver of the trip the order moved to
        driverId: target.driverId,
        // Only a bill with its number: the order keeps one it got meanwhile
        ...(minted?.partB && minted.ewbNo ? { ewayBill: minted.ewayBill } : {}),
      });
    }).catch(TripCoreService.rethrowOrderOnAnotherTrip);

    return {
      orderId,
      orderNo: stop.orderNo,
      fromTripId: stop.tripId,
      fromTrip: stop.trip.tripNumber,
      toTripId: target.id,
      toTrip: target.tripNumber,
      stop: priority,
      priority,
      status: gate ? 'LOADING' : staged ? 'ASSIGNED_TO_VEHICLE' : 'OUT_FOR_DELIVERY',
      message: `${stop.orderNo} moved to ${target.tripNumber}.`,
      // As add-stop (0.2.0 piece 13a): REQUESTED when Part B moved now and the sale in Tally waits for its alteration; null otherwise (a
      // trip still at the gate moves Part B at its release)
      ewayBillTallyAlter: minted?.partB?.tallyAlter ?? null,
    };
  }

  // ---------------------------------------------------------------------------

  private tripWhere(companyId: string, query: ListTripsQueryDto): Prisma.DeliveryTripWhereInput {
    const createdAt = dateRange(query.from, query.to);
    const or = searchAcross(query.search, ['tripNumber', 'routeName']);
    return {
      companyId,
      ...(query.status?.length ? { status: { in: query.status as TripStatus[] } } : {}),
      ...(query.driverId ? { driverId: query.driverId } : {}),
      ...(query.vehicleId ? { vehicleId: query.vehicleId } : {}),
      ...(createdAt ? { createdAt } : {}),
      ...(or ? { OR: or } : {}),
    };
  }

  private orderFilter(query: ListStagingQueryDto) {
    return {
      search: query.search,
      customerId: query.customerId,
      priority: query.priority,
      paymentMode: query.paymentMode,
      channel: query.channel,
      range: dateRange(query.from, query.to),
      sortBy: query.sortBy,
      sortOrder: query.sortOrder,
    };
  }

  private assertUniqueStops(orderIds: string[]) {
    const dupes = orderIds.filter((id, i) => orderIds.indexOf(id) !== i);
    if (dupes.length > 0) {
      throw new ConflictException({ error: ERROR_CODES.ORDER_ALREADY_ON_TRIP, message: `Duplicate stops for ${[...new Set(dupes)].join(', ')}` });
    }
  }

  private assertUniquePriorities(priorities: number[]) {
    if (new Set(priorities).size !== priorities.length) {
      throw new UnprocessableEntityException({ error: ERROR_CODES.DUPLICATE_PRIORITY, message: 'Each stop needs a unique priority.' });
    }
  }

  private async annotate(orders: DispatchOrder[]) {
    const live = await this.prisma.tripStop.findMany({
      where: { orderId: { in: inList(orders.map((o) => o.orderId)) }, status: { in: ['PENDING', 'RECHECK'] }, trip: { status: { in: PRE_RELEASE_STATUSES } } },
      select: { orderId: true, trip: { select: { id: true, tripNumber: true } } },
      orderBy: { orderId: 'asc' },
      take: orders.length, // An order is on one open trip at most
    });
    const onTrip = new Map(live.map((s) => [s.orderId, s.trip]));
    return orders.map((o) => ({
      orderId: o.orderId,
      orderNo: o.orderNo,
      invoiceNo: o.invoiceNo,
      customerId: o.customerId,
      customerName: o.customerName,
      status: o.status,
      priority: o.priority,
      paymentMode: o.paymentMode,
      grandTotal: toNumber(o.grandTotal),
      collectable: o.paymentMode === 'CREDIT' ? 0 : toNumber(o.grandTotal.minus(o.amountReceived)),
      wantedBy: o.wantedBy,
      lineCount: o.lineCount,
      // Assigned here but order-sales has not yet caught up (eventual consistency)
      assignedTrip: onTrip.get(o.orderId) ?? null,
      createdAt: o.createdAt.toISOString(),
    }));
  }

  private async publishAssigned(tx: Prisma.TransactionClient, trip: TripDetail, orderIds: string[], assignedBy: string) {
    await this.core.publish(tx, KAFKA_EVENTS.TRIP_ASSIGNED, trip.id, {
      tripId: trip.id,
      tripNumber: trip.tripNumber,
      vehicleReg: trip.vehicle.regNumber,
      driverId: trip.driverId,
      assignedBy,
      stops: trip.stops.filter((s) => orderIds.includes(s.orderId)).map((s) => ({ orderId: s.orderId, priority: s.priority })),
    });
  }

  private async publishReleased(
    tx: Prisma.TransactionClient,
    trip: { id: string; tripNumber: string; driverId: string; vehicle: Pick<Vehicle, 'regNumber'> },
    stops: Array<{ orderId: string; orderNo: string; customerId: string; invoiceNo: string | null; grandTotal: Prisma.Decimal; extraCharges: Prisma.Decimal; isInterState: boolean; priority: number; paymentMode: string; einvoice: Prisma.JsonValue; ewayBill: Prisma.JsonValue }>,
    releasedBy: string,
    releasedAt: Date,
    reused: Set<string>,
  ) {
    await this.core.publish(tx, KAFKA_EVENTS.TRIP_RELEASED, trip.id, {
      tripId: trip.id,
      tripNumber: trip.tripNumber,
      vehicleReg: trip.vehicle.regNumber,
      driverId: trip.driverId,
      releasedBy,
      releasedAt: releasedAt.toISOString(),
      orders: stops.map((s) => ({
        orderId: s.orderId,
        orderNo: s.orderNo,
        customerId: s.customerId,
        invoiceNo: s.invoiceNo,
        // The invoice's value, freight included, as compliance numbered it
        grandTotal: toNumber(s.grandTotal.plus(s.extraCharges)),
        extraCharges: toNumber(s.extraCharges),
        isInterState: s.isInterState,
        stopPriority: s.priority,
        paymentMode: s.paymentMode,
        // Already invoiced on an earlier trip: no new bill, no new invoice e-mail, no credit charge
        reused: reused.has(s.orderId),
        // Documents issued, not those still waited for
        einvoice: (s.einvoice as { irn?: string } | null)?.irn ? s.einvoice : null,
        ewayBill: (s.ewayBill as { ewbNo?: string } | null)?.ewbNo ? s.ewayBill : null,
      })),
    });
  }
}
