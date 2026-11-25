import { Global, Module } from '@nestjs/common';
import { TripCoreService } from './trip-core.service';
import { StopAssemblerService } from './stop-assembler.service';
import { InvoiceMintingService } from './invoice-minting.service';
import { OrderEventsConsumer } from './order-events.consumer';
import { ScanEventsConsumer } from './scan-events.consumer';
import { TransferEventsConsumer } from './transfer-events.consumer';
import { DutyMoveGuardService } from './duty-move-guard.service';
import { StopPapersService } from './stop-papers.service';

@Global()
@Module({
  providers: [TripCoreService, StopAssemblerService, InvoiceMintingService, OrderEventsConsumer, ScanEventsConsumer, TransferEventsConsumer, DutyMoveGuardService, StopPapersService],
  exports: [TripCoreService, StopAssemblerService, InvoiceMintingService, DutyMoveGuardService, StopPapersService],
})
export class TripsModule {}
