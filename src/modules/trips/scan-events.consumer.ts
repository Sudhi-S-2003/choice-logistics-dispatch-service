import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EachMessagePayload } from 'kafkajs';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { KafkaConsumerService, RetryingConsumer } from '../../infrastructure/messaging/kafka-consumer.service';
import { KAFKA_EVENTS, KAFKA_TOPICS } from '../../common/constants/business.constants';

/**
 * Records document checks from document-scan-service (scan-ocr-events):
 *  - choice.scan.pod_verified -> stamps the proof of delivery, once
 *
 * Its own consumer group: all consumers in a kafkajs group must subscribe to the same topics, and a
 * scan topic that does not exist yet must not stop the order-lifecycle consumer from starting.
 */
@Injectable()
export class ScanEventsConsumer implements OnApplicationBootstrap, OnModuleDestroy {
  private consumer?: RetryingConsumer;
  private readonly logger = new Logger(ScanEventsConsumer.name);

  constructor(
    private readonly config: ConfigService,
    private readonly kafkaConsumer: KafkaConsumerService,
    private readonly prisma: PrismaService,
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
    const groupId = `${this.config.get<string>('KAFKA_GROUP_ID', 'logistics-dispatch-group')}-scan`;
    this.consumer = this.kafkaConsumer.startConsumer({
      groupId,
      topics: [KAFKA_TOPICS.SCAN_OCR_EVENTS],
      eachMessage: (payload) => this.handleMessage(payload),
    });
  }

  private async handleMessage({ message }: EachMessagePayload) {
    if (!message.value) return;
    let value: any;
    try {
      value = JSON.parse(message.value.toString());
    } catch {
      this.logger.warn('Skipping non-JSON message on scan-ocr-events');
      return;
    }
    if (value?.eventType !== KAFKA_EVENTS.SCAN_POD_VERIFIED) return;

    try {
      await this.markPodVerified(value);
    } catch (err: any) {
      // Rethrow so kafkajs retries the message instead of committing its offset
      this.logger.error(`Failed to process ${value.eventType}: ${err.message}`, err.stack);
      throw err;
    }
  }

  private async markPodVerified(event: any) {
    const stopId = event.payload?.stopId;
    const verifiedAt = new Date(event.payload?.verifiedAt);
    if (typeof stopId !== 'string' || Number.isNaN(verifiedAt.getTime())) {
      this.logger.warn(`Skipping malformed ${event.eventType} event ${event.eventId}`);
      return;
    }

    const { count } = await this.prisma.proofOfDelivery.updateMany({
      where: { stopId, podVerifiedAt: null },
      data: { podVerifiedAt: verifiedAt, podVerifiedBy: event.actorId ?? null, podDocumentId: event.payload.documentId ?? null },
    });
    if (count > 0) return;

    const pod = await this.prisma.proofOfDelivery.findUnique({ where: { stopId }, select: { id: true } });
    if (!pod) this.logger.warn(`No proof of delivery for stop ${stopId}: skipping ${event.eventType} event ${event.eventId}`);
  }
}
