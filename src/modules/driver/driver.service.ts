import {
  Injectable,
  NotFoundException,
  ConflictException,
  ForbiddenException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma, TripStatus, VehicleStatus } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { MediaStorageService } from '../../infrastructure/storage/media-storage.service';
import { TripCoreService } from '../trips/trip-core.service';
import { StartTripDto, DeliverOrderDto, CompleteTripDto, CollectionDto, MyTripsQueryDto } from './dto/driver.dto';
import { RequestUser } from '../../common/decorators/current-user.decorator';
import { assertCompanyAllowed } from '../../common/utils/company-access.util';
import { isWildcard, PERMISSIONS } from '../../common/constants/permissions.constant';
import { DispatchService } from '../dispatch/dispatch.service';
import { StopPapersService } from '../trips/stop-papers.service';
import { boundedList } from '../../common/dto/bounded-list';
import { dateRange } from '../../common/dto/list-query';
import { inList } from '../../common/utils/bounded';
import { COLLECTION_MODES, ERROR_CODES, KAFKA_EVENTS } from '../../common/constants/business.constants';
import { dec, formatInr, toNumber, ZERO } from '../../common/utils/money.util';
import { countOf, plural } from '../../common/utils/plural.util';
import { toDbDate } from '../../common/utils/date.util';

// "8.5241,76.9366", or as the driver's screen writes it: "8.5241° N, 76.9366° E (±12 m)"
const GEO = /^\s*(-?\d{1,2}(?:\.\d+)?)(?:° N)?\s*,\s*(-?\d{1,3}(?:\.\d+)?)(?:° E)?(?: \(±\d+ m\))?\s*$/;
const NO_YARD = 'No yard recorded';

/** The position as numbers when the text reads as one; the text is kept either way. */
export function parseGeo(text: string | null) {
  const m = text ? GEO.exec(text) : null;
  return m && Math.abs(Number(m[1])) <= 90 && Math.abs(Number(m[2])) <= 180 ? { geoLat: dec(m[1]), geoLng: dec(m[2]) } : {};
}

/**
 * Driver Mobile Run Engine: run-sheet, starting odometer, tamper-proof POD, on-road collections
 * and trip closure.
 */
@Injectable()
export class DriverService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly media: MediaStorageService,
    private readonly core: TripCoreService,
    private readonly dispatch: DispatchService,
    private readonly papers: StopPapersService,
  ) {}

  async myTrips(user: RequestUser, query: MyTripsQueryDto) {
    const createdAt = dateRange(query.from, query.to);
    const where: Prisma.DeliveryTripWhereInput = {
      driverId: user.id,
      companyId: { in: inList(user.companies) },
      status: query.status?.length ? { in: query.status as TripStatus[] } : { not: TripStatus.CANCELLED },
      ...(createdAt ? { createdAt } : {}),
    };
    // By cursor or to a fixed depth on (createdAt, id), index [driverId, createdAt desc, id desc]
    const { rows: trips, pagination, nextCursor } = await boundedList(
      query,
      { sortBy: 'createdAt', sortOrder: 'desc', date: true },
      where,
      (args) => this.prisma.deliveryTrip.findMany({ ...args, include: { vehicle: true } }),
      (args) => this.prisma.deliveryTrip.count(args),
    );
    const stops = await this.core.liveStopCounts(trips.map((t) => t.id));
    const items = trips.map((t) => ({
      tripId: t.id,
      tripNumber: t.tripNumber,
      status: t.status,
      vehicleReg: t.vehicle.regNumber,
      routeName: t.routeName,
      stopCount: stops.get(t.id) ?? 0,
      canStart: t.status === TripStatus.STAGED,
      createdAt: t.createdAt.toISOString(),
      startedAt: t.startedAt?.toISOString() ?? null,
      closedAt: t.closedAt?.toISOString() ?? null,
    }));
    return { items, pagination, nextCursor };
  }

  /**
   * Run-sheet: stops in priority order with call links, payment terms and amounts to collect.
   */
  async runSheet(user: RequestUser, tripId: string) {
    const trip = await this.core.findTripOrThrow(tripId);
    this.assertMayView(user, trip);
    const named = await this.dispatch.withNames(this.core.toTripView(trip));
    const view = { ...named, stops: await this.dispatch.withDocuments(named.stops) };
    const toCollect = trip.stops
      .filter((s) => s.status === 'PENDING')
      .reduce((acc, s) => acc.plus(s.collectable), ZERO);
    return {
      ...view,
      minStartOdometer: toNumber(trip.vehicle.currentOdometer),
      recordedYardId: trip.vehicle.currentYardId,
      pendingStops: trip.stops.filter((s) => s.status === 'PENDING').length,
      amountToCollect: toNumber(toCollect),
    };
  }

  async startTrip(user: RequestUser, tripId: string, dto: StartTripDto) {
    const trip = await this.core.findTripOrThrow(tripId);
    this.assertDriver(user, trip);
    if (trip.status === TripStatus.LOADING || trip.status === TripStatus.LOAD_CHECKED) {
      throw new ConflictException({ error: ERROR_CODES.NOT_RELEASED, message: `${trip.tripNumber} is not released yet: security checks the load, then billing releases it with the invoices.` });
    }
    if (trip.status !== TripStatus.STAGED) {
      throw new ConflictException({ error: ERROR_CODES.TRIP_INVALID_STATE, message: `${trip.tripNumber} has already started.` });
    }
    // Every stop with its papers (D-N6): asked after the state, so a replay of a start that went through still reads "already started"
    const stops = trip.stops.filter((s) => s.status === 'PENDING');
    const checked = await this.papers.assertPapers(stops, `${trip.tripNumber} cannot start yet`);

    const odometer = dec(dto.startOdometer);
    if (odometer.lt(trip.vehicle.currentOdometer)) {
      throw new UnprocessableEntityException({
        error: ERROR_CODES.ODOMETER_INVALID,
        message: `Starting odometer ${odometer.toFixed(1)} km must be at least the vehicle's current recorded odometer of ${trip.vehicle.currentOdometer.toFixed(1)} km`,
        details: {
          vehicleId: trip.vehicle.id,
          regNumber: trip.vehicle.regNumber,
          currentOdometer: toNumber(trip.vehicle.currentOdometer),
          submittedOdometer: toNumber(odometer),
        },
      });
    }
    const yard = await this.findYard(dto.takenFromYardId);
    const recordedYardId = trip.vehicle.currentYardId;
    // A vehicle with no yard on record, taken from one, differs from the record too
    const mismatch = recordedYardId !== yard.id;
    const km = odometer.toFixed(1);
    const recorded = recordedYardId ? await this.prisma.yard.findUnique({ where: { id: recordedYardId }, select: { name: true } }) : null;
    const mismatchText = `${trip.vehicle.regNumber} recorded at ${recorded?.name ?? NO_YARD}, taken from ${yard.name} (${trip.tripNumber})`;

    const startedAt = new Date();
    await this.prisma.$transaction(async (tx) => {
      await this.core.moveStatus(tx, trip, TripStatus.OUT_FOR_DELIVERY, {
        startOdometer: odometer,
        takenFromYardId: yard.id,
        recordedYardId,
        yardMismatch: mismatch,
        startedAt,
      });
      // The numbers that came after the release travel with the stop: the invoice number Tally gave (0.2.0 step 4-2), the IRN and
      // the e-Way Bill. The trip's papers print them, Part B follows them
      await this.papers.stamp(tx, checked);
      await tx.vehicle.update({
        where: { id: trip.vehicle.id },
        // Its yard stays on record until it parks: the board shows it on the road, and the yard cannot be removed under it
        data: { status: VehicleStatus.ON_TRIP },
      });
      await this.core.recordVehicleEvent(tx, {
        vehicleId: trip.vehicle.id,
        eventType: 'TRIP_STARTED',
        tripId: trip.id,
        fromYardId: yard.id,
        odometer,
        byUserId: user.id,
      });
      if (mismatch) {
        await this.core.recordVehicleEvent(tx, {
          vehicleId: trip.vehicle.id,
          eventType: 'YARD_MISMATCH',
          tripId: trip.id,
          fromYardId: recordedYardId,
          toYardId: yard.id,
          byUserId: user.id,
          reason: mismatchText,
        });
        await this.core.audit(tx, {
          action: 'YARD_MISMATCH',
          detail: mismatchText,
          actorId: user.id,
          companyId: trip.companyId,
          tripId: trip.id,
          vehicleId: trip.vehicle.id,
          yardId: yard.id,
        });
      }
      for (const s of stops) {
        await this.core.audit(tx, { action: 'OUT_FOR_DELIVERY', detail: `${trip.tripNumber} departed at ${km} km`, actorId: user.id, companyId: trip.companyId, tripId: trip.id, orderId: s.orderId });
      }
      // Trip-level entry after the per-order ones, as for the release, so the newest-first log leads with it
      await this.core.audit(tx, {
        action: 'TRIP_STARTED',
        detail: `${trip.tripNumber} left on ${trip.vehicle.regNumber} at ${km} km with ${countOf(stops.length, 'stop')}; taken from ${yard.name}`,
        actorId: user.id,
        companyId: trip.companyId,
        tripId: trip.id,
      });
      await this.core.publish(tx, KAFKA_EVENTS.TRIP_STARTED, trip.id, {
        tripId: trip.id,
        tripNumber: trip.tripNumber,
        vehicleReg: trip.vehicle.regNumber,
        // The trip's driver: assertDriver has made sure it is the caller
        driverId: trip.driverId,
        orderIds: stops.map((s) => s.orderId),
        startOdometer: toNumber(odometer),
        startedAt: startedAt.toISOString(),
      });
    });

    return {
      tripId: trip.id,
      status: TripStatus.OUT_FOR_DELIVERY,
      startedAt: startedAt.toISOString(),
      yardMismatch: mismatch,
    };
  }

  /**
   * POD: mandatory photo and receiver; the geotag goes along when the phone has one. COD collections must equal the
   * amount due, and a stop with nothing due collects nothing. Idempotent on sourceRequestId per driver: a retry after a lost
   * reply returns the first success, not 409 already DELIVERED.
   */
  async deliver(user: RequestUser, orderId: string, dto: DeliverOrderDto) {
    if (dto.sourceRequestId) {
      const repeat = await this.deliveredBefore(user, orderId, dto.sourceRequestId);
      if (repeat) return repeat;
    }
    try {
      return await this.deliverOnce(user, orderId, dto);
    } catch (err) {
      // The same delivery raced on another connection: the stop flip or the unique key refused it, and the winner's POD is the answer
      if (dto.sourceRequestId && (err instanceof ConflictException || (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002'))) {
        const winner = await this.deliveredBefore(user, orderId, dto.sourceRequestId);
        if (winner) return winner;
      }
      throw err;
    }
  }

  /** The success this driver already got for this request, or null. The same key on another order is refused. */
  private async deliveredBefore(user: RequestUser, orderId: string, sourceRequestId: string) {
    const pod = await this.prisma.proofOfDelivery.findUnique({
      where: { driverId_sourceRequestId: { driverId: user.id, sourceRequestId } },
      include: { collections: { select: { amount: true } } },
    });
    if (!pod) return null;
    if (pod.orderId !== orderId) {
      throw new ConflictException({ error: ERROR_CODES.REQUEST_ID_REUSED, message: 'This request id was already used for another delivery.' });
    }
    return this.deliveredResult(orderId, pod.deliveredAt, user.id, pod.collections.reduce((acc, c) => acc.plus(c.amount), ZERO));
  }

  private deliveredResult(orderId: string, deliveredAt: Date, driverId: string, collected: Prisma.Decimal) {
    return { orderId, status: 'DELIVERED', deliveredAt: deliveredAt.toISOString(), deliveredByDriverId: driverId, collected: toNumber(collected) };
  }

  private async deliverOnce(user: RequestUser, orderId: string, dto: DeliverOrderDto) {
    const stop = await this.core.findLiveStop(orderId);
    if (!stop) {
      // The supervisor may have taken the stop off the trip meanwhile: a delivery syncing late from a phone that was offline
      const returned = await this.prisma.tripStop.findFirst({ where: { orderId, status: 'RETURNED_TO_DEPOT' }, orderBy: { updatedAt: 'desc' }, select: { orderNo: true } });
      if (returned) throw new ConflictException({ error: ERROR_CODES.NOT_ON_TRIP, message: `${returned.orderNo} is no longer on your trip: the supervisor returned it to the depot.` });
      throw new NotFoundException({ error: ERROR_CODES.STOP_NOT_FOUND, message: `Order ${orderId} is not on any active trip` });
    }
    this.assertDriver(user, stop.trip);
    this.core.assertTripStatus(stop.trip, [TripStatus.OUT_FOR_DELIVERY]);
    if (stop.status !== 'PENDING') {
      throw new ConflictException({ error: ERROR_CODES.TRIP_INVALID_STATE, message: `${stop.orderNo} is already ${stop.status}` });
    }
    // A stop added on the road may still wait for a paper (D-N6); a delivery that waited offline goes through when it is there
    const papered = await this.papers.assertPapers([stop], `${stop.orderNo} cannot be delivered yet`);

    if (!this.media.isImageReference(dto.podPhotoUrl)) {
      throw new UnprocessableEntityException({
        error: ERROR_CODES.POD_PHOTO_MANDATORY,
        message: 'A proof-of-delivery photo is mandatory before completing the delivery',
      });
    }
    const receiverName = dto.receiverName.trim();
    if (!receiverName) {
      throw new UnprocessableEntityException({ error: ERROR_CODES.RECEIVER_REQUIRED, message: 'Enter who received the goods' });
    }
    const geo = dto.geo?.trim() || null;
    const notes = dto.notes?.trim() || null;

    const collection = dto.collection ?? [];
    this.assertCollectionPermissions(user, collection);
    this.assertCheques(collection);
    const collected = collection.reduce((acc, c) => acc.plus(dec(c.amount)), ZERO);
    if (stop.collectable.isZero() && collected.gt(0)) {
      throw new UnprocessableEntityException({ error: ERROR_CODES.NOTHING_DUE, message: 'This stop is on credit; nothing to collect.' });
    }
    if (stop.collectable.gt(0) && !collected.equals(stop.collectable)) {
      throw new UnprocessableEntityException({
        error: ERROR_CODES.COLLECTION_MISMATCH,
        message: collected.lt(stop.collectable)
          ? `Collect ${formatInr(stop.collectable)} before completing this stop (${formatInr(collected)} entered).`
          : `Collected ${formatInr(collected)} is more than the ${formatInr(stop.collectable)} due.`,
        details: { amountDue: toNumber(stop.collectable), collected: toNumber(collected) },
      });
    }

    // By the trip's id, which GET /logistics/photos checks against the caller's book (0.2.0 F4)
    const folder = stop.tripId;
    // The photos first, then one transaction. A store that fails is 503 STORAGE_UNAVAILABLE with nothing recorded (the stop stays
    // PENDING); photos kept for a delivery that is then not recorded are removed again (12 Dec 2026)
    const kept: string[] = [];
    const deliveredAt = new Date();
    let podPhotoUrl: string;
    let stored: typeof collection;
    try {
      podPhotoUrl = await this.media.store(dto.podPhotoUrl, folder, `pod-${stop.orderNo}`, ERROR_CODES.POD_PHOTO_MANDATORY);
      kept.push(podPhotoUrl);
      stored = [];
      // One at a time, so a failure leaves no write still running behind the clean-up
      for (const [i, c] of collection.entries()) {
        if (c.mode !== 'CHEQUE') {
          stored.push(c);
          continue;
        }
        const photoUrl = await this.media.store(c.photoUrl, folder, `cheque-${stop.orderNo}-${i + 1}`, ERROR_CODES.CHEQUE_PHOTO_MANDATORY);
        kept.push(photoUrl);
        stored.push({ ...c, photoUrl });
      }
    } catch (err) {
      await this.media.discard(kept);
      throw err;
    }

    try {
      await this.prisma.$transaction(async (tx) => {
        const res = await tx.tripStop.updateMany({
          where: { id: stop.id, status: 'PENDING' },
          data: { status: 'DELIVERED', deliveredAt },
        });
        if (res.count !== 1) {
          throw new ConflictException({ error: ERROR_CODES.TRIP_INVALID_STATE, message: `${stop.orderNo} was updated concurrently` });
        }
        // A stop added on the road, or one whose number came after the start, takes it now (0.2.0 step 4-2), with its IRN and e-Way Bill
        await this.papers.stamp(tx, papered);
        await tx.proofOfDelivery.create({
          data: {
            stopId: stop.id,
            tripId: stop.tripId,
            orderId,
            driverId: user.id,
            receiverName,
            podPhotoUrl,
            geo,
            ...parseGeo(geo),
            notes,
            deliveredAt,
            sourceRequestId: dto.sourceRequestId ?? null,
            collections: {
              create: stored.map((c) => ({
                tripId: stop.tripId,
                mode: c.mode,
                amount: dec(c.amount),
                reference: c.reference ?? null,
                bankName: c.bankName ?? null,
                chequeDate: c.chequeDate ? toDbDate(c.chequeDate) : null,
                photoUrl: c.photoUrl ?? null,
              })),
            },
          },
        });
        const cheques = stored
          .filter((c) => c.mode === 'CHEQUE')
          .map((c) => `cheque ${c.reference}, ${c.bankName}, dated ${c.chequeDate}`);
        await this.core.audit(tx, {
          action: 'DELIVERED',
          detail: `Received by ${receiverName}; POD photo captured${collected.gt(0) ? `; ${formatInr(collected)} collected` : ''}${cheques.length ? ` (${cheques.join('; ')}; cheque photo captured)` : ''}`,
          actorId: user.id,
          companyId: stop.trip.companyId,
          tripId: stop.tripId,
          orderId,
        });
        // customer-receivables mints the DELIVERY receipt; order-sales marks the order DELIVERED
        await this.core.publish(tx, KAFKA_EVENTS.DELIVERED, stop.tripId, {
          tripId: stop.tripId,
          orderId,
          deliveredByDriverId: user.id,
          receiverName,
          podPhotoUrl,
          notes,
          geo,
          deliveredAt: deliveredAt.toISOString(),
          collection: stored.map((c) => ({
            mode: c.mode,
            amount: c.amount,
            reference: c.reference,
            bankName: c.bankName,
            chequeDate: c.chequeDate,
            photoUrl: c.photoUrl,
          })),
        });
      });
    } catch (err) {
      await this.media.discard(kept);
      throw err;
    }

    return this.deliveredResult(orderId, deliveredAt, user.id, collected);
  }

  async completeTrip(user: RequestUser, tripId: string, dto: CompleteTripDto) {
    const trip = await this.core.findTripOrThrow(tripId);
    this.assertDriver(user, trip);
    this.core.assertTripStatus(trip, [TripStatus.OUT_FOR_DELIVERY]);

    const pending = trip.stops.filter((s) => s.status === 'PENDING');
    if (pending.length > 0) {
      throw new ConflictException({
        error: ERROR_CODES.TRIP_HAS_PENDING_STOPS,
        message: `${countOf(pending.length, 'stop')} ${plural(pending.length, 'is', 'are')} still pending delivery: ${pending.map((s) => s.orderNo).join(', ')}. Deliver ${plural(pending.length, 'it', 'them')} or ask the supervisor to remove ${plural(pending.length, 'it', 'them')}.`,
        details: { pendingOrderIds: pending.map((s) => s.orderId) },
      });
    }

    const start = trip.startOdometer ?? trip.vehicle.currentOdometer;
    const end = dec(dto.endOdometer);
    if (end.lte(start)) {
      throw new UnprocessableEntityException({
        error: ERROR_CODES.ODOMETER_INVALID,
        message: `End reading must be greater than the start reading of ${start.toFixed(1)} km`,
        details: { startOdometer: toNumber(start), submittedOdometer: toNumber(end) },
      });
    }

    const totals = await this.prisma.deliveryCollection.groupBy({
      by: ['mode'],
      where: { tripId: trip.id },
      _sum: { amount: true },
      _count: { _all: true },
      orderBy: { mode: 'asc' },
      take: COLLECTION_MODES.length,
    });
    const sum = (mode: string) => dec(totals.find((t) => t.mode === mode)?._sum.amount ?? 0);
    const cash = sum('CASH');
    const upi = sum('UPI');
    const cheque = sum('CHEQUE');
    const distance = end.minus(start);
    const chequeCount = totals.find((t) => t.mode === 'CHEQUE')?._count._all ?? 0;

    const closedAt = new Date();
    await this.prisma.$transaction(async (tx) => {
      const yard = await this.core.holdParkingYard(tx, dto.parkedAtYardId);
      await this.core.moveStatus(tx, trip, TripStatus.TRIP_CLOSED, {
        endOdometer: end,
        totalDistance: distance,
        parkedAtYardId: yard.id,
        closedAt,
        cashCollected: cash,
        upiCollected: upi,
        chequeCollected: cheque,
      });
      await tx.vehicle.update({
        where: { id: trip.vehicle.id },
        data: { status: VehicleStatus.AVAILABLE, currentOdometer: end, currentYardId: yard.id },
      });
      await this.core.recordVehicleEvent(tx, {
        vehicleId: trip.vehicle.id,
        eventType: 'TRIP_CLOSED',
        tripId: trip.id,
        toYardId: yard.id,
        odometer: end,
        byUserId: user.id,
        reason: `${distance.toFixed(1)} km`,
      });
      await this.core.audit(tx, {
        action: 'TRIP_CLOSED',
        detail: `${trip.tripNumber} closed; ${distance.toFixed(1)} km; parked at ${yard.name}`,
        actorId: user.id,
        companyId: trip.companyId,
        tripId: trip.id,
      });
      await this.core.publish(tx, KAFKA_EVENTS.TRIP_CLOSED, trip.id, {
        tripId: trip.id,
        tripNumber: trip.tripNumber,
        driverId: trip.driverId,
        collectorId: trip.collectorId,
        totalDistance: toNumber(distance),
        cashCollected: toNumber(cash),
        upiCollected: toNumber(upi),
        chequeCollected: toNumber(cheque),
        chequeCount,
        closedAt: closedAt.toISOString(),
      });
    });

    return {
      tripId: trip.id,
      status: TripStatus.TRIP_CLOSED,
      startOdometer: toNumber(start),
      endOdometer: toNumber(end),
      totalDistance: toNumber(distance),
      closedAt: closedAt.toISOString(),
      cashCollected: toNumber(cash),
      upiCollected: toNumber(upi),
      chequeCollected: toNumber(cheque),
      chequeCount,
      // Cash and cheques go to the collector if one was named, else the billing counter (POST /counter/handover)
      handoverTo: trip.collectorId ?? 'BILLING_COUNTER',
    };
  }

  // ---------------------------------------------------------------------------

  /** Starting, delivering and closing are the trip's own driver's. No one acts for them, the supervisor included. */
  private assertDriver(user: RequestUser, trip: { driverId: string; tripNumber: string; companyId: string }) {
    // These routes carry no X-Company-Id: the trip names its book, and the token must allow it
    assertCompanyAllowed(trip.companyId, user.companies);
    if (trip.driverId !== user.id) {
      throw new ForbiddenException({ error: ERROR_CODES.NOT_TRIP_DRIVER, message: `${trip.tripNumber} is assigned to another driver.` });
    }
  }

  /** Reading a run sheet is wider: the supervisor follows a trip on the road. */
  private assertMayView(user: RequestUser, trip: { driverId: string; tripNumber: string; companyId: string }) {
    assertCompanyAllowed(trip.companyId, user.companies);
    const perms = user.permissions ?? [];
    if (trip.driverId !== user.id && !isWildcard(perms) && !perms.includes(PERMISSIONS.TRIP_OVERRIDE)) {
      throw new ForbiddenException({ error: ERROR_CODES.NOT_TRIP_DRIVER, message: `${trip.tripNumber} is assigned to another driver.` });
    }
  }

  private assertCollectionPermissions(user: RequestUser, collection: CollectionDto[]) {
    const perms = user.permissions ?? [];
    const has = (p: string) => isWildcard(perms) || perms.includes(p);
    if (collection.some((c) => c.mode === 'CASH' || c.mode === 'UPI') && !has(PERMISSIONS.CASH_COLLECT)) {
      throw new ForbiddenException(`Operation requires permission: ${PERMISSIONS.CASH_COLLECT}`);
    }
    if (collection.some((c) => c.mode === 'CHEQUE') && !has(PERMISSIONS.CHEQUE_PHOTO_UPLOAD)) {
      throw new ForbiddenException(`Operation requires permission: ${PERMISSIONS.CHEQUE_PHOTO_UPLOAD}`);
    }
  }

  private assertCheques(collection: CollectionDto[]) {
    for (const c of collection.filter((x) => x.mode === 'CHEQUE')) {
      if (!/^\d{6}$/.test(c.reference?.trim() ?? '') || !c.bankName?.trim() || !c.chequeDate) {
        throw new UnprocessableEntityException({
          error: ERROR_CODES.CHEQUE_DETAILS_REQUIRED,
          message: 'Cheques need the 6-digit cheque number, the bank and the cheque date',
        });
      }
      if (!this.media.isImageReference(c.photoUrl)) {
        throw new UnprocessableEntityException({
          error: ERROR_CODES.CHEQUE_PHOTO_MANDATORY,
          message: 'A photo of the cheque is mandatory',
        });
      }
    }
  }

  private async findYard(id: string) {
    const yard = await this.prisma.yard.findFirst({ where: { id, active: true, kind: 'PARKING' } });
    if (!yard) throw new NotFoundException({ error: ERROR_CODES.YARD_NOT_FOUND, message: `Parking yard ${id} does not exist` });
    return yard;
  }
}
