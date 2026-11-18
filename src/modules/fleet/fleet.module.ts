import { Module } from '@nestjs/common';
import { FleetController } from './fleet.controller';
import { FleetService } from './fleet.service';
import { VehicleService } from './vehicles.service';

@Module({
  controllers: [FleetController],
  providers: [FleetService, VehicleService],
})
export class FleetModule {}
