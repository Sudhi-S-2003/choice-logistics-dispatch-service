import { Injectable, NotFoundException, ConflictException, ForbiddenException } from '@nestjs/common';
import { Prisma, TripStatus } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { TripCoreService } from '../trips/trip-core.service';
import { DutyMoveGuardService } from '../trips/duty-move-guard.service';
import { MarkLoadedDto, FlagLoadLineDto, LoadingTripsQueryDto, MoveTripDutyDto } from './dto/security.dto';
import { RequestUser } from '../../common/decorators/current-user.decorator';
import { PERMISSIONS } from '../../common/constants/permissions.constant';
import { searchAcross } from '../../common/dto/list-query';
import { Actor } from '../dispatch/dispatch.service';
import { buildPaginatedResponse } from '../../common/dto/pagination.dto';
import { ERROR_CODES, KAFKA_EVENTS, PRE_RELEASE_STATUSES } from '../../common/constants/business.constants';
import { dec, toNumber } from '../../common/utils/money.util';
import { countOf, plural } from '../../common/utils/plural.util';

/**
 * Separation of duties: the load is checked by security, not by the desk that billed it. By name, so the supervisor's
 * wildcard does not count: a supervisor who also holds Security acts as Security to check a load.
 */
export function assertActsAsSecurity(user: RequestUser) {
  if (!user.permissions?.includes(PERMISSIONS.GATE_CHECK)) {
    throw new ForbiddenException({ error: ERROR_CODES.GATE_ROLE_REQUIRED, message: 'Only security can check and sign off a load.' });
  }
}

/**
 * Step 2 of secure dispatch: physical gate check of every order line loaded onto the truck.
 */
@Injectable()
export class SecurityService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly core: TripCoreService,
    private readonly dutyMoves: DutyMoveGuardService,
  ) {}

  private assertLoadCheckHolder(trip: { tripNumber: string; securityId: string | null }, actor: Actor) {
    if (trip.securityId && trip.securityId !== actor.id) {
      throw new ConflictException({
        error: ERROR_CODES.LOAD_CHECK_CLAIMED,
        message: `The load check of ${trip.tripNumber} is claimed by someone else; ask them to hand it over`,
        details: { securityId: trip.securityId },
      });
    }
  }

  /** Takes a free load check. Conditional, so two guards at one truck cannot both hold it. */
  private async holdLoadCheck(trip: { id: string; tripNumber: string; securityId: string | null }, actor: Actor) {
    this.assertLoadCheckHolder(trip, actor);
    if (trip.securityId) return;
    const taken = await this.prisma.deliveryTrip.updateMany({ where: { id: trip.id, securityId: null }, data: { securityId: actor.id } });
    if (taken.count === 0) {
      const current = await this.prisma.deliveryTrip.findUnique({ where: { id: trip.id }, select: { securityId: true } });
      this.assertLoadCheckHolder({ tripNumber: trip.tripNumber, securityId: current?.securityId ?? null }, actor);
    }
  }

  /** Security claims a trip's load check before starting it. Claiming your own claim again is a no-op. */
  async claimLoadCheck(actor: Actor, tripId: string, companyId: string) {
    const trip = await this.core.findCompanyTripOrThrow(tripId, companyId);
    this.core.assertTripStatus(trip, [TripStatus.LOADING]);
    await this.holdLoadCheck(trip, actor);
    return { tripId: trip.id, tripNumber: trip.tripNumber, securityId: actor.id };
  }

  /**
   * Moves a load check when auth-staff-service closes a handover: only for an open request, by its receiver or the
   * supervisor. Idempotent on the trip and the receiver, and only from the person named, so a late retry cannot take it from someone else.
   */
  async moveLoadCheck(user: RequestUser, tripId: string, companyId: string, dto: MoveTripDutyDto) {
    const trip = await this.core.findCompanyTripOrThrow(tripId, companyId);
    await this.dutyMoves.assertBackedByHandover(user, 'LOAD_CHECK', trip.id, companyId, dto);
    if (trip.securityId === dto.toUserId) return { tripId: trip.id, tripNumber: trip.tripNumber, securityId: dto.toUserId };
    this.core.assertTripStatus(trip, [TripStatus.LOADING]);
    await this.prisma.$transaction(async (tx) => {
      const moved = await tx.deliveryTrip.updateMany({
        where: { id: trip.id, status: TripStatus.LOADING, securityId: dto.fromUserId },
        data: { securityId: dto.toUserId },
      });
      if (moved.count !== 1) {
        throw new ConflictException({ error: ERROR_CODES.DUTY_HOLDER_CHANGED, message: `The load check of ${trip.tripNumber} is no longer with the person handing it over` });
      }
      await this.core.publish(tx, KAFKA_EVENTS.TRIP_DUTY_MOVED, trip.id, {
        tripId: trip.id,
        duty: 'LOAD_CHECK',
        fromUserId: dto.fromUserId,
        toUserId: dto.toUserId,
        handoverId: dto.handoverId,
        by: user.id,
      });
    });
    return { tripId: trip.id, tripNumber: trip.tripNumber, securityId: dto.toUserId };
  }

  /** Trips on the bay: loading first, then load-checked (a flag can still reopen one), oldest first. */
  async loadingTrips(companyId: string, query: LoadingTripsQueryDto) {
    const or = searchAcross(query.search, ['tripNumber', 'routeName']);
    const where: Prisma.DeliveryTripWhereInput = {
      companyId,
      status: { in: PRE_RELEASE_STATUSES },
      ...(query.vehicleId ? { vehicleId: query.vehicleId } : {}),
      ...(query.driverId ? { driverId: query.driverId } : {}),
      ...(or ? { OR: or } : {}),
    };
    const [trips, total] = await Promise.all([
      this.prisma.deliveryTrip.findMany({
        where,
        include: {
          vehicle: true,
          stagingBay: true,
          stops: { where: { status: { in: ['PENDING', 'RECHECK'] } }, include: { lines: { select: { loaded: true, flagged: true } } } },
        },
        skip: query.skip,
        take: query.limit,
        // The enum sorts as declared: LOADING before LOAD_CHECKED
        orderBy: [{ status: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.deliveryTrip.count({ where }),
    ]);

    const items = trips.map((t) => {
      const lines = t.stops.flatMap((s) => s.lines);
      return {
        tripId: t.id,
        tripNumber: t.tripNumber,
        status: t.status,
        vehicleReg: t.vehicle.regNumber,
        driverId: t.driverId,
        securityId: t.securityId,
        routeName: t.routeName,
        stagingBay: t.stagingBay?.name ?? null,
        orderCount: t.stops.length,
        recheckCount: t.stops.filter((s) => s.status === 'RECHECK').length,
        linesLoaded: lines.filter((l) => l.loaded).length,
        linesTotal: lines.length,
        flaggedLines: lines.filter((l) => l.flagged).length,
        loadCheckedBy: t.loadCheckedBy,
        loadCheckedAt: t.loadCheckedAt?.toISOString() ?? null,
        createdAt: t.createdAt.toISOString(),
      };
    });
    return buildPaginatedResponse(items, total, query.page, query.limit);
  }

  /** The stop on a truck, for security. The other company's order reads as not found. */
  private async findStopForGate(orderId: string, companyId: string) {
    const stop = await this.core.findLiveStop(orderId);
    if (!stop) throw new ConflictException({ error: ERROR_CODES.NOT_LOADING, message: 'This order is not on a truck that is loading.' });
    this.core.assertStopInCompany(stop, companyId);
    return stop;
  }

  async markLoaded(actor: Actor, orderId: string, companyId: string, dto: MarkLoadedDto) {
    const stop = await this.findStopForGate(orderId, companyId);
    this.assertLoadCheckHolder(stop.trip, actor);
    if (stop.trip.status !== TripStatus.LOADING) {
      throw new ConflictException({ error: ERROR_CODES.NOT_LOADING, message: `${stop.orderNo} is not on a truck that is loading.` });
    }
    if (stop.status !== 'PENDING') {
      throw new ConflictException({
        error: ERROR_CODES.TRIP_INVALID_STATE,
        message: `${stop.orderNo} is ${stop.status === 'RECHECK' ? 'with the godown for a recheck' : stop.status}; it cannot be ticked now.`,
      });
    }

    const lineIds = new Set(stop.lines.map((l) => l.orderLineId));
    const unknown = dto.lineIds.filter((id) => !lineIds.has(id));
    if (unknown.length > 0) {
      throw new NotFoundException({ error: ERROR_CODES.LINE_NOT_FOUND, message: `${stop.orderNo} has no ${plural(unknown.length, 'line')} ${unknown.join(', ')}` });
    }

    // The first tick claims the load check; after that only its holder works it
    await this.holdLoadCheck(stop.trip, actor);

    const now = new Date();
    await this.prisma.tripStopLine.updateMany({
      where: { stopId: stop.id, orderLineId: { in: dto.lineIds } },
      data: dto.loaded
        ? { loaded: true, loadedBy: actor.id, loadedAt: now, flagged: false, flagIssue: null, flagReason: null, foundQty: null }
        : { loaded: false, loadedBy: null, loadedAt: null },
    });

    // Two counts, not the stop's lines
    const [linesLoaded, linesTotal] = await Promise.all([
      this.prisma.tripStopLine.count({ where: { stopId: stop.id, loaded: true } }),
      this.prisma.tripStopLine.count({ where: { stopId: stop.id } }),
    ]);
    return { orderId, tripId: stop.tripId, linesLoaded, linesTotal };
  }

  /**
   * One line short, missing or damaged: the whole order goes back to the godown. Held here at once, every tick cleared;
   * order-sales moves the order to RECHECK on the event. An order already invoiced cannot be flagged: billing takes it
   * off the truck instead.
   */
  async flagLine(actor: Actor, orderId: string, companyId: string, dto: FlagLoadLineDto) {
    const stop = await this.findStopForGate(orderId, companyId);
    this.assertLoadCheckHolder(stop.trip, actor);
    if (stop.invoiceNo) {
      throw new ConflictException({
        error: ERROR_CODES.ORDER_LOCKED,
        message: `${stop.orderNo} is already invoiced as ${stop.invoiceNo} (returned to the depot); it can no longer be flagged. Take it off the truck instead if it should not go.`,
      });
    }
    if (!PRE_RELEASE_STATUSES.includes(stop.trip.status) || stop.status !== 'PENDING') {
      throw new ConflictException({ error: ERROR_CODES.NOT_LOADING, message: `${stop.orderNo} is not on a truck being checked.` });
    }
    const line = stop.lines.find((l) => l.orderLineId === dto.lineId);
    if (!line) {
      throw new NotFoundException({ error: ERROR_CODES.LINE_NOT_FOUND, message: `${stop.orderNo} has no line ${dto.lineId}` });
    }

    const issue = dto.issue ?? 'DAMAGED';
    const qty = toNumber(line.qty);
    if (issue === 'SHORT' && dec(dto.foundQty ?? 0).gte(line.qty)) {
      throw new ConflictException({ error: ERROR_CODES.NOT_SHORT, message: `${dto.foundQty} is not short of the ${qty} ${line.uom} on the pick list.` });
    }
    const note = dto.reason.trim();
    const what =
      issue === 'MISSING'
        ? `${line.itemName} missing — ${qty} ${line.uom} not on the truck`
        : issue === 'SHORT'
          ? `${line.itemName} short — ${dto.foundQty} of ${qty} ${line.uom} on the truck`
          : `${line.itemName} damaged`;
    const reason = `Security: ${what}. ${note}`;

    await this.prisma.$transaction(async (tx) => {
      await tx.tripStopLine.updateMany({ where: { stopId: stop.id }, data: { loaded: false, loadedBy: null, loadedAt: null } });
      await tx.tripStopLine.update({
        where: { id: line.id },
        data: { flagged: true, flagIssue: issue, flagReason: note, foundQty: dto.foundQty === undefined ? null : dec(dto.foundQty) },
      });
      await tx.tripStop.update({ where: { id: stop.id }, data: { status: 'RECHECK', statusNote: reason } });
      if (stop.trip.status === TripStatus.LOAD_CHECKED) {
        await this.core.moveStatus(tx, stop.trip, TripStatus.LOADING, { loadCheckedAt: null, loadCheckedBy: null });
      }
      await this.core.audit(tx, {
        action: 'LOAD_LINE_FLAGGED',
        detail: `${stop.trip.tripNumber}: ${what}. ${note}`,
        actorId: actor.id,
        companyId: stop.trip.companyId,
        tripId: stop.tripId,
        orderId,
      });
      await this.core.publish(tx, KAFKA_EVENTS.LOAD_FLAGGED, stop.tripId, {
        tripId: stop.tripId,
        orderId,
        lineId: dto.lineId,
        issue,
        reason,
        by: actor.id,
      });
    });

    return { orderId, tripId: stop.tripId, lineId: dto.lineId, issue, status: 'RECHECK', stopStatus: 'RECHECK', tripStatus: TripStatus.LOADING, message: `${stop.orderNo} sent back to the godown for recheck.` };
  }

  async signOff(actor: Actor, tripId: string, companyId: string) {
    const trip = await this.core.findCompanyTripOrThrow(tripId, companyId);
    this.assertLoadCheckHolder(trip, actor);
    if (trip.status !== TripStatus.LOADING) {
      throw new ConflictException({
        error: ERROR_CODES.TRIP_INVALID_STATE,
        message: `${trip.tripNumber} is ${trip.status === TripStatus.LOAD_CHECKED ? 'already load-checked' : 'not loading'}.`,
      });
    }

    const recheck = trip.stops.filter((s) => s.status === 'RECHECK');
    const live = trip.stops.filter((s) => s.status === 'PENDING');
    const unloaded = live.flatMap((s) => s.lines.filter((l) => !l.loaded).map((l) => ({ orderNo: s.orderNo, lineId: l.orderLineId, sku: l.sku })));
    if (live.length + recheck.length === 0 || recheck.length > 0 || unloaded.length > 0) {
      throw new ConflictException({
        error: ERROR_CODES.LOAD_CHECK_INCOMPLETE,
        message:
          live.length + recheck.length === 0
            ? `${trip.tripNumber} has no orders.`
            : recheck.length > 0
              ? `${recheck.map((s) => `${s.orderNo} (recheck)`).join(', ')} must be back on the truck first.`
              : `Tick every line first: ${[...new Set(unloaded.map((u) => u.orderNo))].join(', ')}.`,
        details: { recheckOrders: recheck.map((s) => s.orderId), unloadedLines: unloaded },
      });
    }

    const now = new Date();
    const reg = trip.vehicle.regNumber;
    await this.prisma.$transaction(async (tx) => {
      await this.core.moveStatus(tx, trip, TripStatus.LOAD_CHECKED, { loadCheckedBy: actor.id, loadCheckedAt: now, securityId: trip.securityId ?? actor.id });
      for (const s of live) {
        await this.core.audit(tx, {
          action: 'LOAD_CHECKED',
          detail: `${countOf(s.lines.length, 'line')} checked on ${reg} (${trip.tripNumber} stop ${s.priority})`,
          actorId: actor.id,
          companyId: trip.companyId,
          tripId: trip.id,
          orderId: s.orderId,
        });
      }
      await this.core.audit(tx, {
        action: 'TRIP_LOAD_CHECKED',
        detail: `${trip.tripNumber} on ${reg}: load check signed off, ${countOf(live.length, 'order')}; ready for billing to release`,
        actorId: actor.id,
        companyId: trip.companyId,
        tripId: trip.id,
      });
      await this.core.publish(tx, KAFKA_EVENTS.TRIP_LOAD_CHECKED, trip.id, {
        tripId: trip.id,
        tripNumber: trip.tripNumber,
        loadCheckedBy: actor.id,
        orders: live.map((s) => ({ orderId: s.orderId, lineIds: s.lines.map((l) => l.orderLineId) })),
      });
    });

    return {
      tripId: trip.id,
      tripNumber: trip.tripNumber,
      status: TripStatus.LOAD_CHECKED,
      loadCheckedBy: actor.id,
      loadCheckedAt: now.toISOString(),
      message: `${trip.tripNumber} load checked. Billing can release it now.`,
    };
  }
}
