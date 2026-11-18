import { Injectable, NotFoundException, ConflictException, ForbiddenException, UnprocessableEntityException } from '@nestjs/common';
import { Prisma, TripStatus, Vehicle, VehicleStatus } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { OrderReaderService, DispatchOrder } from '../../infrastructure/readers/order-reader.service';
import { StaffMember, StaffReaderService, shortName } from '../../infrastructure/readers/staff-reader.service';
import { ComplianceReaderService } from '../../infrastructure/readers/compliance-reader.service';
import { LIVE_STOP_COUNT, TripCoreService, TripDetail } from '../trips/trip-core.service';
import { DutyMoveGuardService } from '../trips/duty-move-guard.service';
import { RequestUser } from '../../common/decorators/current-user.decorator';
import { MoveTripDutyDto } from '../security/dto/security.dto';
import { StopAssemblerService } from '../trips/stop-assembler.service';
import { InvoiceMintingService, MintedInvoice } from '../trips/invoice-minting.service';
import {
  CreateTripDto,
  ListTripsQueryDto,
  OverrideOptionsQueryDto,
  ListStagingQueryDto,
  ResequenceTripDto,
  AddStopDto,
  RemoveStopDto,
  MoveStopDto,
} from './dto/dispatch.dto';
import { buildPaginatedResponse } from '../../common/dto/pagination.dto';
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
import { keysetList } from '../../common/dto/cursor-query.dto';
import { dateRange, orderByStable, searchAcross } from '../../common/dto/list-query';
import { countOf } from '../../common/utils/plural.util';
import { readPapersInForce } from '../fleet/vehicle-papers';

// Vehicles, open trips and vehicles in transit offered by the assign dialog
const FLEET_LIMIT = 500;

export interface Actor {
  id: string;
  role: string;
}

/** The permission that does a driver's work. A driver holds it by name: the supervisor's wildcard does not make one. */
const isDriver = (p: StaffMember) => p.isActive && p.permissions.includes(PERMISSIONS.DRIVER_RUN_VIEW);
const holdsOrWildcard = (p: StaffMember, code: string) => p.permissions.includes(code) || p.permissions.includes('*') || p.permissions.includes('*.*');
/** May collect a driver's cash: holds the permission (the supervisor's wildcard counts) and is not the counter itself. */
const isCollector = (p: StaffMember) => p.isActive && holdsOrWildcard(p, COLLECTOR_PERMISSION) && !p.permissions.includes(COUNTER_PERMISSION);

@Injectable()
export class DispatchService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: OrderReaderService,
    private readonly staff: StaffReaderService,
    private readonly core: TripCoreService,
    private readonly assembler: StopAssemblerService,
    private readonly minting: InvoiceMintingService,
    private readonly dutyMoves: DutyMoveGuardService,
    private readonly complianceView: ComplianceReaderService,
  ) {}

  // ---------------------------------------------------------------------------
  // Staging queues
  // ---------------------------------------------------------------------------

  /** Verified delivery orders not yet on a truck, and invoiced orders returned to the depot. */
  async getStaging(companyId: string, query: ListStagingQueryDto) {
    const page = await this.orders.pageOrders(companyId, ASSIGNABLE_ORDER_STATUSES, true, { ...this.orderFilter(query), unassignedOnly: true }, query.skip, query.limit);
    return buildPaginatedResponse(await this.annotate(page.items), page.total, query.page, query.limit);
  }

  async getCounterPickups(companyId: string, query: ListStagingQueryDto) {
    const page = await this.orders.pageOrders(companyId, ['VERIFIED', 'LOAD_CHECKED'], false, this.orderFilter(query), query.skip, query.limit);
    return buildPaginatedResponse(await this.annotate(page.items), page.total, query.page, query.limit);
  }

  // ---------------------------------------------------------------------------
  // Trips
  // ---------------------------------------------------------------------------

  async listTrips(companyId: string, query: ListTripsQueryDto) {
    const where = this.tripWhere(companyId, query);

    // Keyset beside page (AGENT.md §3.3) on (createdAt, id), index [companyId, createdAt desc, id desc]; the status
    // sort pages by number only
    const ks = keysetList(query, query.sortBy, query.sortOrder, query.sortBy === 'createdAt' ? 'date' : null);
    const [found, total] = await Promise.all([
      this.prisma.deliveryTrip.findMany({
        where: { AND: [where, ks.where] },
        include: { vehicle: true, _count: LIVE_STOP_COUNT },
        skip: ks.skip,
        take: ks.take,
        orderBy: query.sortBy === 'createdAt' ? ks.orderBy : orderByStable(query.sortBy, query.sortOrder),
      }),
      ks.byCursor ? null : this.prisma.deliveryTrip.count({ where }),
    ]);
    const trips = ks.pageRows(found);
    const names = await this.staff.namesOf(trips.flatMap((t) => [t.driverId, t.collectorId]));
    const items = trips.map((t) => ({
      ...this.core.toTripSummary(t),
      driverName: names.get(t.driverId) ?? null,
      collectorName: t.collectorId ? (names.get(t.collectorId) ?? null) : null,
    }));
    return ks.respond(found, items, total);
  }

  async getTrip(id: string, companyId: string) {
    const view = this.core.toTripView(await this.core.findCompanyTripOrThrow(id, companyId));
    const [documented, eway] = await Promise.all([this.withDocuments(view.stops), this.withEwayBill(companyId, view.stops)]);
    const stops = documented.map((s, i) => ({ ...s, ewayBillNeeded: eway[i].ewayBillNeeded, ewayStatus: eway[i].ewayStatus }));
    return this.withNames({ ...view, stops });
  }

  /**
   * Each invoiced stop's IRN and e-Way Bill number. The stop keeps what its release received; one the compliance retry
   * worker obtained later reaches the order instead (order-sales stamps it from compliance's document_minted event), so a
   * stop still without one reads the order's through v_dispatch_orders, for the same invoice only. Null when neither has one.
   */
  async withDocuments<S extends { orderId: string; invoiceNo: string | null; irn: string | null; ewbNo: string | null }>(stops: S[]): Promise<S[]> {
    const lacking = stops.filter((s) => s.invoiceNo && (!s.irn || !s.ewbNo));
    if (lacking.length === 0) return stops;
    const documents = await this.orders.documentsOf(lacking.map((s) => s.orderId));
    return stops.map((s) => {
      const held = documents.get(s.orderId);
      if (!s.invoiceNo || !held || held.invoiceNo !== s.invoiceNo) return s;
      return { ...s, irn: s.irn ?? held.irn, ewbNo: s.ewbNo ?? held.ewbNo };
    });
  }

  /**
   * Whether each stop's invoice needs an e-Way Bill, by compliance's rule (documents.service.ts commit()), and the bill's
   * status. A stop with its invoice (released, or returned to the depot keeping it) reads v_live_order_documents for that
   * invoice: no e-Way Bill row means none is needed. A stop not yet invoiced is needed when its order's total is above the
   * book's v_system_settings eway_threshold, with no status yet. Every trip stop is a delivery order, and a release never
   * brings a number in from Tally, so neither of compliance's exceptions applies here. Null when the compliance reader is
   * off (COMPLIANCE_READ_DATABASE_URL unset), unreachable, or holds no standing invoice of that number.
   */
  async withEwayBill<S extends { orderId: string; invoiceNo: string | null; grandTotal: number }>(
    companyId: string,
    stops: S[],
  ): Promise<Array<S & { ewayBillNeeded: boolean | null; ewayStatus: string | null }>> {
    const notKnown = { ewayBillNeeded: null, ewayStatus: null };
    if (!this.complianceView.enabled || stops.length === 0) return stops.map((s) => ({ ...s, ...notKnown }));
    const [threshold, documents] = await Promise.all([
      stops.some((s) => !s.invoiceNo) ? this.complianceView.ewayThreshold(companyId) : Promise.resolve(null),
      this.complianceView.liveDocuments(companyId, stops.filter((s) => s.invoiceNo).map((s) => s.orderId)),
    ]);
    return stops.map((s) => {
      if (s.invoiceNo) {
        const held = documents.get(s.orderId);
        if (!held || held.docNo !== s.invoiceNo) return { ...s, ...notKnown };
        return { ...s, ewayBillNeeded: held.ewayStatus !== null, ewayStatus: held.ewayStatus };
      }
      if (!threshold) return { ...s, ...notKnown };
      return { ...s, ewayBillNeeded: new Prisma.Decimal(s.grandTotal).greaterThan(threshold), ewayStatus: null };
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

  /** What the assign dialog offers: vehicles, drivers with any open trip, and who can collect a trip's cash. */
  async fleet() {
    const [vehicles, staff, activeTrips, transfers] = await Promise.all([
      // Vehicles in service only: a retired one cannot take a trip
      this.prisma.vehicle.findMany({ where: { active: true }, include: { currentYard: true }, orderBy: [{ regNumber: 'asc' }, { id: 'asc' }], take: FLEET_LIMIT }),
      this.staff.activeStaff(),
      // Open trips and vehicles in transit: bounded by the fleet, capped as the vehicles are
      this.prisma.deliveryTrip.findMany({
        where: { status: { in: ACTIVE_TRIP_STATUSES } },
        select: { id: true, tripNumber: true, status: true, vehicleId: true, driverId: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: FLEET_LIMIT,
      }),
      this.prisma.vehicleTransfer.findMany({
        where: { status: 'IN_TRANSIT' },
        select: { id: true, challanNo: true, vehicleId: true },
        orderBy: [{ dispatchedAt: 'desc' }, { id: 'desc' }],
        take: FLEET_LIMIT,
      }),
    ]);
    const tripSummary = (t: (typeof activeTrips)[number] | undefined) => (t ? { tripId: t.id, tripNumber: t.tripNumber, status: t.status } : null);
    // Papers that have run out (insurance, fitness, permit...): the assign dialog warns before the vehicle goes out
    const papers = await readPapersInForce(this.prisma, vehicles.map((v) => v.id));
    return {
      vehicles: vehicles.map((v) => {
        const transfer = transfers.find((t) => t.vehicleId === v.id);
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
          activeTrip: tripSummary(activeTrips.find((t) => t.vehicleId === v.id)),
          activeTransfer: transfer ? { transferId: transfer.id, challanNo: transfer.challanNo } : null,
        };
      }),
      drivers: staff.filter(isDriver).map((d) => ({ id: d.id, name: d.name, activeTrip: tripSummary(activeTrips.find((t) => t.driverId === d.id)) })),
      // Whoever may collect (dispatch:trip_cash_collect, or the wildcard), but not the billing counter itself, which is
      // "no collector". Permissions only, never role names. The fleet serves both books, so each carries its books and
      // creating a trip checks the trip's one
      collectors: staff.filter(isCollector).map((p) => ({ id: p.id, name: p.name, companies: p.companies })),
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
    if (dto.stagingBayId) {
      const bay = await this.prisma.yard.findFirst({ where: { id: dto.stagingBayId, kind: 'STAGING_BAY', active: true } });
      if (!bay) throw new NotFoundException({ error: ERROR_CODES.YARD_NOT_FOUND, message: `Staging bay ${dto.stagingBayId} does not exist` });
    }

    const stops = await this.assembler.assemble(companyId, dto.stops);
    const driverName = shortName(driver.name);
    const collectorName = collectorId ? shortName(people.get(collectorId)!.name) : null;

    const trip = await this.prisma.$transaction(async (tx) => {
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
          detail: `${tripNumber} stop ${s.priority} on ${vehicle.regNumber}; waiting for the security load check${s.invoiceNo ? ` (already invoiced as ${s.invoiceNo}; the e-Way Bill Part B is updated at release)` : ''}`,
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
    });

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
   * frees the driver to depart. An order returned to the depot keeps its documents: only Part B follows the goods.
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

    const minted: MintedInvoice[] = [];
    for (const stop of liveStops) {
      minted.push(await this.minting.mintForStop(token, trip.companyId, stop, trip.vehicle));
    }
    const names = await this.staff.namesOf([trip.driverId]);

    const releasedAt = new Date();
    const released = await this.prisma.$transaction(async (tx) => {
      for (const m of minted) {
        const stop = liveStops.find((s) => s.id === m.stopId)!;
        await tx.tripStop.update({
          where: { id: m.stopId },
          data: {
            invoiceNo: m.invoiceNo,
            einvoice: m.einvoice ?? Prisma.JsonNull,
            ewayBill: m.ewayBill ?? Prisma.JsonNull,
          },
        });
        await this.auditMinted(tx, actor.id, trip, stop, m, `released on ${trip.tripNumber} stop ${stop.priority} on ${trip.vehicle.regNumber}`, `out again on ${trip.tripNumber} stop ${stop.priority} on ${trip.vehicle.regNumber}, no new invoice`);
      }
      await this.core.moveStatus(tx, trip, TripStatus.STAGED, { releasedBy: actor.id, releasedAt });
      await this.core.audit(tx, {
        action: 'TRIP_RELEASED',
        detail: `${trip.tripNumber} (${trip.routeName}) on ${trip.vehicle.regNumber} with ${names.get(trip.driverId) ?? trip.driverId}; ${countOf(minted.length, 'stop')}: ${minted.map((m) => m.invoiceNo).join(', ')}`,
        actorId: actor.id,
        companyId: trip.companyId,
        tripId: trip.id,
      });
      const detail = await this.core.findTripOrThrow(trip.id, tx);
      const reused = new Set(minted.filter((m) => m.reused).map((m) => m.orderId));
      await this.publishReleased(tx, detail, detail.stops.filter((s) => s.status === 'PENDING'), actor.id, releasedAt, reused);
      return detail;
    });

    const invoices = minted.map((m) => ({ orderId: m.orderId, invoiceNo: m.invoiceNo, irn: m.irn, ewbNo: m.ewbNo, ...(m.reused ? { reused: true } : {}) }));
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
      await this.core.audit(tx, { ...entry, action: 'RERELEASED', detail: `Already invoiced as ${m.invoiceNo}; ${reusedText}` });
      await this.auditPartB(tx, entry, m);
      return;
    }
    await this.core.audit(tx, { ...entry, action: 'ASSIGNED_TO_VEHICLE', detail: `Invoice ${m.invoiceNo}; ${newText}` });
    if (m.irn) {
      const ackNo = (m.einvoice as { ackNo?: string } | null)?.ackNo ?? '';
      await this.core.audit(tx, { ...entry, action: 'EINVOICE_GENERATED', detail: `${m.invoiceNo}: IRN ${m.irn.slice(0, 8)}…${m.irn.slice(-4)}, Ack ${ackNo}` });
    }
    if (m.ewbNo) {
      const vehicleNo = (m.ewayBill as { vehicleNo?: string } | null)?.vehicleNo;
      await this.core.audit(tx, { ...entry, action: 'EWAY_BILL_GENERATED', detail: `EWB ${m.ewbNo} for ${m.invoiceNo}${vehicleNo ? `; Part B ${vehicleNo}` : ''}` });
    }
  }

  private async auditPartB(tx: Prisma.TransactionClient, entry: { actorId: string; companyId: string; tripId: string; orderId: string }, m: MintedInvoice) {
    if (!m.partB) return;
    await this.core.audit(tx, {
      ...entry,
      action: 'EWB_PART_B_UPDATED',
      detail: `EWB ${m.ewbNo} for ${m.invoiceNo}: Part B ${m.partB.from ?? 'none'} → ${m.partB.to}; same invoice and e-Way Bill`,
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
        data: { tripId: trip.id, action: 'RESEQUENCE', reason: dto.reason?.trim() || 'Stops re-sequenced', byUserId: actor.id },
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
   * What the override dialogs offer: open trips a stop can move to, paged by page and limit, and the orders that can be
   * added, paged on their own by addablePage and addableLimit (the trips' limit when not given).
   */
  async overrideOptions(companyId: string, query: OverrideOptionsQueryDto) {
    const where: Prisma.DeliveryTripWhereInput = { ...this.tripWhere(companyId, query), status: { in: ACTIVE_TRIP_STATUSES } };
    const addablePage = query.addablePage ?? 1;
    const addableLimit = query.addableLimit ?? query.limit;
    const [trips, total, addable] = await Promise.all([
      this.prisma.deliveryTrip.findMany({
        where,
        include: { vehicle: true, _count: LIVE_STOP_COUNT },
        skip: query.skip,
        take: query.limit,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      }),
      this.prisma.deliveryTrip.count({ where }),
      this.orders.pageOrders(
        companyId,
        ASSIGNABLE_ORDER_STATUSES,
        true,
        { sortBy: 'createdAt', sortOrder: 'asc', unassignedOnly: true },
        (addablePage - 1) * addableLimit,
        addableLimit,
      ),
    ]);
    const names = await this.staff.namesOf(trips.flatMap((t) => [t.driverId, t.collectorId]));
    const items = trips.map((t) => ({
      ...this.core.toTripSummary(t),
      driverName: names.get(t.driverId) ?? null,
      collectorName: t.collectorId ? (names.get(t.collectorId) ?? null) : null,
      onRoad: t.status === TripStatus.OUT_FOR_DELIVERY,
      // A trip still at the gate checks a moved stop itself
      goesThroughGate: PRE_RELEASE_STATUSES.includes(t.status),
    }));
    const added = buildPaginatedResponse(await this.annotate(addable.items), addable.total, addablePage, addableLimit);
    return { ...buildPaginatedResponse(items, total, query.page, query.limit), addable: added.items, addableTotal: addable.total, addablePagination: added.pagination };
  }

  private assertOnRoad(trip: { tripNumber: string; status: TripStatus }) {
    if (trip.status !== TripStatus.OUT_FOR_DELIVERY) {
      throw new ConflictException({ error: ERROR_CODES.NOT_ON_ROAD, message: `${trip.tripNumber} is not on the road; overrides are for trips that have started.` });
    }
  }

  /** An undelivered stop on a trip that is on the road. */
  private async undeliveredStop(orderId: string, companyId: string) {
    const stop = await this.core.findLiveStop(orderId);
    if (!stop) throw new ConflictException({ error: ERROR_CODES.NOT_ON_ROAD, message: 'This order is not on a trip that is on the road.' });
    this.core.assertStopInCompany(stop, companyId);
    if (stop.status === 'DELIVERED') {
      throw new ConflictException({ error: ERROR_CODES.ALREADY_DELIVERED, message: `${stop.orderNo} was already delivered.` });
    }
    if (stop.trip.status !== TripStatus.OUT_FOR_DELIVERY) {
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

    const priority = this.nextPriority(trip.stops);
    const [assembled] = await this.assembler.assemble(trip.companyId, [{ orderId: dto.orderId, priority, extraCharges: dto.extraCharges }]);
    const { lines, ...stopData } = assembled.data;
    const minted = await this.minting.mintForStop(
      token,
      trip.companyId,
      { ...stopData, invoiceNo: stopData.invoiceNo ?? null, grandTotal: assembled.order.grandTotal, extraCharges: new Prisma.Decimal(stopData.extraCharges as Prisma.Decimal) },
      trip.vehicle,
    );

    const now = new Date();
    const reg = trip.vehicle.regNumber;
    const names = await this.staff.namesOf([actor.id]);
    const supervisor = names.get(actor.id) ?? actor.id;
    const checklist = (lines as { create: Array<Record<string, unknown>> }).create.map((l) => ({ ...l, loaded: true, loadedBy: actor.id, loadedAt: now })) as Prisma.TripStopLineCreateWithoutStopInput[];

    const stop = await this.prisma.$transaction(async (tx) => {
      // An earlier removed/moved row for the same order on this trip is superseded (the override log keeps history)
      await tx.tripStop.deleteMany({ where: { tripId: trip.id, orderId: dto.orderId, status: { in: ['REMOVED', 'MOVED', 'RETURNED_TO_DEPOT'] } } });
      const created = await tx.tripStop.create({
        data: {
          ...stopData,
          tripId: trip.id,
          invoiceNo: minted.invoiceNo,
          einvoice: minted.einvoice ?? Prisma.JsonNull,
          ewayBill: minted.ewayBill ?? Prisma.JsonNull,
          statusNote: reason,
          lines: { create: checklist },
        },
      });
      await tx.tripOverrideLog.create({ data: { tripId: trip.id, orderId: dto.orderId, action: 'ADD_STOP', reason, byUserId: actor.id } });
      const entry = { actorId: actor.id, companyId: trip.companyId, tripId: trip.id, orderId: dto.orderId };
      await this.core.audit(tx, { ...entry, action: 'LOADED_OUTSIDE_GATE', detail: `Loaded on ${reg} (${trip.tripNumber} stop ${priority}) outside the gate check; confirmed by ${supervisor}: ${reason}` });
      await this.auditMinted(tx, actor.id, trip, created, minted, `added to ${trip.tripNumber} stop ${priority} on ${reg} by the supervisor`, `added to ${trip.tripNumber} stop ${priority} on ${reg}, no new invoice`);
      await this.core.audit(tx, { ...entry, action: 'OUT_FOR_DELIVERY', detail: `${trip.tripNumber} is on the road; stop ${priority} added by the supervisor` });
      await this.core.audit(tx, {
        actorId: actor.id,
        companyId: trip.companyId,
        tripId: trip.id,
        action: 'STOP_ADDED',
        detail: `${trip.tripNumber} stop ${priority}: ${created.orderNo} (${created.customerName}) added on the road, loaded on ${reg} outside the gate check; ${minted.reused ? `same invoice ${minted.invoiceNo}` : `invoice ${minted.invoiceNo}`}. Reason: ${reason}`,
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
    });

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
    };
  }

  /** An undelivered stop comes back to the depot. It keeps its invoice, IRN and e-Way Bill, and its stock stays billed. */
  async removeStop(actor: Actor, orderId: string, companyId: string, dto: RemoveStopDto) {
    const reason = this.core.requireReason(dto.reason);
    const stop = await this.undeliveredStop(orderId, companyId);
    const names = await this.staff.namesOf([actor.id]);
    const irn = (stop.einvoice as { irn?: string } | null)?.irn;
    const ewb = (stop.ewayBill as { ewbNo?: string } | null)?.ewbNo;

    await this.prisma.$transaction(async (tx) => {
      await tx.tripStop.update({ where: { id: stop.id }, data: { status: 'RETURNED_TO_DEPOT', statusNote: reason } });
      await tx.tripOverrideLog.create({
        data: { tripId: stop.tripId, orderId, action: 'REMOVE_STOP', reason, byUserId: actor.id },
      });
      await this.core.audit(tx, {
        action: 'STOP_REMOVED',
        detail: `Taken off ${stop.trip.tripNumber} (stop ${stop.priority} on ${stop.trip.vehicle.regNumber}) and returned to the depot by ${names.get(actor.id) ?? actor.id}: ${reason}. Keeps invoice ${stop.invoiceNo}${irn ? ', its IRN' : ''}${ewb ? ` and EWB ${ewb}` : ''}; stock stays billed`,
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

    const gate = PRE_RELEASE_STATUSES.includes(target.status);
    const staged = target.status === TripStatus.STAGED;
    const toStatus = target.status === TripStatus.LOAD_CHECKED ? TripStatus.LOADING : target.status;
    const minted: MintedInvoice | null = gate ? null : await this.minting.keepDocuments(token, companyId, stop, target.vehicle);
    const ewayBill = minted ? (minted.ewayBill ?? Prisma.JsonNull) : ((stop.ewayBill as Prisma.InputJsonValue) ?? Prisma.JsonNull);

    const priority = this.nextPriority(target.stops);
    const now = new Date();
    const names = await this.staff.namesOf([actor.id]);
    const supervisor = names.get(actor.id) ?? actor.id;
    const where = `${target.tripNumber} stop ${priority} on ${target.vehicle.regNumber}`;

    await this.prisma.$transaction(async (tx) => {
      await tx.tripStop.update({ where: { id: stop.id }, data: { status: 'MOVED', statusNote: `${reason} → ${target.tripNumber}`, movedToTrip: target.tripNumber } });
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
        data: { tripId: stop.tripId, orderId, action: 'MOVE_STOP', toTripId: target.id, reason, byUserId: actor.id },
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
        ...(minted?.partB ? { ewayBill: minted.ewayBill } : {}),
      });
    });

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
    };
  }

  // ---------------------------------------------------------------------------

  private tripWhere(companyId: string, query: ListTripsQueryDto | OverrideOptionsQueryDto): Prisma.DeliveryTripWhereInput {
    const createdAt = dateRange(query.from, query.to);
    const or = searchAcross(query.search, ['tripNumber', 'routeName']);
    return {
      companyId,
      ...('status' in query && query.status?.length ? { status: { in: query.status as TripStatus[] } } : {}),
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
      where: { orderId: { in: orders.map((o) => o.orderId) }, status: { in: ['PENDING', 'RECHECK'] }, trip: { status: { in: PRE_RELEASE_STATUSES } } },
      select: { orderId: true, trip: { select: { id: true, tripNumber: true } } },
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
        // Invoice value includes delivery charges added at staging
        grandTotal: toNumber(s.grandTotal.plus(s.extraCharges)),
        extraCharges: toNumber(s.extraCharges),
        isInterState: s.isInterState,
        stopPriority: s.priority,
        paymentMode: s.paymentMode,
        // Already invoiced on an earlier trip: no new bill, no new invoice e-mail, no credit charge
        reused: reused.has(s.orderId),
        einvoice: s.einvoice,
        ewayBill: s.ewayBill,
      })),
    });
  }
}
