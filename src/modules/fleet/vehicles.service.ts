import { ConflictException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { Prisma, Vehicle, VehicleOwnership, VehicleStatus } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { StaffReaderService } from '../../infrastructure/readers/staff-reader.service';
import { TripCoreService } from '../trips/trip-core.service';
import { Actor } from '../dispatch/dispatch.service';
import { boundedList, COUNT_CAP } from '../../common/dto/bounded-list';
import { dateRange } from '../../common/dto/list-query';
import { buildPaginatedResponse } from '../../common/dto/pagination.dto';
import { ERROR_CODES } from '../../common/constants/business.constants';
import { addDays, businessToday, fromDbDate, toDbDate } from '../../common/utils/date.util';
import { toNumber } from '../../common/utils/money.util';
import {
  CorrectMaintenanceDto,
  CreateVehicleDto,
  EndMaintenanceDto,
  ExpiringDocumentsQueryDto,
  StartMaintenanceDto,
  UpdateVehicleDocumentDto,
  UpdateVehicleDto,
  VehicleDatesQueryDto,
  VehicleDocumentDto,
  VehicleFieldsDto,
  VehicleReasonDto,
} from './dto/fleet.dto';
import { LATEST_PAPER, PAPER_DUE_DAYS, readPapersInForce } from './vehicle-papers';

// A vehicle's papers, read whole for its page: six kinds and their renewals
const MAX_PAPERS = 200;

/**
 * An Indian registration in one written form: state, district, series and number joined by hyphens ("KL-01-AB-1234",
 * "KL-07-1234" without a series), or the Bharat series ("22-BH-1234-AB"). Spaces, hyphens and case as typed do not
 * matter. null when it is not a registration number.
 */
export function normaliseRegNumber(input: string): string | null {
  const compact = input.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const bh = /^(\d{2})BH(\d{4})([A-Z]{1,2})$/.exec(compact);
  if (bh) return `${bh[1]}-BH-${bh[2]}-${bh[3]}`;
  const std = /^([A-Z]{2})(\d{1,2})([A-Z]{0,3})(\d{1,4})$/.exec(compact);
  if (!std) return null;
  const [, state, district, series, number] = std;
  return [state, district.padStart(2, '0'), series, number.padStart(4, '0')].filter(Boolean).join('-');
}

const inr = (n: number) => `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const km = (n: number) => `${n.toLocaleString('en-IN', { maximumFractionDigits: 1 })} km`;

/**
 * The vehicle master: add and edit vehicles, retire and reinstate them, their stays in the workshop and their papers.
 * Every change is a vehicle history event and an audit line. logistics:vehicle_manage for writes; the reads follow the
 * fleet's own (dispatch:manifest_assign, logistics:fleet_manage).
 */
@Injectable()
export class VehicleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly core: TripCoreService,
    private readonly staff: StaffReaderService,
  ) {}

  // ---------------------------------------------------------------- the vehicle

  async create(actor: Actor, dto: CreateVehicleDto) {
    const fields = this.fields(dto);
    await this.assertRegFree(fields.regNumber);
    try {
      const vehicle = await this.prisma.$transaction(async (tx) => {
        const yard = await this.core.holdParkingYard(tx, dto.yardId);
        const created = await tx.vehicle.create({
          data: { ...fields, currentOdometer: dto.currentOdometer, currentYardId: yard.id, status: VehicleStatus.AVAILABLE, active: true },
        });
        await this.core.recordVehicleEvent(tx, { vehicleId: created.id, eventType: 'ADDED', toYardId: yard.id, odometer: dto.currentOdometer, byUserId: actor.id });
        await this.core.audit(tx, {
          action: 'VEHICLE_ADDED',
          detail: `${created.regNumber} added: ${created.model}, ${fields.ownership === VehicleOwnership.HIRED ? `hired from ${fields.ownerName}` : 'own'}, at ${yard.name}, ${km(dto.currentOdometer)}`,
          actorId: actor.id,
          vehicleId: created.id,
          yardId: yard.id,
        });
        return created;
      });
      return this.detail(vehicle.id);
    } catch (err) {
      throw this.uniqueClash(err, fields.regNumber);
    }
  }

  async update(actor: Actor, id: string, dto: UpdateVehicleDto) {
    const before = await this.findVehicle(id);
    const fields = this.fields(dto);
    if (fields.regNumber !== before.regNumber) {
      if ((await this.journeys(id, 1)) > 0) {
        throw new ConflictException({
          error: ERROR_CODES.REG_NUMBER_LOCKED,
          message: `${before.regNumber} has trips or transfers on record, so its registration cannot change. Retire it and add the vehicle again if it was re-registered.`,
        });
      }
      await this.assertRegFree(fields.regNumber, id);
    }
    const odometerBefore = toNumber(before.currentOdometer);
    const odometerReason = dto.odometerReason?.trim() || null;
    if (dto.currentOdometer < odometerBefore && !odometerReason) {
      throw new UnprocessableEntityException({
        error: ERROR_CODES.ODOMETER_INVALID,
        message: `${before.regNumber} reads ${km(odometerBefore)}. Say why the reading goes down to ${km(dto.currentOdometer)}.`,
      });
    }
    const changes = [
      fields.regNumber !== before.regNumber && `registration ${before.regNumber} → ${fields.regNumber}`,
      fields.model !== before.model && `model ${before.model} → ${fields.model}`,
      fields.payloadCapacity !== toNumber(before.payloadCapacity) && `payload ${toNumber(before.payloadCapacity)} → ${fields.payloadCapacity} kg`,
      fields.ownership !== before.ownership && `ownership ${before.ownership} → ${fields.ownership}`,
      (fields.ownerName ?? null) !== before.ownerName && `owner ${before.ownerName ?? '—'} → ${fields.ownerName ?? '—'}`,
      (fields.fuelType ?? null) !== before.fuelType && `fuel ${before.fuelType ?? '—'} → ${fields.fuelType ?? '—'}`,
      dto.currentOdometer !== odometerBefore && `odometer ${km(odometerBefore)} → ${km(dto.currentOdometer)}${odometerReason ? ` (${odometerReason})` : ''}`,
    ].filter((c): c is string => !!c);
    if (changes.length === 0) return this.detail(id);
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.vehicle.update({ where: { id }, data: { ...fields, currentOdometer: dto.currentOdometer } });
        await this.core.recordVehicleEvent(tx, { vehicleId: id, eventType: 'EDITED', odometer: dto.currentOdometer, reason: odometerReason, byUserId: actor.id });
        await this.core.audit(tx, { action: 'VEHICLE_EDITED', detail: `${fields.regNumber}: ${changes.join('; ')}`, actorId: actor.id, vehicleId: id });
      });
    } catch (err) {
      throw this.uniqueClash(err, fields.regNumber);
    }
    return this.detail(id);
  }

  /** The vehicle page: its fields, where it is, its open workshop stay and its papers in force. */
  async detail(id: string) {
    const vehicle = await this.prisma.vehicle.findUnique({
      where: { id },
      include: {
        currentYard: true,
        maintenance: { where: { endedAt: null }, orderBy: [{ startedAt: 'desc' }, { id: 'desc' }], take: 1 },
      },
    });
    if (!vehicle) throw new NotFoundException({ error: ERROR_CODES.VEHICLE_NOT_FOUND, message: `Vehicle ${id} does not exist` });
    const journeys = await this.journeys(id, COUNT_CAP + 1);
    const papers = (await readPapersInForce(this.prisma, [id])).get(id) ?? [];
    const open = vehicle.maintenance[0];
    const names = await this.staff.namesOf([open?.startedBy]);
    return {
      ...this.view(vehicle),
      yardName: vehicle.currentYard?.name ?? null,
      // Counted no further than the page shows ("1,000+")
      journeys: Math.min(journeys, COUNT_CAP),
      journeysCapped: journeys > COUNT_CAP,
      maintenance: open
        ? {
            id: open.id,
            reason: open.reason,
            startedAt: open.startedAt.toISOString(),
            startedBy: names.get(open.startedBy) ?? open.startedBy,
            expectedBackOn: fromDbDate(open.expectedBackOn),
            workshop: open.workshop,
          }
        : null,
      papers,
    };
  }

  async retire(actor: Actor, id: string, dto: VehicleReasonDto) {
    const reason = this.reasonOf(dto.reason, 'Say why the vehicle is retired');
    const vehicle = await this.findVehicle(id);
    if (!vehicle.active) throw new ConflictException({ error: ERROR_CODES.VEHICLE_RETIRED, message: `${vehicle.regNumber} is already retired.` });
    if (vehicle.status === VehicleStatus.MAINTENANCE) {
      throw new ConflictException({ error: ERROR_CODES.VEHICLE_IN_MAINTENANCE, message: `${vehicle.regNumber} is in the workshop. End its maintenance first.` });
    }
    await this.prisma.$transaction(async (tx) => {
      // Behind the vehicle's row lock: not on an open trip or a transfer in transit
      await this.core.assertFree(tx, vehicle, null);
      await tx.vehicle.update({ where: { id }, data: { active: false, retiredAt: new Date(), retiredReason: reason } });
      await this.core.recordVehicleEvent(tx, { vehicleId: id, eventType: 'RETIRED', reason, odometer: vehicle.currentOdometer, byUserId: actor.id });
      await this.core.audit(tx, { action: 'VEHICLE_RETIRED', detail: `${vehicle.regNumber} retired: ${reason}`, actorId: actor.id, vehicleId: id });
    });
    return this.detail(id);
  }

  async reinstate(actor: Actor, id: string, dto: VehicleReasonDto) {
    const reason = this.reasonOf(dto.reason, 'Say why the vehicle is back in service');
    const vehicle = await this.findVehicle(id);
    if (vehicle.active) throw new ConflictException({ error: ERROR_CODES.VEHICLE_ACTIVE, message: `${vehicle.regNumber} is already in service.` });
    await this.prisma.$transaction(async (tx) => {
      await tx.vehicle.update({ where: { id }, data: { active: true, retiredAt: null, retiredReason: null } });
      await this.core.recordVehicleEvent(tx, { vehicleId: id, eventType: 'REINSTATED', reason, odometer: vehicle.currentOdometer, byUserId: actor.id });
      await this.core.audit(tx, { action: 'VEHICLE_REINSTATED', detail: `${vehicle.regNumber} back in service: ${reason}`, actorId: actor.id, vehicleId: id });
    });
    return this.detail(id);
  }

  // ---------------------------------------------------------------- the workshop

  async startMaintenance(actor: Actor, id: string, dto: StartMaintenanceDto) {
    const reason = this.reasonOf(dto.reason, 'Say why the vehicle goes to the workshop');
    const vehicle = await this.findVehicle(id);
    if (!vehicle.active) throw new ConflictException({ error: ERROR_CODES.VEHICLE_RETIRED, message: `${vehicle.regNumber} is retired.` });
    if (dto.expectedBackOn && dto.expectedBackOn < businessToday()) {
      throw new UnprocessableEntityException({ error: ERROR_CODES.DATE_INVALID, message: 'The expected return is in the past.' });
    }
    await this.prisma.$transaction(async (tx) => {
      await this.core.assertFree(tx, vehicle, null);
      // Read again behind the lock: two people starting at once start it once
      const now = await tx.vehicle.findUniqueOrThrow({ where: { id } });
      if (now.status === VehicleStatus.MAINTENANCE) {
        throw new ConflictException({ error: ERROR_CODES.VEHICLE_IN_MAINTENANCE, message: `${vehicle.regNumber} is already in the workshop.` });
      }
      await tx.vehicleMaintenance.create({
        data: {
          vehicleId: id,
          reason,
          startedBy: actor.id,
          startOdometer: now.currentOdometer,
          expectedBackOn: dto.expectedBackOn ? toDbDate(dto.expectedBackOn) : null,
          workshop: dto.workshop?.trim() || null,
        },
      });
      await tx.vehicle.update({ where: { id }, data: { status: VehicleStatus.MAINTENANCE } });
      await this.core.recordVehicleEvent(tx, { vehicleId: id, eventType: 'MAINTENANCE_STARTED', reason, odometer: now.currentOdometer, byUserId: actor.id });
      await this.core.audit(tx, {
        action: 'VEHICLE_MAINTENANCE_STARTED',
        detail: `${vehicle.regNumber} to the workshop${dto.workshop?.trim() ? ` (${dto.workshop.trim()})` : ''}: ${reason}${dto.expectedBackOn ? `; back by ${dto.expectedBackOn}` : ''}`,
        actorId: actor.id,
        vehicleId: id,
      });
    });
    return this.detail(id);
  }

  async endMaintenance(actor: Actor, id: string, dto: EndMaintenanceDto) {
    const vehicle = await this.findVehicle(id);
    const open = await this.prisma.vehicleMaintenance.findFirst({ where: { vehicleId: id, endedAt: null }, orderBy: [{ startedAt: 'desc' }, { id: 'desc' }] });
    if (!open || vehicle.status !== VehicleStatus.MAINTENANCE) {
      throw new ConflictException({ error: ERROR_CODES.NOT_IN_MAINTENANCE, message: `${vehicle.regNumber} is not in the workshop.` });
    }
    const reading = toNumber(vehicle.currentOdometer);
    if (dto.odometer < reading) {
      throw new UnprocessableEntityException({ error: ERROR_CODES.ODOMETER_INVALID, message: `${vehicle.regNumber} went in at ${km(reading)}; the reading cannot be lower.` });
    }
    const workshop = dto.workshop?.trim() || open.workshop;
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM vehicles WHERE id = ${id}::uuid FOR UPDATE`;
      const ended = await tx.vehicleMaintenance.updateMany({
        where: { id: open.id, endedAt: null },
        data: { endedAt: new Date(), endedBy: actor.id, endOdometer: dto.odometer, cost: dto.cost ?? null, workshop, note: dto.note?.trim() || null },
      });
      if (ended.count !== 1) throw new ConflictException({ error: ERROR_CODES.NOT_IN_MAINTENANCE, message: `${vehicle.regNumber} is not in the workshop.` });
      await tx.vehicle.update({ where: { id }, data: { status: VehicleStatus.AVAILABLE, currentOdometer: dto.odometer } });
      await this.core.recordVehicleEvent(tx, { vehicleId: id, eventType: 'MAINTENANCE_ENDED', reason: dto.note?.trim() || null, odometer: dto.odometer, byUserId: actor.id });
      await this.core.audit(tx, {
        action: 'VEHICLE_MAINTENANCE_ENDED',
        detail: `${vehicle.regNumber} back from the workshop${workshop ? ` (${workshop})` : ''} at ${km(dto.odometer)}${dto.cost != null ? `, ${inr(dto.cost)}` : ''}`,
        actorId: actor.id,
        vehicleId: id,
      });
    });
    return this.detail(id);
  }

  /** The vehicle's open stay with this id, or 404 / 409 (ended, cancelled, or another vehicle's). */
  private async openStay(vehicleId: string, stayId: string, regNumber: string) {
    const stay = await this.prisma.vehicleMaintenance.findFirst({ where: { id: stayId, vehicleId } });
    if (!stay) throw new NotFoundException({ error: ERROR_CODES.MAINTENANCE_NOT_FOUND, message: 'This workshop stay is not on the vehicle\'s record.' });
    if (stay.endedAt) {
      throw new ConflictException({ error: ERROR_CODES.NOT_IN_MAINTENANCE, message: `This stay of ${regNumber} is already ${stay.cancelledAt ? 'cancelled' : 'over'}: only an open stay can be changed.` });
    }
    return stay;
  }

  /**
   * Corrects an open stay: the work, the workshop and the expected return (today or later). When it went in and the reading
   * stay as recorded. An audit line names what changed; nothing changed writes nothing.
   */
  async correctMaintenance(actor: Actor, id: string, stayId: string, dto: CorrectMaintenanceDto) {
    const reason = this.reasonOf(dto.reason, 'Say what the work is');
    const vehicle = await this.findVehicle(id);
    const stay = await this.openStay(id, stayId, vehicle.regNumber);
    const expectedBackOn = dto.expectedBackOn || null;
    const workshop = dto.workshop?.trim() || null;
    const before = fromDbDate(stay.expectedBackOn);
    if (expectedBackOn && expectedBackOn !== before && expectedBackOn < businessToday()) {
      throw new UnprocessableEntityException({ error: ERROR_CODES.DATE_INVALID, message: 'The expected return is in the past.' });
    }
    const changes = [
      reason !== stay.reason ? `work "${stay.reason}" to "${reason}"` : null,
      workshop !== stay.workshop ? `workshop ${stay.workshop ?? 'none'} to ${workshop ?? 'none'}` : null,
      expectedBackOn !== before ? `expected back ${before ?? 'not set'} to ${expectedBackOn ?? 'not set'}` : null,
    ].filter((c): c is string => !!c);
    if (!changes.length) return this.detail(id);
    await this.prisma.$transaction(async (tx) => {
      // Only while still open: an end or a cancel at the same moment wins, and this is refused
      const done = await tx.vehicleMaintenance.updateMany({
        where: { id: stayId, vehicleId: id, endedAt: null },
        data: { reason, workshop, expectedBackOn: expectedBackOn ? toDbDate(expectedBackOn) : null },
      });
      if (done.count !== 1) throw new ConflictException({ error: ERROR_CODES.NOT_IN_MAINTENANCE, message: `${vehicle.regNumber} is no longer in the workshop on this stay.` });
      await this.core.audit(tx, { action: 'VEHICLE_MAINTENANCE_CORRECTED', detail: `${vehicle.regNumber} workshop stay corrected: ${changes.join('; ')}`, actorId: actor.id, vehicleId: id });
    });
    return this.detail(id);
  }

  /**
   * Cancels an open stay entered by mistake, with a reason: the stay is closed as cancelled (no end reading, no cost) and
   * the vehicle is free again at the reading it went in with. Behind the vehicle's row lock, so a cancel and an end at the
   * same moment do one thing.
   */
  async cancelMaintenance(actor: Actor, id: string, stayId: string, dto: VehicleReasonDto) {
    const reason = this.reasonOf(dto.reason, 'Say why the stay is cancelled');
    const vehicle = await this.findVehicle(id);
    await this.openStay(id, stayId, vehicle.regNumber);
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM vehicles WHERE id = ${id}::uuid FOR UPDATE`;
      const now = new Date();
      const cancelled = await tx.vehicleMaintenance.updateMany({
        where: { id: stayId, vehicleId: id, endedAt: null },
        data: { endedAt: now, endedBy: actor.id, cancelledAt: now, cancelReason: reason },
      });
      if (cancelled.count !== 1) throw new ConflictException({ error: ERROR_CODES.NOT_IN_MAINTENANCE, message: `${vehicle.regNumber} is no longer in the workshop on this stay.` });
      const current = await tx.vehicle.findUniqueOrThrow({ where: { id } });
      // The open stay was what kept it in the workshop; a vehicle no longer MAINTENANCE keeps its status
      if (current.status === VehicleStatus.MAINTENANCE) await tx.vehicle.update({ where: { id }, data: { status: VehicleStatus.AVAILABLE } });
      await this.core.recordVehicleEvent(tx, { vehicleId: id, eventType: 'MAINTENANCE_CANCELLED', reason, odometer: current.currentOdometer, byUserId: actor.id });
      await this.core.audit(tx, { action: 'VEHICLE_MAINTENANCE_CANCELLED', detail: `${vehicle.regNumber} workshop stay cancelled, the vehicle is free again: ${reason}`, actorId: actor.id, vehicleId: id });
    });
    return this.detail(id);
  }

  /** How many trips and transfers the vehicle has on record, at most `take` of each. */
  private async journeys(id: string, take: number): Promise<number> {
    const [trips, transfers] = await Promise.all([
      this.prisma.deliveryTrip.count({ where: { vehicleId: id }, orderBy: { vehicleId: 'asc' }, take }),
      this.prisma.vehicleTransfer.count({ where: { vehicleId: id }, orderBy: { vehicleId: 'asc' }, take }),
    ]);
    return trips + transfers;
  }

  /** Every stay in the workshop, newest first: by cursor or to a fixed depth on (startedAt, id), or those begun in from/to. */
  async maintenanceHistory(id: string, query: VehicleDatesQueryDto) {
    await this.findVehicle(id);
    const startedAt = dateRange(query.from, query.to);
    const where: Prisma.VehicleMaintenanceWhereInput = { vehicleId: id, ...(startedAt ? { startedAt } : {}) };
    const { rows, pagination, nextCursor } = await boundedList(
      query,
      { sortBy: 'startedAt', sortOrder: 'desc', date: true },
      where,
      (args) => this.prisma.vehicleMaintenance.findMany(args),
      (args) => this.prisma.vehicleMaintenance.count(args),
    );
    const names = await this.staff.namesOf(rows.flatMap((r) => [r.startedBy, r.endedBy]));
    const items = rows.map((r) => ({
      id: r.id,
      reason: r.reason,
      startedAt: r.startedAt.toISOString(),
      startedBy: names.get(r.startedBy) ?? r.startedBy,
      startOdometer: toNumber(r.startOdometer),
      expectedBackOn: fromDbDate(r.expectedBackOn),
      endedAt: r.endedAt?.toISOString() ?? null,
      endedBy: r.endedBy ? (names.get(r.endedBy) ?? r.endedBy) : null,
      endOdometer: r.endOdometer === null ? null : toNumber(r.endOdometer),
      workshop: r.workshop,
      cost: r.cost === null ? null : toNumber(r.cost),
      note: r.note,
      cancelledAt: r.cancelledAt?.toISOString() ?? null,
      cancelReason: r.cancelReason,
    }));
    return { items, pagination, nextCursor };
  }

  // ---------------------------------------------------------------- the papers

  /** A vehicle's papers, newest validity first within each kind; `inForce` marks the latest of each kind. */
  async documents(id: string) {
    await this.findVehicle(id);
    const rows = await this.prisma.vehicleDocument.findMany({
      where: { vehicleId: id, removedAt: null },
      orderBy: [{ kind: 'asc' }, { validUntil: 'desc' }, { id: 'desc' }],
      take: MAX_PAPERS,
    });
    const today = businessToday();
    const soon = addDays(today, PAPER_DUE_DAYS);
    const seen = new Set<string>();
    const names = await this.staff.namesOf(rows.map((r) => r.createdBy));
    return {
      items: rows.map((r) => {
        const inForce = !seen.has(r.kind);
        seen.add(r.kind);
        const validUntil = fromDbDate(r.validUntil)!;
        return {
          id: r.id,
          kind: r.kind,
          number: r.number,
          validFrom: fromDbDate(r.validFrom),
          validUntil,
          note: r.note,
          addedBy: names.get(r.createdBy) ?? r.createdBy,
          addedAt: r.createdAt.toISOString(),
          inForce,
          expired: validUntil < today,
          dueSoon: validUntil >= today && validUntil <= soon,
        };
      }),
    };
  }

  async addDocument(actor: Actor, id: string, dto: VehicleDocumentDto) {
    const vehicle = await this.findVehicle(id);
    const number = this.paperNumber(dto.number);
    this.assertPaperDates(dto.validFrom, dto.validUntil);
    await this.prisma.$transaction(async (tx) => {
      const created = await tx.vehicleDocument.create({
        data: {
          vehicleId: id,
          kind: dto.kind,
          number,
          validFrom: dto.validFrom ? toDbDate(dto.validFrom) : null,
          validUntil: toDbDate(dto.validUntil),
          note: dto.note?.trim() || null,
          createdBy: actor.id,
        },
      });
      await this.core.audit(tx, { action: 'VEHICLE_PAPER_ADDED', detail: `${vehicle.regNumber}: ${dto.kind} ${number} valid until ${dto.validUntil}`, actorId: actor.id, vehicleId: id });
      return created;
    });
    return this.documents(id);
  }

  async updateDocument(actor: Actor, id: string, documentId: string, dto: UpdateVehicleDocumentDto) {
    const vehicle = await this.findVehicle(id);
    const before = await this.findPaper(id, documentId);
    const number = this.paperNumber(dto.number);
    this.assertPaperDates(dto.validFrom, dto.validUntil);
    await this.prisma.$transaction(async (tx) => {
      await tx.vehicleDocument.update({
        where: { id: documentId },
        data: { number, validFrom: dto.validFrom ? toDbDate(dto.validFrom) : null, validUntil: toDbDate(dto.validUntil), note: dto.note?.trim() || null },
      });
      await this.core.audit(tx, {
        action: 'VEHICLE_PAPER_CORRECTED',
        detail: `${vehicle.regNumber}: ${before.kind} ${before.number} (until ${fromDbDate(before.validUntil)}) corrected to ${number} until ${dto.validUntil}`,
        actorId: actor.id,
        vehicleId: id,
      });
    });
    return this.documents(id);
  }

  /** A wrong entry leaves the list with its reason; the row stays for the audit. */
  async removeDocument(actor: Actor, id: string, documentId: string, dto: VehicleReasonDto) {
    const reason = this.reasonOf(dto.reason, 'Say why the paper is removed');
    const vehicle = await this.findVehicle(id);
    const paper = await this.findPaper(id, documentId);
    await this.prisma.$transaction(async (tx) => {
      await tx.vehicleDocument.update({ where: { id: documentId }, data: { removedAt: new Date(), removedBy: actor.id, removedReason: reason } });
      await this.core.audit(tx, { action: 'VEHICLE_PAPER_REMOVED', detail: `${vehicle.regNumber}: ${paper.kind} ${paper.number} removed: ${reason}`, actorId: actor.id, vehicleId: id });
    });
    return this.documents(id);
  }

  /**
   * Papers in force (the latest of each kind) of vehicles in service that run out within `withinDays`, run-out ones
   * first. One look at each kind of paper of each vehicle in service, the latest alone: the fleet bounds it, so it may be a
   * numbered page with a total.
   */
  async expiring(query: ExpiringDocumentsQueryDto) {
    const today = businessToday();
    const until = addDays(today, query.withinDays);
    const inForce = Prisma.sql`vehicles v CROSS JOIN ${LATEST_PAPER(Prisma.sql`v.id`)} WHERE v.active AND p."validUntil" <= ${until}::date`;
    const [rows, counted] = await Promise.all([
      this.prisma.$queryRaw<{ id: string; vehicleId: string; kind: string; number: string; validUntil: Date; regNumber: string; model: string }[]>`
        SELECT p.id, p."vehicleId", p.kind::text AS kind, p.number, p."validUntil", v."regNumber", v.model
          FROM ${inForce}
         ORDER BY p."validUntil" ASC, p.id ASC
         LIMIT ${query.limit} OFFSET ${query.skip}`,
      this.prisma.$queryRaw<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM ${inForce} LIMIT 1`,
    ]);
    const items = rows.map((r) => {
      const validUntil = fromDbDate(r.validUntil)!;
      return { id: r.id, vehicleId: r.vehicleId, regNumber: r.regNumber, model: r.model, kind: r.kind, number: r.number, validUntil, expired: validUntil < today };
    });
    return buildPaginatedResponse(items, counted[0]?.n ?? 0, query.page, query.limit);
  }

  // ---------------------------------------------------------------- helpers

  /** The answer the list and the page share. */
  view(v: Vehicle) {
    return {
      id: v.id,
      regNumber: v.regNumber,
      model: v.model,
      payloadCapacity: toNumber(v.payloadCapacity),
      currentOdometer: toNumber(v.currentOdometer),
      status: v.status,
      currentYardId: v.currentYardId,
      active: v.active,
      retiredAt: v.retiredAt?.toISOString() ?? null,
      retiredReason: v.retiredReason,
      ownership: v.ownership,
      ownerName: v.ownerName,
      fuelType: v.fuelType,
    };
  }

  private fields(dto: VehicleFieldsDto) {
    const regNumber = normaliseRegNumber(dto.regNumber);
    if (!regNumber) {
      throw new UnprocessableEntityException({ error: ERROR_CODES.REG_NUMBER_INVALID, message: `${dto.regNumber.trim()} is not a registration number (for example KL-01-AB-1234 or 22-BH-1234-AB).` });
    }
    const model = dto.model.trim();
    if (!model) throw new UnprocessableEntityException({ error: ERROR_CODES.REASON_REQUIRED, message: 'Enter the vehicle model' });
    const ownerName = dto.ownership === VehicleOwnership.HIRED ? dto.ownerName?.trim() || '' : null;
    if (ownerName === '') throw new UnprocessableEntityException({ error: ERROR_CODES.OWNER_NAME_REQUIRED, message: 'A hired vehicle needs its owner\'s name.' });
    return { regNumber, model, payloadCapacity: dto.payloadCapacity, ownership: dto.ownership, ownerName, fuelType: dto.fuelType ?? null };
  }

  private async assertRegFree(regNumber: string, exceptId?: string) {
    const clash = await this.prisma.vehicle.findFirst({ where: { regNumber, ...(exceptId ? { id: { not: exceptId } } : {}) }, select: { active: true } });
    if (clash) {
      throw new ConflictException({ error: ERROR_CODES.VEHICLE_EXISTS, message: `${regNumber} is already on the fleet${clash.active ? '' : ' (retired: reinstate it instead)'}.` });
    }
  }

  /** Two people adding the same registration at once: the unique index answers for the second. */
  private uniqueClash(err: unknown, regNumber: string) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return new ConflictException({ error: ERROR_CODES.VEHICLE_EXISTS, message: `${regNumber} is already on the fleet.` });
    }
    return err;
  }

  private reasonOf(value: string, message: string) {
    const reason = value.trim();
    if (!reason) throw new UnprocessableEntityException({ error: ERROR_CODES.REASON_REQUIRED, message });
    return reason;
  }

  private paperNumber(value: string) {
    const number = value.trim().toUpperCase();
    if (!number) throw new UnprocessableEntityException({ error: ERROR_CODES.REASON_REQUIRED, message: 'Enter the paper\'s number' });
    return number;
  }

  private assertPaperDates(validFrom: string | undefined, validUntil: string) {
    if (validFrom && validFrom > validUntil) {
      throw new UnprocessableEntityException({ error: ERROR_CODES.DOCUMENT_DATES_INVALID, message: 'Valid from must be on or before valid until.' });
    }
  }

  private async findVehicle(id: string) {
    const vehicle = await this.prisma.vehicle.findUnique({ where: { id } });
    if (!vehicle) throw new NotFoundException({ error: ERROR_CODES.VEHICLE_NOT_FOUND, message: `Vehicle ${id} does not exist` });
    return vehicle;
  }

  private async findPaper(vehicleId: string, id: string) {
    const paper = await this.prisma.vehicleDocument.findFirst({ where: { id, vehicleId, removedAt: null } });
    if (!paper) throw new NotFoundException({ error: ERROR_CODES.DOCUMENT_NOT_FOUND, message: 'That paper is not on this vehicle.' });
    return paper;
  }
}
