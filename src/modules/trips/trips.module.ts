import { Global, Module } from '@nestjs/common';
import { TripCoreService } from './trip-core.service';
import { StopAssemblerService } from './stop-assembler.service';
import { InvoiceMintingService } from './invoice-minting.service';
import { OrderEventsConsumer } from './order-events.consumer';
import { ScanEventsConsumer } from './scan-events.consumer';
import { TransferEventsConsumer } from './transfer-events.consumer';
import { DutyMoveGuardService } from './duty-move-guard.service';

@Global()
@Module({
  providers: [TripCoreService, StopAssemblerService, InvoiceMintingService, OrderEventsConsumer, ScanEventsConsumer, TransferEventsConsumer, DutyMoveGuardService],
  exports: [TripCoreService, StopAssemblerService, InvoiceMintingService, DutyMoveGuardService],
})
export class TripsModule {}
