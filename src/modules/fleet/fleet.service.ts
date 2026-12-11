import { BadRequestException, Injectable, NotFoundException, ConflictException, UnprocessableEntityException } from '@nestjs/common';
import { Prisma, TripStatus, VehicleEventType, VehicleStatus, Yard, YardKind } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { StaffReaderService } from '../../infrastructure/readers/staff-reader.service';
import { TripCoreService } from '../trips/trip-core.service';
import { ListVehiclesQueryDto, ListYardsQueryDto, VehicleDatesQueryDto, VehicleHistoryQueryDto, CreateYardDto, UpdateYardDto, YardReasonDto, RelocateVehicleDto } from './dto/fleet.dto';
import { dateRange, orderByStable, searchAcross } from '../../common/dto/list-query';
import { Actor } from '../dispatch/dispatch.service';
import { buildPaginatedResponse } from '../../common/dto/pagination.dto';
import { cursorPage, decodeCursor } from '../../common/dto/cursor';
import { assertShallow, boundedList, COUNT_CAP } from '../../common/dto/bounded-list';
import { isInstant, pageEnvelope } from '../../common/dto/cursor-query.dto';
import { inList } from '../../common/utils/bounded';
import { ACTIVE_TRIP_STATUSES, ERROR_CODES, VEHICLE_STATE_LABEL, VehicleState } from '../../common/constants/business.constants';
import { toNumber } from '../../common/utils/money.util';
import { cleanName, nameKey } from '../../common/utils/name-key.util';
import { countOf } from '../../common/utils/plural.util';
import { nextPaperDue, readPapersInForce } from './vehicle-papers';

type Tx = Prisma.TransactionClient;

const NO_YARD = 'No yard recorded';
const YARD_KIND_LABEL: Record<YardKind, string> = { PARKING: 'parking yard', STAGING_BAY: 'staging bay' };
const BOARD_LIMIT = 500;
const MAX_YARDS = 500; // Yards and staging bays: a short master, read whole for names
// The locations list's keyset sort: at, then source and id (the cursor's id is <source>:<id>)
const LOCATION_SORT = 'at';

const TRIP_STATE: Partial<Record<TripStatus, VehicleState>> = { LOADING: 'LOADING', LOAD_CHECKED: 'LOAD_CHECKED', STAGED: 'RELEASED', OUT_FOR_DELIVERY: 'ON_ROAD' };

type LocationRow = {
  id: string;
  at: string;
  endedAt: string | null;
  kind: 'TRIP' | 'TRANSFER' | 'CORRECTION';
  journey: string | null;
  tripId: string | null;
  transferId: string | null;
  person: string;
  parkedBy: string | null;
  takenFrom: string | null;
  parkedAt: string | null;
  recordedAt: string | null;
  mismatch: boolean;
  note: string | null;
};

/**
 * Fleet & Yard Tracker: vehicles, parking yards / staging bays, live board and movement history.
 */
@Injectable()
export class FleetService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly core: TripCoreService,
    private readonly staff: StaffReaderService,
  ) {}

  async listVehicles(query: ListVehiclesQueryDto) {
    const where = this.vehicleWhere(query);
    const [vehicles, total] = await Promise.all([
      this.prisma.vehicle.findMany({ where, include: { currentYard: true }, skip: query.skip, take: query.limit, orderBy: orderByStable(query.sortBy, query.sortOrder) }),
      this.prisma.vehicle.count({ where }),
    ]);
    // The page's papers in force, for "next paper due" on each row
    const papers = await readPapersInForce(this.prisma, vehicles.map((v) => v.id));
    const items = vehicles.map((v) => ({
      id: v.id,
      regNumber: v.regNumber,
      model: v.model,
      payloadCapacity: toNumber(v.payloadCapacity),
      currentOdometer: toNumber(v.currentOdometer),
      status: v.status,
      currentYardId: v.currentYardId,
      yardName: v.currentYard?.name ?? null,
      active: v.active,
      retiredAt: v.retiredAt?.toISOString() ?? null,
      ownership: v.ownership,
      ownerName: v.ownerName,
      fuelType: v.fuelType,
      nextPaperDue: nextPaperDue(papers.get(v.id)),
    }));
    return buildPaginatedResponse(items, total, query.page, query.limit);
  }

  /**
   * The vehicles a godown-to-godown transfer may pick (inventory:transfer): registration, model, status, where it is on
   * record and, when it is busy, the trip or the transfer challan it is on (inventory refuses a busy vehicle with 409
   * VEHICLE_BUSY, so the form greys it). Nothing else: no odometer, payload, drivers or collectors.
   */
  async transferVehicles() {
    const vehicles = await this.prisma.vehicle.findMany({
      // A retired vehicle carries nothing
      where: { active: true },
      select: {
        id: true,
        regNumber: true,
        model: true,
        status: true,
        currentYardId: true,
        currentYard: { select: { name: true } },
        trips: { where: { status: { in: ACTIVE_TRIP_STATUSES } }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1, select: { tripNumber: true } },
        transfers: { where: { status: 'IN_TRANSIT' }, orderBy: [{ dispatchedAt: 'desc' }, { id: 'desc' }], take: 1, select: { challanNo: true } },
      },
      orderBy: [{ regNumber: 'asc' }, { id: 'asc' }],
      // One more than the list holds: a fleet past it is said to be cut (Q25), never cut silently
      take: BOARD_LIMIT + 1,
    });
    return {
      truncated: vehicles.length > BOARD_LIMIT,
      vehicles: vehicles.slice(0, BOARD_LIMIT).map((v) => ({
        id: v.id,
        regNumber: v.regNumber,
        model: v.model,
        status: v.status,
        currentYardId: v.currentYardId,
        yardName: v.currentYard?.name ?? null,
        onTrip: v.trips[0]?.tripNumber ?? null,
        onTransfer: v.transfers[0]?.challanNo ?? null,
      })),
    };
  }

  /** Each vehicle with where it is on record and what it is doing. A transfer on the road wins over everything. */
  private vehicleInclude() {
    return {
      currentYard: true,
      trips: {
        where: { status: { in: ACTIVE_TRIP_STATUSES } },
        orderBy: { createdAt: 'desc' as const },
        take: 1,
        include: { takenFromYard: true },
      },
      transfers: {
        where: { status: 'IN_TRANSIT' },
        orderBy: { dispatchedAt: 'desc' as const },
        take: 1,
      },
    } satisfies Prisma.VehicleInclude;
  }

  private vehicleStatus(
    v: Prisma.VehicleGetPayload<{ include: ReturnType<FleetService['vehicleInclude']> }>,
    names: Map<string, string>,
    yards: Map<string, string>,
    stops: Map<string, number>,
  ) {
    const trip = v.trips[0];
    const transfer = v.transfers[0];
    const state: VehicleState = transfer ? 'IN_TRANSIT' : trip ? (TRIP_STATE[trip.status] ?? 'FREE') : 'FREE';
    const away = state === 'ON_ROAD' || state === 'IN_TRANSIT';
    return {
      vehicleId: v.id,
      id: v.id,
      regNumber: v.regNumber,
      model: v.model,
      status: v.status,
      currentOdometer: toNumber(v.currentOdometer),
      yardId: v.currentYardId,
      yard: v.currentYard ? { id: v.currentYard.id, name: v.currentYard.name } : null,
      yardName: v.currentYard?.name ?? NO_YARD,
      location: state === 'ON_ROAD' ? 'On the road' : state === 'IN_TRANSIT' ? 'Transfer in transit' : (v.currentYard?.name ?? NO_YARD),
      away,
      state,
      stateLabel: VEHICLE_STATE_LABEL[state],
      activeTrip: trip
        ? {
            tripId: trip.id,
            tripNumber: trip.tripNumber,
            status: trip.status,
            driverId: trip.driverId,
            driver: names.get(trip.driverId) ?? trip.driverId,
            routeName: trip.routeName,
            stopCount: stops.get(trip.id) ?? 0,
            takenFrom: trip.takenFromYard?.name ?? null,
            mismatch: trip.yardMismatch,
          }
        : null,
      activeTransfer: transfer
        ? {
            transferId: transfer.id,
            challanNo: transfer.challanNo,
            route: transfer.route,
            by: names.get(transfer.createdBy) ?? transfer.createdBy,
            takenFrom: transfer.takenFromYardId ? (yards.get(transfer.takenFromYardId) ?? null) : null,
            mismatch: transfer.yardMismatch,
          }
        : null,
    };
  }

  /**
   * Live board: each yard with the vehicles parked there, what is on the road, what has no yard, and how many journeys
   * started from a yard other than the one on record. `items` is the page of vehicles the filters ask for.
   */
  async board(query: ListVehiclesQueryDto) {
    const where = this.vehicleWhere(query);
    const [allRead, yardsRead, total, tripMismatches, transferMismatches] = await Promise.all([
      // The yards hold the vehicles in service; a retired one is on the vehicles page only. One more than the board holds of
      // each: a fleet past it is said to be cut (truncated, Q25), never cut silently
      this.prisma.vehicle.findMany({ where: { active: true }, include: this.vehicleInclude(), orderBy: [{ regNumber: 'asc' }, { id: 'asc' }], take: BOARD_LIMIT + 1 }),
      this.prisma.yard.findMany({ where: { active: true, kind: 'PARKING' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: BOARD_LIMIT + 1 }),
      this.prisma.vehicle.count({ where }),
      // The journeys from another yard, a few among every journey ever: each counted on its partial index (the init's hand-kept
      // delivery_trips_yard_mismatch_idx and vehicle_transfers_yard_mismatch_idx, WHERE "yardMismatch"), which holds them alone. The
      // predicate is written as the index's, never bound: a bound true is no proof of it in a generic plan (0.2.0 step 5-15)
      this.prisma.$queryRaw<{ n: number }[]>(Prisma.sql`SELECT count(*)::int AS n FROM (SELECT 1 FROM delivery_trips WHERE "yardMismatch" LIMIT ${COUNT_CAP + 1}) m`).then(([r]) => r.n),
      this.prisma.$queryRaw<{ n: number }[]>(Prisma.sql`SELECT count(*)::int AS n FROM (SELECT 1 FROM vehicle_transfers WHERE "yardMismatch" LIMIT ${COUNT_CAP + 1}) m`).then(([r]) => r.n),
    ]);
    const page = await this.prisma.vehicle.findMany({ where, include: this.vehicleInclude(), skip: query.skip, take: query.limit, orderBy: orderByStable(query.sortBy, query.sortOrder) });
    const all = allRead.slice(0, BOARD_LIMIT);
    const yards = yardsRead.slice(0, BOARD_LIMIT);

    const people = [...all, ...page].flatMap((v) => [...v.trips.map((t) => t.driverId), ...v.transfers.map((t) => t.createdBy)]);
    const [names, stops] = await Promise.all([this.staff.namesOf(people), this.core.liveStopCounts([...all, ...page].flatMap((v) => v.trips.map((t) => t.id)))]);
    const yardNames = new Map(yards.map((y) => [y.id, y.name]));
    const vehicles = all.map((v) => this.vehicleStatus(v, names, yardNames, stops));
    const activeIds = new Set(yards.map((y) => y.id));
    const mismatches = tripMismatches + transferMismatches;

    return {
      ...buildPaginatedResponse(page.map((v) => this.vehicleStatus(v, names, yardNames, stops)), total, query.page, query.limit),
      yards: yards.map((y) => ({ id: y.id, name: y.name, vehicles: vehicles.filter((v) => v.yardId === y.id && !v.away) })),
      onRoad: vehicles.filter((v) => v.away),
      unplaced: vehicles.filter((v) => !v.away && (!v.yardId || !activeIds.has(v.yardId))),
      // Every journey ever from another yard, counted no further than the board shows
      mismatches: Math.min(mismatches, COUNT_CAP),
      mismatchesCapped: mismatches > COUNT_CAP,
      // More vehicles in service or parking yards than the board holds (BOARD_LIMIT): some are not on it
      truncated: allRead.length > BOARD_LIMIT || yardsRead.length > BOARD_LIMIT,
    };
  }

  /** The supervisor corrects where a vehicle is, with a reason. Allowed on the road too: it corrects the record, not the journey. */
  async relocateVehicle(actor: Actor, vehicleId: string, dto: RelocateVehicleDto) {
    const reason = dto.reason.trim();
    if (!reason) throw new UnprocessableEntityException({ error: ERROR_CODES.REASON_REQUIRED, message: 'Say why the yard is being corrected' });
    const vehicle = await this.prisma.vehicle.findUnique({ where: { id: vehicleId }, include: { currentYard: true } });
    if (!vehicle) throw new NotFoundException({ error: ERROR_CODES.VEHICLE_NOT_FOUND, message: `Vehicle ${vehicleId} does not exist` });
    const yard = await this.prisma.$transaction(async (tx) => {
      const yard = await this.core.holdParkingYard(tx, dto.yardId);
      if (vehicle.currentYardId === yard.id) {
        throw new ConflictException({ error: ERROR_CODES.SAME_YARD, message: `${vehicle.regNumber} is already recorded at ${yard.name}.` });
      }
      await tx.vehicle.update({ where: { id: vehicle.id }, data: { currentYardId: yard.id } });
      await this.core.recordVehicleEvent(tx, {
        vehicleId: vehicle.id,
        eventType: 'RELOCATED',
        fromYardId: vehicle.currentYardId,
        toYardId: yard.id,
        odometer: vehicle.currentOdometer,
        reason,
        byUserId: actor.id,
      });
      await this.core.audit(tx, {
        action: 'VEHICLE_YARD_SET',
        detail: `${vehicle.regNumber}: ${vehicle.currentYard?.name ?? NO_YARD} → ${yard.name} (correction: ${reason})`,
        actorId: actor.id,
        vehicleId: vehicle.id,
        yardId: yard.id,
      });
      return yard;
    });
    return { vehicleId: vehicle.id, regNumber: vehicle.regNumber, fromYardId: vehicle.currentYardId, toYardId: yard.id, yardId: yard.id, yardName: yard.name };
  }

  async vehicleHistory(vehicleId: string, query: VehicleHistoryQueryDto) {
    await this.findVehicle(vehicleId);
    const at = dateRange(query.from, query.to);
    const where: Prisma.VehicleHistoryWhereInput = {
      vehicleId,
      ...(query.eventType?.length ? { eventType: { in: query.eventType as VehicleEventType[] } } : {}),
      ...(query.tripId ? { tripId: query.tripId } : {}),
      ...(at ? { at } : {}),
    };
    // By cursor or to a fixed depth on (at, id), each filter on its own index; several kinds of event one range each
    const { rows, pagination, nextCursor } = await boundedList(
      query,
      { sortBy: 'at', sortOrder: query.sortOrder, date: true },
      where,
      (args) => this.prisma.vehicleHistory.findMany({ ...args, include: { fromYard: true, toYard: true, trip: { select: { tripNumber: true } } } }),
      (args) => this.prisma.vehicleHistory.count(args),
      { each: (query.eventType ?? []).map((eventType) => ({ eventType: eventType as VehicleEventType })), keys: (args) => this.prisma.vehicleHistory.findMany({ ...args, select: { id: true, at: true } }) },
    );
    const items = rows.map((h) => ({
      id: h.id,
      eventType: h.eventType,
      tripId: h.tripId,
      tripNumber: h.trip?.tripNumber ?? null,
      fromYard: h.fromYard?.name ?? null,
      toYard: h.toYard?.name ?? null,
      odometer: h.odometer === null ? null : toNumber(h.odometer),
      reason: h.reason,
      byUserId: h.byUserId,
      at: h.at.toISOString(),
    }));
    return { items, pagination, nextCursor };
  }

  /**
   * Every journey and correction of a vehicle, newest first: who, taken from where, parked where, and whether the yard
   * differed from the record. One UNION ALL of the three sources ordered by at DESC, source DESC, id DESC, paged by
   * LIMIT/OFFSET to a fixed depth or by keyset on (at, source, id) (AGENT.md §3.3); the cursor's id carries "<source>:<id>".
   * Each branch reads its own index ([vehicleId, startedAt desc, id desc], [vehicleId, dispatchedAt desc, id desc], [vehicleId,
   * eventType, at desc, id desc]) only as far as the page reaches, and only the days of from/to (when each began). The page's
   * rows are then read by id.
   */
  async vehicleLocations(vehicleId: string, query: VehicleDatesQueryDto) {
    const vehicle = await this.prisma.vehicle.findUnique({ where: { id: vehicleId }, include: this.vehicleInclude() });
    if (!vehicle) throw new NotFoundException({ error: ERROR_CODES.VEHICLE_NOT_FOUND, message: `Vehicle ${vehicleId} does not exist` });
    if (!query.cursor) assertShallow(query);
    const position = query.cursor ? decodeCursor(query.cursor, LOCATION_SORT, 'desc') : null;
    let after: { at: Date; source: string; id: string } | null = null;
    if (position) {
      const sep = position.id.indexOf(':');
      const at = new Date(String(position.value));
      if (sep < 1 || !isInstant(position.value)) throw new BadRequestException({ error: 'INVALID_CURSOR', message: 'The cursor is not valid' });
      after = { at, source: position.id.slice(0, sep), id: position.id.slice(sep + 1) };
    }
    const range = dateRange(query.from, query.to);
    const reach = (after ? 0 : query.skip) + query.limit + 1;
    const afterAt = after?.at.toISOString() ?? null;
    // Each branch: its rows in the dates past the position (source is constant within a branch), newest first, up to the reach
    const branch = (source: string, table: Prisma.Sql, atCol: Prisma.Sql, where: Prisma.Sql) => Prisma.sql`
      (SELECT ${source}::text AS source, x.id, x.${atCol} AS at FROM ${table} x
        WHERE x."vehicleId" = ${vehicleId}::uuid AND ${where}
        ${range?.gte ? Prisma.sql`AND x.${atCol} >= ${range.gte.toISOString()}::timestamptz` : Prisma.empty}
        ${range?.lt ? Prisma.sql`AND x.${atCol} < ${range.lt.toISOString()}::timestamptz` : Prisma.empty}
        ${after ? Prisma.sql`AND x.${atCol} <= ${afterAt}::timestamptz AND (x.${atCol}, ${source}::text, x.id) < (${afterAt}::timestamptz, ${after.source}::text, ${after.id}::uuid)` : Prisma.empty}
        ORDER BY x.${atCol} DESC, x.id DESC LIMIT ${reach})`;
    const keys = await this.prisma.$queryRaw<{ source: 'TRIP' | 'TRANSFER' | 'CORRECTION'; id: string; at: Date }[]>`
      SELECT source, id, at FROM (
        ${branch('TRIP', Prisma.sql`delivery_trips`, Prisma.sql`"startedAt"`, Prisma.sql`x."startedAt" IS NOT NULL`)}
        UNION ALL
        ${branch('TRANSFER', Prisma.sql`vehicle_transfers`, Prisma.sql`"dispatchedAt"`, Prisma.sql`TRUE`)}
        UNION ALL
        ${branch('CORRECTION', Prisma.sql`vehicle_history`, Prisma.sql`at`, Prisma.sql`x."eventType" = 'RELOCATED'`)}
      ) u
      ORDER BY at DESC, source DESC, id DESC
      LIMIT ${query.limit + 1} OFFSET ${after ? 0 : query.skip}`;
    const page = cursorPage(
      keys.map((k) => ({ ...k, id: `${k.source}:${k.id}`, rowId: k.id })),
      query.limit,
      LOCATION_SORT,
      'desc',
      (k) => k.at.toISOString(),
    );
    const idsOf = (source: string) => page.items.filter((k) => k.source === source).map((k) => k.rowId);
    const tripWhere: Prisma.DeliveryTripWhereInput = { vehicleId, startedAt: { not: null, ...range } };
    const transferWhere: Prisma.VehicleTransferWhereInput = { vehicleId, ...(range ? { dispatchedAt: range } : {}) };
    const correctionWhere: Prisma.VehicleHistoryWhereInput = { vehicleId, eventType: 'RELOCATED', ...(range ? { at: range } : {}) };

    const [trips, transfers, corrections, yards, stops] = await Promise.all([
      this.prisma.deliveryTrip.findMany({ where: { id: { in: inList(idsOf('TRIP')) } }, take: query.limit }),
      this.prisma.vehicleTransfer.findMany({ where: { id: { in: inList(idsOf('TRANSFER')) } }, take: query.limit }),
      this.prisma.vehicleHistory.findMany({ where: { id: { in: inList(idsOf('CORRECTION')) } }, take: query.limit }),
      this.prisma.yard.findMany({ select: { id: true, name: true }, orderBy: { id: 'asc' }, take: MAX_YARDS }),
      this.core.liveStopCounts(vehicle.trips.map((t) => t.id)),
    ]);
    const yardNames = new Map(yards.map((y) => [y.id, y.name]));
    const yard = (id: string | null) => (id ? (yardNames.get(id) ?? 'Unknown yard') : null);
    const names = await this.staff.namesOf([
      ...trips.map((t) => t.driverId),
      ...transfers.flatMap((t) => [t.createdBy, t.receivedBy]),
      ...corrections.map((c) => c.byUserId),
      ...vehicle.trips.map((t) => t.driverId),
      ...vehicle.transfers.map((t) => t.createdBy),
    ]);
    const person = (id: string) => names.get(id) ?? id;

    const rows: LocationRow[] = [
      ...trips.map((t): LocationRow => ({
        id: t.id,
        at: t.startedAt!.toISOString(),
        endedAt: t.closedAt?.toISOString() ?? null,
        kind: 'TRIP',
        journey: t.tripNumber,
        tripId: t.id,
        transferId: null,
        person: person(t.driverId),
        parkedBy: null,
        takenFrom: yard(t.takenFromYardId),
        parkedAt: yard(t.parkedAtYardId),
        recordedAt: t.yardMismatch ? (yard(t.recordedYardId) ?? NO_YARD) : null,
        mismatch: t.yardMismatch,
        note: t.routeName,
      })),
      ...transfers.map((t): LocationRow => ({
        id: t.id,
        at: t.dispatchedAt.toISOString(),
        endedAt: t.receivedAt?.toISOString() ?? null,
        kind: 'TRANSFER',
        journey: t.challanNo,
        tripId: null,
        transferId: t.id,
        person: person(t.createdBy),
        parkedBy: t.receivedBy && t.receivedBy !== t.createdBy ? person(t.receivedBy) : null,
        takenFrom: yard(t.takenFromYardId),
        parkedAt: yard(t.parkedAtYardId),
        recordedAt: t.yardMismatch ? (yard(t.recordedYardId) ?? NO_YARD) : null,
        mismatch: t.yardMismatch,
        note: t.route,
      })),
      ...corrections.map((c): LocationRow => ({
        id: c.id,
        at: c.at.toISOString(),
        endedAt: c.at.toISOString(),
        kind: 'CORRECTION',
        journey: null,
        tripId: null,
        transferId: null,
        person: person(c.byUserId),
        parkedBy: null,
        takenFrom: yard(c.fromYardId),
        parkedAt: yard(c.toYardId),
        recordedAt: null,
        mismatch: false,
        note: c.reason,
      })),
    ];
    // Back in the page's order (the rows were read by id)
    const order = new Map(page.items.map((k, n) => [k.id, n]));
    rows.sort((a, b) => (order.get(`${a.kind}:${a.id}`) ?? 0) - (order.get(`${b.kind}:${b.id}`) ?? 0));

    const envelope = await pageEnvelope(query, rows, keys.length, page.nextCursor, async (take) => {
      const counts = await Promise.all([
        this.prisma.deliveryTrip.count({ where: tripWhere, orderBy: [{ startedAt: 'desc' }, { id: 'desc' }], take }),
        this.prisma.vehicleTransfer.count({ where: transferWhere, orderBy: [{ dispatchedAt: 'desc' }, { id: 'desc' }], take }),
        this.prisma.vehicleHistory.count({ where: correctionWhere, orderBy: [{ at: 'desc' }, { id: 'desc' }], take }),
      ]);
      return counts.reduce((sum, n) => sum + n, 0);
    });
    return { vehicle: this.vehicleStatus(vehicle, names, yardNames, stops), ...envelope };
  }

  async listYards(query: ListYardsQueryDto) {
    const or = searchAcross(query.search, ['name']);
    const where: Prisma.YardWhereInput = {
      ...(query.active === 'all' ? {} : { active: query.active !== 'false' }),
      ...(query.kind ? { kind: query.kind } : {}),
      ...(or ? { OR: or } : {}),
    };
    const [yards, total] = await Promise.all([
      this.prisma.yard.findMany({
        where,
        include: { _count: { select: { vehicles: true } } },
        skip: query.skip,
        take: query.limit,
        orderBy: [{ kind: 'asc' }, { nameKey: 'asc' }], // Unique, so pages never overlap
      }),
      this.prisma.yard.count({ where }),
    ]);
    const items = yards.map((y) => ({ ...this.yardView(y), vehiclesParked: y._count.vehicles }));
    return buildPaginatedResponse(items, total, query.page, query.limit);
  }

  private yardView(y: Yard) {
    return { id: y.id, name: y.name, kind: y.kind, active: y.active, deactivatedAt: y.deactivatedAt?.toISOString() ?? null, deactivateReason: y.deactivateReason };
  }

  async createYard(actor: Actor, dto: CreateYardDto) {
    const name = this.yardName(dto.name);
    return this.prisma.$transaction(async (tx) => {
      await this.lockYards(tx);
      await this.assertNameFree(tx, name);
      const yard = await tx.yard.create({ data: { name, nameKey: nameKey(name), kind: dto.kind ?? 'PARKING' } });
      await this.core.audit(tx, { action: 'YARD_ADDED', detail: `${name} added: ${YARD_KIND_LABEL[yard.kind]}`, actorId: actor.id, yardId: yard.id });
      return this.yardView(yard);
    });
  }

  /** Its name and its kind. The kind changes only while nothing stands there, as for a removal. */
  async updateYard(actor: Actor, id: string, dto: UpdateYardDto) {
    const name = this.yardName(dto.name);
    return this.prisma.$transaction(async (tx) => {
      const before = await this.lockYard(tx, id);
      if (!before.active) throw new ConflictException({ error: ERROR_CODES.YARD_INACTIVE, message: `${before.name} was removed. Reinstate it first.` });
      const kind = dto.kind ?? before.kind;
      if (name === before.name && kind === before.kind) return this.yardView(before);
      if (name !== before.name) await this.assertNameFree(tx, name, id);
      if (kind !== before.kind) await this.assertUnused(tx, before);
      const yard = await tx.yard.update({ where: { id }, data: { name, nameKey: nameKey(name), kind } });
      if (name !== before.name) await this.core.audit(tx, { action: 'YARD_RENAMED', detail: `${before.name} renamed ${name}`, actorId: actor.id, yardId: id });
      if (kind !== before.kind) {
        await this.core.audit(tx, { action: 'YARD_KIND_CHANGED', detail: `${name}: ${YARD_KIND_LABEL[before.kind]} → ${YARD_KIND_LABEL[kind]}`, actorId: actor.id, yardId: id });
      }
      return this.yardView(yard);
    });
  }

  /** A yard is never deleted: old journeys keep it. Only while nothing stands there, and one parking yard always stays. */
  async deactivateYard(actor: Actor, id: string, dto: YardReasonDto) {
    return this.prisma.$transaction(async (tx) => {
      const before = await this.lockYard(tx, id);
      if (!before.active) throw new ConflictException({ error: ERROR_CODES.YARD_INACTIVE, message: `${before.name} is already removed.` });
      await this.assertUnused(tx, before);
      const yard = await tx.yard.update({ where: { id }, data: { active: false, deactivatedAt: new Date(), deactivatedBy: actor.id, deactivateReason: dto.reason } });
      await this.core.audit(tx, { action: 'YARD_REMOVED', detail: `${yard.name} removed: ${dto.reason}`, actorId: actor.id, yardId: id });
      return this.yardView(yard);
    });
  }

  async reinstateYard(actor: Actor, id: string, dto: YardReasonDto) {
    return this.prisma.$transaction(async (tx) => {
      const before = await this.lockYard(tx, id);
      if (before.active) throw new ConflictException({ error: ERROR_CODES.YARD_ACTIVE, message: `${before.name} is already in use.` });
      const yard = await tx.yard.update({ where: { id }, data: { active: true, deactivatedAt: null, deactivatedBy: null, deactivateReason: null } });
      await this.core.audit(tx, { action: 'YARD_REINSTATED', detail: `${yard.name} back in use: ${dto.reason}`, actorId: actor.id, yardId: id });
      return this.yardView(yard);
    });
  }

  private yardName(input: string) {
    const name = cleanName(input);
    if (!name) throw new UnprocessableEntityException({ error: ERROR_CODES.REASON_REQUIRED, message: 'Enter a yard name' });
    return name;
  }

  /** One write of the yard master at a time: no two take one name, and no two remove the last two parking yards. */
  private async lockYards(tx: Tx) {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext('yards'))::text`;
  }

  /** The yard, its row locked: a vehicle being parked there, or a trip being staged on it, waits or is already counted. */
  private async lockYard(tx: Tx, id: string) {
    await this.lockYards(tx);
    await tx.$queryRaw`SELECT id FROM yards WHERE id = ${id}::uuid FOR UPDATE`;
    const yard = await tx.yard.findUnique({ where: { id } });
    if (!yard) throw new NotFoundException({ error: ERROR_CODES.YARD_NOT_FOUND, message: `Yard ${id} does not exist` });
    return yard;
  }

  private async assertNameFree(tx: Tx, name: string, exceptId?: string) {
    const taken = await tx.yard.findUnique({ where: { nameKey: nameKey(name) }, select: { id: true, name: true, active: true } });
    if (!taken || taken.id === exceptId) return;
    throw new ConflictException({
      error: ERROR_CODES.NAME_TAKEN,
      message: taken.active ? `There is already a yard called ${taken.name}.` : `There is already a yard called ${taken.name}, removed. Reinstate it instead.`,
      details: { id: taken.id, active: taken.active },
    });
  }

  private async assertUnused(tx: Tx, yard: Yard) {
    const parked = await tx.vehicle.findMany({ where: { currentYardId: yard.id }, select: { regNumber: true }, orderBy: { regNumber: 'asc' }, take: 50 });
    if (parked.length > 0) {
      throw new ConflictException({ error: ERROR_CODES.YARD_IN_USE, message: `${yard.name} still has ${parked.map((v) => v.regNumber).join(', ')}; move ${parked.length === 1 ? 'it' : 'them'} first.` });
    }
    const staged = await tx.deliveryTrip.count({ where: { stagingBayId: yard.id, status: { in: ACTIVE_TRIP_STATUSES } }, orderBy: { stagingBayId: 'asc' }, take: COUNT_CAP });
    if (staged > 0) {
      throw new ConflictException({ error: ERROR_CODES.YARD_IN_USE, message: `${yard.name} still has ${countOf(staged, 'active trip')} staged.` });
    }
    if (yard.kind === 'PARKING' && (await tx.yard.count({ where: { active: true, kind: 'PARKING' } })) <= 1) {
      throw new ConflictException({ error: ERROR_CODES.LAST_YARD, message: 'Keep at least one yard.' });
    }
  }

  private vehicleWhere(query: ListVehiclesQueryDto): Prisma.VehicleWhereInput {
    const or = searchAcross(query.search, ['regNumber', 'model']);
    return {
      ...(query.active === 'all' ? {} : { active: query.active !== 'false' }),
      ...(query.status?.length ? { status: { in: query.status as VehicleStatus[] } } : {}),
      ...(query.yardId ? { currentYardId: query.yardId } : {}),
      ...(or ? { OR: or } : {}),
    };
  }

  private async findVehicle(id: string) {
    const vehicle = await this.prisma.vehicle.findUnique({ where: { id } });
    if (!vehicle) throw new NotFoundException({ error: ERROR_CODES.VEHICLE_NOT_FOUND, message: `Vehicle ${id} does not exist` });
    return vehicle;
  }
}
