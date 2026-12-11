import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EachMessagePayload } from 'kafkajs';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { KafkaConsumerService, RetryingConsumer } from '../../infrastructure/messaging/kafka-consumer.service';
import { KAFKA_EVENTS, KAFKA_TOPICS } from '../../common/constants/business.constants';
import { TripCoreService } from './trip-core.service';

const NO_YARD = 'No yard recorded';

/**
 * G2G transfers are journeys too (inventory-stock-events). A vehicle on one is busy until it is received; the yard it was
 * taken from is checked against the record, and the yard it is parked at becomes its current yard. Its own consumer group:
 * a topic that does not exist yet must not stop the order-lifecycle consumer. Redelivered events change nothing.
 */
@Injectable()
export class TransferEventsConsumer implements OnApplicationBootstrap, OnModuleDestroy {
  private consumer?: RetryingConsumer;
  private readonly logger = new Logger(TransferEventsConsumer.name);

  constructor(
    private readonly config: ConfigService,
    private readonly kafkaConsumer: KafkaConsumerService,
    private readonly prisma: PrismaService,
    private readonly core: TripCoreService,
  ) {}

  onApplicationBootstrap() {
    if (this.config.get<string>('KAFKA_CONSUMER_ENABLED', 'true') === 'false') return;
    const groupId = `${this.config.get<string>('KAFKA_GROUP_ID', 'logistics-dispatch-group')}-transfers`;
    this.consumer = this.kafkaConsumer.startConsumer({
      groupId,
      topics: [KAFKA_TOPICS.INVENTORY_STOCK_EVENTS],
      eachMessage: (payload) => this.handleMessage(payload),
    });
  }

  async onModuleDestroy() {
    await this.consumer?.stop();
  }

  private async handleMessage({ message }: EachMessagePayload) {
    if (!message.value) return;
    let value: any;
    try {
      value = JSON.parse(message.value.toString());
    } catch {
      this.logger.warn('Skipping non-JSON message on inventory-stock-events');
      return;
    }
    const eventType = message.headers?.eventType?.toString() ?? value.eventType;
    try {
      if (eventType === KAFKA_EVENTS.TRANSFER_DISPATCHED) await this.dispatched(value);
      else if (eventType === KAFKA_EVENTS.TRANSFER_RECEIVED) await this.received(value);
    } catch (err: any) {
      // Rethrow so kafkajs retries the message instead of committing its offset
      this.logger.error(`Failed to process ${eventType}: ${err.message}`, err.stack);
      throw err;
    }
  }

  private async findYard(id: unknown) {
    return typeof id === 'string' && id ? this.prisma.yard.findUnique({ where: { id } }) : null;
  }

  private async dispatched(event: any) {
    if (!event.transferId || (await this.prisma.vehicleTransfer.findUnique({ where: { id: event.transferId }, select: { id: true } }))) return;
    const vehicle = event.vehicleId ? await this.prisma.vehicle.findUnique({ where: { id: event.vehicleId }, include: { currentYard: true } }) : null;
    if (!vehicle) {
      this.logger.warn(`Transfer ${event.challanNo}: unknown vehicle ${event.vehicleId}`);
      return;
    }
    const taken = await this.findYard(event.takenFromYardId);
    const recordedYardId = vehicle.currentYardId;
    const mismatch = !!taken && recordedYardId !== taken.id;
    const by = event.createdBy ?? 'system';
    const route = event.fromGodownName && event.toGodownName ? `${event.fromGodownName} → ${event.toGodownName}` : null;
    const mismatchText = `${vehicle.regNumber} recorded at ${vehicle.currentYard?.name ?? NO_YARD}, taken from ${taken?.name} (${event.challanNo})`;

    await this.prisma.$transaction(async (tx) => {
      await tx.vehicleTransfer.create({
        data: {
          id: event.transferId,
          companyId: event.companyId,
          challanNo: event.challanNo,
          vehicleId: vehicle.id,
          status: 'IN_TRANSIT',
          route,
          takenFromYardId: taken?.id ?? null,
          recordedYardId,
          yardMismatch: mismatch,
          createdBy: by,
          dispatchedAt: event.timestamp ? new Date(event.timestamp) : new Date(),
        },
      });
      await this.core.recordVehicleEvent(tx, { vehicleId: vehicle.id, eventType: 'TRANSFER_DISPATCHED', fromYardId: taken?.id ?? null, byUserId: by, reason: event.challanNo });
      if (mismatch) {
        await this.core.recordVehicleEvent(tx, { vehicleId: vehicle.id, eventType: 'YARD_MISMATCH', fromYardId: recordedYardId, toYardId: taken!.id, byUserId: by, reason: mismatchText });
        await this.core.audit(tx, {
          action: 'YARD_MISMATCH',
          detail: mismatchText,
          actorId: by,
          vehicleId: vehicle.id,
          yardId: taken!.id,
          transferId: event.transferId,
        });
      }
    });
  }

  private async received(event: any) {
    const transfer = event.transferId ? await this.prisma.vehicleTransfer.findUnique({ where: { id: event.transferId } }) : null;
    if (!transfer || transfer.status === 'RECEIVED') return;
    const parked = await this.findYard(event.parkedAtYardId);
    const by = event.receivedBy ?? 'system';

    await this.prisma.$transaction(async (tx) => {
      await tx.vehicleTransfer.update({
        where: { id: transfer.id },
        data: { status: 'RECEIVED', parkedAtYardId: parked?.id ?? null, receivedBy: by, receivedAt: event.timestamp ? new Date(event.timestamp) : new Date() },
      });
      // The event is a fact, so it is never refused. A yard removed meanwhile keeps it in the history, and the vehicle has no
      // yard on record until the supervisor says where it is
      if (parked) {
        const yard = await this.core.holdYard(tx, parked.id, 'PARKING');
        await tx.vehicle.update({ where: { id: transfer.vehicleId }, data: { currentYardId: yard?.id ?? null } });
      }
      await this.core.recordVehicleEvent(tx, { vehicleId: transfer.vehicleId, eventType: 'TRANSFER_RECEIVED', toYardId: parked?.id ?? null, byUserId: by, reason: transfer.challanNo });
    });
  }
}
