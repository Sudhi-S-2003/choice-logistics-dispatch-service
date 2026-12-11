import { Module } from '@nestjs/common';
import { DispatchController } from './dispatch.controller';
import { DispatchService } from './dispatch.service';
import { TripHistoryService } from './trip-history.service';

@Module({
  controllers: [DispatchController],
  providers: [DispatchService, TripHistoryService],
  exports: [DispatchService],
})
export class DispatchModule {}
