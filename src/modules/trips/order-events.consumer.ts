import { HttpException, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EachMessagePayload } from 'kafkajs';
import { TripStatus } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { KafkaConsumerService, RetryingConsumer } from '../../infrastructure/messaging/kafka-consumer.service';
import { ERROR_CODES, KAFKA_EVENTS, KAFKA_TOPICS, NOT_LOADABLE_ORDER_STATUSES, PRE_RELEASE_STATUSES } from '../../common/constants/business.constants';
import { TripCoreService } from './trip-core.service';
import { StopAssemblerService } from './stop-assembler.service';
import { invoiceText } from '../../common/utils/invoice-number.util';

/**
 * A trip being released (409 TRIP_RELEASING), or a trip or stop that changed under this event (409 TRIP_INVALID_STATE: released
 * between the read and the write, or a second delivery that lost), is no refusal: the event is tried again until it settles, then
 * applies to what the trip is by then (0.2.0 F10; step 5-11b). Parking would take any 4xx as a refusal and park it at once, so a
 * revoke during a release never reached its stop; as 503 it is waited out with the outage backoff instead (parked-events.ts).
 */
export function settlingAsOutage(err: unknown): unknown {
  if (!(err instanceof HttpException) || err.getStatus() !== 409) return err;
  const body = err.getResponse() as { error?: string; message?: string };
  if (body?.error !== ERROR_CODES.TRIP_RELEASING && body?.error !== ERROR_CODES.TRIP_INVALID_STATE) return err;
  return new ServiceUnavailableException({ error: body.error, message: `${body.message ?? body.error} (tried again)` });
}

/** The hold's reasons as a stop note. They carry "below cost" or "below minimum margin", never a figure. */
function holdNote(reasons: unknown, fallback: string): string {
  const text = Array.isArray(reasons) ? reasons.filter((r) => typeof r === 'string').join('; ') : '';
  return text || fallback;
}

const ADJUSTED_HOLD_NOTE: Record<string, string> = {
  PENDING_INVENTORY: 'Edited: the changed lines are with the godown',
  RECHECK: 'Edited during a recheck',
  CREDIT_HOLD: 'Edited: credit needs the supervisor',
  PRICE_HOLD: 'Edited: prices need the supervisor',
  DISCREPANCY_FLAGGED: 'With billing for a discrepancy',
  DRAFT: 'Edited back to a draft',
};

/**
 * Keeps trip stops in step with order-sales-service (order-lifecycle-events). A stop is held (RECHECK) whenever its order
 * is not ready for the truck, and only choice.order.verified releases it; order-sales publishes that both when the godown
 * verifies and when an order leaves a hold already picked, so every hold has a way out:
 *  - choice.order.revoked / cancelled / credit_rejected / price_rejected -> stop taken off its unreleased trip
 *  - choice.order.recheck_requested     -> stop held, checklist reset, trip back to LOADING
 *  - choice.order.credit_hold           -> as recheck_requested, with the hold's reasons as the note
 *  - choice.order.price_hold            -> as recheck_requested, with the hold's reasons as the note
 *  - choice.order.verified              -> held stop back to PENDING with a fresh checklist and totals
 *  - choice.order.price_approved        -> as verified, unless the order is still not ready to load
 *  - choice.order.adjusted              -> held if the edit sent the order away; a changed load is checked again; else the totals follow
 */
@Injectable()
export class OrderEventsConsumer implements OnApplicationBootstrap, OnModuleDestroy {
  private consumer?: RetryingConsumer;
  private readonly logger = new Logger(OrderEventsConsumer.name);

  constructor(
    private readonly config: ConfigService,
    private readonly kafkaConsumer: KafkaConsumerService,
    private readonly prisma: PrismaService,
    private readonly core: TripCoreService,
    private readonly assembler: StopAssemblerService,
  ) {}

  onApplicationBootstrap() {
    if (this.config.get<string>('KAFKA_CONSUMER_ENABLED', 'true') === 'false') {
      this.logger.log('Kafka consumer disabled via KAFKA_CONSUMER_ENABLED=false');
      return;
    }
    // Connect in the background so an unavailable broker never blocks HTTP startup
    this.start();
  }

  async onModuleDestroy() {
    await this.consumer?.stop();
  }

  private start() {
    const groupId = this.config.get<string>('KAFKA_GROUP_ID', 'logistics-dispatch-group');
    this.consumer = this.kafkaConsumer.startConsumer({
      groupId,
      topics: [KAFKA_TOPICS.ORDER_LIFECYCLE],
      eachMessage: (payload) => this.handleMessage(payload),
    });
  }

  private async handleMessage({ message }: EachMessagePayload) {
    if (!message.value) return;
    let value: any;
    try {
      value = JSON.parse(message.value.toString());
    } catch {
      this.logger.warn('Skipping non-JSON message on order-lifecycle-events');
      return;
    }
    const eventType = message.headers?.eventType?.toString() ?? value.eventType;
    if (!value?.orderId) return;

    try {
      switch (eventType) {
        case KAFKA_EVENTS.ORDER_REVOKED:
          await this.dropFromTrip(value.orderId, value.reason || 'Revoked by billing', value.revokedBy, 'REVOKED_FROM_TRIP', value.reason);
          break;
        case KAFKA_EVENTS.ORDER_CANCELLED:
          await this.dropFromTrip(value.orderId, value.reason || 'Order cancelled', value.cancelledBy);
          break;
        case KAFKA_EVENTS.ORDER_CREDIT_REJECTED:
          await this.dropFromTrip(value.orderId, 'Credit rejected', value.rejectedBy);
          break;
        case KAFKA_EVENTS.ORDER_PRICE_REJECTED:
          await this.dropFromTrip(value.orderId, 'Prices rejected', value.actorId);
          break;
        case KAFKA_EVENTS.ORDER_RECHECK_REQUESTED:
          await this.holdForRecheck(value.orderId, value.reason);
          break;
        case KAFKA_EVENTS.ORDER_CREDIT_HOLD:
          await this.holdForRecheck(value.orderId, holdNote(value.reasons, 'Held for credit approval'));
          break;
        case KAFKA_EVENTS.ORDER_PRICE_HOLD:
          await this.holdForRecheck(value.orderId, holdNote(value.reasons, 'Held for price approval'));
          break;
        case KAFKA_EVENTS.ORDER_VERIFIED:
          await this.releaseHold(value.orderId, 'Re-verified by godown');
          break;
        case KAFKA_EVENTS.ORDER_PRICE_APPROVED:
          if (!NOT_LOADABLE_ORDER_STATUSES.includes(value.status)) await this.releaseHold(value.orderId, 'Prices approved');
          break;
        case KAFKA_EVENTS.ORDER_ADJUSTED:
          await this.onAdjusted(value);
          break;
        default:
          break;
      }
    } catch (err: any) {
      // Rethrow so kafkajs retries the message instead of committing its offset
      this.logger.error(`Failed to process ${eventType}: ${err.message}`, err.stack);
      throw settlingAsOutage(err);
    }
  }

  private async dropFromTrip(orderId: string, note: string, actorId?: string, auditAction?: string, auditNote?: string | null) {
    const stop = await this.core.findLiveStop(orderId);
    if (!stop) return;
    const by = actorId ?? 'system';
    // A revoke billing made just before the trip was claimed for release, arriving after it (0.2.0 F10): the order went out
    // invoiced, so it comes back to the depot with its invoice, as the supervisor's remove does; it never rides on revoked (invoiced:
    // the stop's invoicedAt, 0.2.0 piece 13, never its number)
    if (auditAction === 'REVOKED_FROM_TRIP' && stop.trip.status === TripStatus.STAGED && stop.status === 'PENDING' && stop.invoicedAt) {
      await this.prisma.$transaction(async (tx) => {
        await this.core.moveStopFrom(tx, stop, { status: 'RETURNED_TO_DEPOT', statusNote: `${note} (revoked as it was released)` });
        await this.core.audit(tx, {
          action: 'STOP_REMOVED',
          detail: `Revoked by billing as ${stop.trip.tripNumber} was released; back at the depot, still invoiced as ${invoiceText(stop.invoiceNo)}${auditNote ? `: ${auditNote}` : ''}`,
          actorId: by,
          companyId: stop.trip.companyId,
          tripId: stop.tripId,
          orderId,
        });
        await this.core.publish(tx, KAFKA_EVENTS.STOP_REMOVED, stop.tripId, { tripId: stop.tripId, tripNumber: stop.trip.tripNumber, orderId, reason: note, by });
      });
      return;
    }
    if (!PRE_RELEASE_STATUSES.includes(stop.trip.status)) return;
    await this.prisma.$transaction(async (tx) => {
      // A release minting meanwhile: refused here, so the event is tried again once it is released (above) or back (0.2.0 F10)
      await this.core.holdNotReleasing(tx, stop.trip);
      // From the status it was read in (0.2.0 step 5-11b): a second delivery of the event, or a release that won, is not written over
      await this.core.moveStopFrom(tx, stop, { status: 'REMOVED', statusNote: note });
      if (auditAction) {
        await this.core.audit(tx, {
          action: auditAction,
          detail: `Revoked from ${stop.trip.tripNumber} on ${stop.trip.vehicle.regNumber}${auditNote ? `: ${auditNote}` : ''}; ${stop.invoicedAt ? `back at the depot, still invoiced as ${invoiceText(stop.invoiceNo)}` : 'back in dispatch staging'}`,
          actorId: by,
          companyId: stop.trip.companyId,
          tripId: stop.tripId,
          orderId,
        });
      }
      // The truck's contents changed: security signs the rest off again, and an emptied trip is cancelled
      await this.core.afterStopLeft(tx, stop.tripId, by);
    });
  }

  private async holdForRecheck(orderId: string, reason?: string) {
    const stop = await this.core.findLiveStop(orderId);
    if (!stop || !PRE_RELEASE_STATUSES.includes(stop.trip.status) || stop.status === 'DELIVERED') return;

    await this.prisma.$transaction(async (tx) => {
      await this.core.holdNotReleasing(tx, stop.trip);
      await tx.tripStop.update({ where: { id: stop.id }, data: { status: 'RECHECK', statusNote: reason ?? 'Godown recheck' } });
      await tx.tripStopLine.updateMany({ where: { stopId: stop.id }, data: { loaded: false, loadedBy: null, loadedAt: null } });
      if (stop.trip.status === TripStatus.LOAD_CHECKED) {
        await this.core.moveStatus(tx, stop.trip, TripStatus.LOADING, { loadCheckedAt: null, loadCheckedBy: null });
      }
    });
  }

  private async releaseHold(orderId: string, note: string) {
    const stop = await this.core.findLiveStop(orderId);
    if (!stop || stop.status !== 'RECHECK') return;

    // Quantities may have changed during recheck / adjustment: rebuild the gate checklist
    const [lines, fresh] = await Promise.all([this.assembler.freshChecklist(orderId), this.assembler.freshTotals([stop])]);
    await this.prisma.$transaction(async (tx) => {
      await tx.tripStopLine.deleteMany({ where: { stopId: stop.id } });
      await tx.tripStop.update({
        where: { id: stop.id },
        data: { status: 'PENDING', statusNote: note, ...fresh.get(orderId), lines: { create: lines } },
      });
    });
  }

  /**
   * An edit before release: lines with the godown, or a new hold, take the stop off the load until it is verified. A
   * changed load the godown need not see is ticked again by security. A rate or discount change leaves the check standing.
   */
  private async onAdjusted(event: { orderId: string; status?: string; changedLineIds?: string[]; removedLineIds?: string[]; adjustedBy?: string }) {
    const stop = await this.core.findLiveStop(event.orderId);
    if (!stop || !PRE_RELEASE_STATUSES.includes(stop.trip.status) || stop.status === 'DELIVERED') return;

    if (event.status && NOT_LOADABLE_ORDER_STATUSES.includes(event.status)) {
      await this.holdForRecheck(event.orderId, ADJUSTED_HOLD_NOTE[event.status] ?? 'Edited');
      await this.refreshTotals(event.orderId);
      return;
    }
    const loadChanged = !!(event.changedLineIds?.length || event.removedLineIds?.length);
    if (!loadChanged || stop.status !== 'PENDING') {
      await this.refreshTotals(event.orderId);
      return;
    }

    const [lines, fresh] = await Promise.all([this.assembler.freshChecklist(event.orderId), this.assembler.freshTotals([stop])]);
    await this.prisma.$transaction(async (tx) => {
      await this.core.holdNotReleasing(tx, stop.trip);
      await tx.tripStopLine.deleteMany({ where: { stopId: stop.id } });
      await tx.tripStop.update({ where: { id: stop.id }, data: { ...fresh.get(event.orderId), lines: { create: lines } } });
      if (stop.trip.status === TripStatus.LOAD_CHECKED) {
        await this.core.moveStatus(tx, stop.trip, TripStatus.LOADING, { loadCheckedAt: null, loadCheckedBy: null });
      }
      await this.core.audit(tx, {
        action: 'LOAD_RECHECK',
        detail: `Load changed on ${stop.trip.tripNumber}; security must re-check this order before sign-off`,
        actorId: event.adjustedBy ?? 'system',
        companyId: stop.trip.companyId,
        tripId: stop.tripId,
        orderId: event.orderId,
      });
    });
  }

  private async refreshTotals(orderId: string) {
    const stop = await this.core.findLiveStop(orderId);
    if (!stop || !PRE_RELEASE_STATUSES.includes(stop.trip.status) || stop.status === 'DELIVERED') return;
    const totals = (await this.assembler.freshTotals([stop])).get(orderId);
    if (totals) await this.prisma.tripStop.update({ where: { id: stop.id }, data: totals });
  }
}
