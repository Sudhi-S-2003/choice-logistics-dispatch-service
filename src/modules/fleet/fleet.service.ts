import { Injectable, NotFoundException, ConflictException, UnprocessableEntityException } from '@nestjs/common';
import { Prisma, TripStatus, VehicleEventType, VehicleStatus } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { StaffReaderService } from '../../infrastructure/readers/staff-reader.service';
import { TripCoreService } from '../trips/trip-core.service';
import { ListVehiclesQueryDto, ListYardsQueryDto, VehicleHistoryQueryDto, CreateYardDto, RenameYardDto, RelocateVehicleDto } from './dto/fleet.dto';
import { dateRange, orderByStable, searchAcross } from '../../common/dto/list-query';
import { Actor } from '../dispatch/dispatch.service';
import { buildPaginatedResponse, PaginationQueryDto } from '../../common/dto/pagination.dto';
import { ACTIVE_TRIP_STATUSES, ERROR_CODES, VEHICLE_STATE_LABEL, VehicleState } from '../../common/constants/business.constants';
import { toNumber } from '../../common/utils/money.util';

const NO_YARD = 'No yard recorded';
const BOARD_LIMIT = 500;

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
    const items = vehicles.map((v) => ({
      id: v.id,
      regNumber: v.regNumber,
      model: v.model,
      payloadCapacity: toNumber(v.payloadCapacity),
      currentOdometer: toNumber(v.currentOdometer),
      status: v.status,
      currentYardId: v.currentYardId,
      yardName: v.currentYard?.name ?? null,
    }));
    return buildPaginatedResponse(items, total, query.page, query.limit);
  }

  /** Each vehicle with where it is on record and what it is doing. A transfer on the road wins over everything. */
  private vehicleInclude() {
    return {
      currentYard: true,
      trips: {
        where: { status: { in: ACTIVE_TRIP_STATUSES } },
        orderBy: { createdAt: 'desc' as const },
        take: 1,
        include: { takenFromYard: true, _count: { select: { stops: true } } },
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
            stopCount: trip._count.stops,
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
    const [all, yards, total, tripMismatches, transferMismatches] = await Promise.all([
      this.prisma.vehicle.findMany({ include: this.vehicleInclude(), orderBy: [{ regNumber: 'asc' }, { id: 'asc' }], take: BOARD_LIMIT }),
      this.prisma.yard.findMany({ where: { active: true, kind: 'PARKING' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: BOARD_LIMIT }),
      this.prisma.vehicle.count({ where }),
      this.prisma.deliveryTrip.count({ where: { yardMismatch: true } }),
      this.prisma.vehicleTransfer.count({ where: { yardMismatch: true } }),
    ]);
    const page = await this.prisma.vehicle.findMany({ where, include: this.vehicleInclude(), skip: query.skip, take: query.limit, orderBy: orderByStable(query.sortBy, query.sortOrder) });

    const people = [...all, ...page].flatMap((v) => [...v.trips.map((t) => t.driverId), ...v.transfers.map((t) => t.createdBy)]);
    const names = await this.staff.namesOf(people);
    const yardNames = new Map(yards.map((y) => [y.id, y.name]));
    const vehicles = all.map((v) => this.vehicleStatus(v, names, yardNames));
    const activeIds = new Set(yards.map((y) => y.id));

    return {
      ...buildPaginatedResponse(page.map((v) => this.vehicleStatus(v, names, yardNames)), total, query.page, query.limit),
      yards: yards.map((y) => ({ id: y.id, name: y.name, vehicles: vehicles.filter((v) => v.yardId === y.id && !v.away) })),
      onRoad: vehicles.filter((v) => v.away),
      unplaced: vehicles.filter((v) => !v.away && (!v.yardId || !activeIds.has(v.yardId))),
      mismatches: tripMismatches + transferMismatches,
    };
  }

  /** The supervisor corrects where a vehicle is, with a reason. Allowed on the road too: it corrects the record, not the journey. */
  async relocateVehicle(actor: Actor, vehicleId: string, dto: RelocateVehicleDto) {
    const reason = dto.reason.trim();
    if (!reason) throw new UnprocessableEntityException({ error: ERROR_CODES.REASON_REQUIRED, message: 'Say why the yard is being corrected' });
    const vehicle = await this.prisma.vehicle.findUnique({ where: { id: vehicleId }, include: { currentYard: true } });
    if (!vehicle) throw new NotFoundException({ error: ERROR_CODES.VEHICLE_NOT_FOUND, message: `Vehicle ${vehicleId} does not exist` });
    const yard = await this.findYard(dto.yardId, true);
    if (vehicle.currentYardId === yard.id) {
      throw new ConflictException({ error: ERROR_CODES.SAME_YARD, message: `${vehicle.regNumber} is already recorded at ${yard.name}.` });
    }

    await this.prisma.$transaction(async (tx) => {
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
    const [rows, total] = await Promise.all([
      this.prisma.vehicleHistory.findMany({
        where,
        include: { fromYard: true, toYard: true, trip: { select: { tripNumber: true } } },
        skip: query.skip,
        take: query.limit,
        orderBy: [{ at: query.sortOrder }, { id: 'asc' }],
      }),
      this.prisma.vehicleHistory.count({ where }),
    ]);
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
    return buildPaginatedResponse(items, total, query.page, query.limit);
  }

  /**
   * Every journey and correction of a vehicle, newest first: who, taken from where, parked where, and whether the yard
   * differed from the record. Each source is read only as far as the page reaches, then merged.
   */
  async vehicleLocations(vehicleId: string, query: PaginationQueryDto) {
    const vehicle = await this.prisma.vehicle.findUnique({ where: { id: vehicleId }, include: this.vehicleInclude() });
    if (!vehicle) throw new NotFoundException({ error: ERROR_CODES.VEHICLE_NOT_FOUND, message: `Vehicle ${vehicleId} does not exist` });
    const reach = query.skip + query.limit;
    const tripWhere: Prisma.DeliveryTripWhereInput = { vehicleId, startedAt: { not: null } };
    const correctionWhere: Prisma.VehicleHistoryWhereInput = { vehicleId, eventType: 'RELOCATED' };

    const [trips, transfers, corrections, tripCount, transferCount, correctionCount, yards] = await Promise.all([
      this.prisma.deliveryTrip.findMany({ where: tripWhere, orderBy: [{ startedAt: 'desc' }, { id: 'asc' }], take: reach }),
      this.prisma.vehicleTransfer.findMany({ where: { vehicleId }, orderBy: [{ dispatchedAt: 'desc' }, { id: 'asc' }], take: reach }),
      this.prisma.vehicleHistory.findMany({ where: correctionWhere, orderBy: [{ at: 'desc' }, { id: 'asc' }], take: reach }),
      this.prisma.deliveryTrip.count({ where: tripWhere }),
      this.prisma.vehicleTransfer.count({ where: { vehicleId } }),
      this.prisma.vehicleHistory.count({ where: correctionWhere }),
      this.prisma.yard.findMany({ select: { id: true, name: true } }),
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
    ].sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));

    return {
      vehicle: this.vehicleStatus(vehicle, names, yardNames),
      ...buildPaginatedResponse(rows.slice(query.skip, reach), tripCount + transferCount + correctionCount, query.page, query.limit),
    };
  }

  async listYards(query: ListYardsQueryDto) {
    const or = searchAcross(query.search, ['name']);
    const where: Prisma.YardWhereInput = { active: true, ...(query.kind ? { kind: query.kind } : {}), ...(or ? { OR: or } : {}) };
    const [yards, total] = await Promise.all([
      this.prisma.yard.findMany({
        where,
        include: { _count: { select: { vehicles: true } } },
        skip: query.skip,
        take: query.limit,
        orderBy: [{ kind: 'asc' }, { name: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.yard.count({ where }),
    ]);
    const items = yards.map((y) => ({ id: y.id, name: y.name, kind: y.kind, vehiclesParked: y._count.vehicles }));
    return buildPaginatedResponse(items, total, query.page, query.limit);
  }

  private async assertUniqueName(name: string, exceptId?: string) {
    const clash = await this.prisma.yard.findFirst({
      where: { active: true, name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { id: { not: exceptId } } : {}) },
      select: { id: true },
    });
    if (clash) throw new ConflictException({ error: ERROR_CODES.YARD_EXISTS, message: `There is already a yard called ${name}.` });
  }

  async createYard(actor: Actor, dto: CreateYardDto) {
    const name = dto.name.trim();
    if (!name) throw new UnprocessableEntityException({ error: ERROR_CODES.REASON_REQUIRED, message: 'Enter a yard name' });
    await this.assertUniqueName(name);
    const yard = await this.prisma.$transaction(async (tx) => {
      const created = await tx.yard.create({ data: { name, kind: dto.kind ?? 'PARKING' } });
      await this.core.audit(tx, { action: 'YARD_ADDED', detail: `${name} added`, actorId: actor.id, yardId: created.id });
      return created;
    });
    return { id: yard.id, name: yard.name, kind: yard.kind };
  }

  async renameYard(actor: Actor, id: string, dto: RenameYardDto) {
    const name = dto.name.trim();
    if (!name) throw new UnprocessableEntityException({ error: ERROR_CODES.REASON_REQUIRED, message: 'Enter a yard name' });
    const before = await this.findYard(id, false);
    if (before.name === name) return { id: before.id, name: before.name, kind: before.kind };
    await this.assertUniqueName(name, id);
    const yard = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.yard.update({ where: { id }, data: { name } });
      await this.core.audit(tx, { action: 'YARD_RENAMED', detail: `${before.name} renamed ${name}`, actorId: actor.id, yardId: id });
      return updated;
    });
    return { id: yard.id, name: yard.name, kind: yard.kind };
  }

  /**
   * Soft delete: yards stay referenced by old journeys, so they are deactivated, never dropped. Only while no vehicle is
   * recorded there, and one parking yard always stays.
   */
  async removeYard(actor: Actor, id: string) {
    const yard = await this.findYard(id, false);
    const [parked, staged] = await Promise.all([
      this.prisma.vehicle.findMany({ where: { currentYardId: id }, select: { regNumber: true }, take: 50 }),
      this.prisma.deliveryTrip.count({ where: { stagingBayId: id, status: { in: ACTIVE_TRIP_STATUSES } } }),
    ]);
    if (parked.length > 0) {
      throw new ConflictException({ error: ERROR_CODES.YARD_IN_USE, message: `${yard.name} still has ${parked.map((v) => v.regNumber).join(', ')}; move ${parked.length === 1 ? 'it' : 'them'} first.` });
    }
    if (staged > 0) {
      throw new ConflictException({ error: ERROR_CODES.YARD_IN_USE, message: `${yard.name} still has ${staged} active trip(s) staged.` });
    }
    if (yard.kind === 'PARKING' && (await this.prisma.yard.count({ where: { active: true, kind: 'PARKING' } })) <= 1) {
      throw new ConflictException({ error: ERROR_CODES.LAST_YARD, message: 'Keep at least one yard.' });
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.yard.update({ where: { id }, data: { active: false } });
      await this.core.audit(tx, { action: 'YARD_REMOVED', detail: `${yard.name} removed`, actorId: actor.id, yardId: id });
    });
    return { id, removed: true };
  }

  private vehicleWhere(query: ListVehiclesQueryDto): Prisma.VehicleWhereInput {
    const or = searchAcross(query.search, ['regNumber', 'model']);
    return {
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

  private async findYard(id: string, parkingOnly: boolean) {
    const yard = await this.prisma.yard.findFirst({ where: { id, active: true, ...(parkingOnly ? { kind: 'PARKING' as const } : {}) } });
    if (!yard) throw new NotFoundException({ error: ERROR_CODES.YARD_NOT_FOUND, message: `Yard ${id} does not exist` });
    return yard;
  }
}
