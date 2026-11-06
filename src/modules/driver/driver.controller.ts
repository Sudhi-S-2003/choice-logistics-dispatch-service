import { Controller, Get, Post, Body, Param, Query, UseGuards, HttpCode, HttpStatus } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { DriverService } from './driver.service';
import { StartTripDto, DeliverOrderDto, CompleteTripDto, MyTripsQueryDto } from './dto/driver.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CurrentUser, RequestUser } from '../../common/decorators/current-user.decorator';
import { PERMISSIONS } from '../../common/constants/permissions.constant';
import { SafeIdPipe } from '../../common/pipes/safe-id.pipe';

@ApiTags('Driver Mobile')
@ApiBearerAuth()
@Controller('driver')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class DriverController {
  constructor(private readonly driver: DriverService) {}

  // Active trips assigned to the authenticated driver (paginated)
  @Get('trips')
  @RequirePermissions(PERMISSIONS.DRIVER_RUN_VIEW, PERMISSIONS.ODOMETER_LOG)
  async myTrips(@CurrentUser() user: RequestUser, @Query() query: MyTripsQueryDto) {
    return this.driver.myTrips(user, query);
  }

  // Run-sheet: ordered stops, tel: call links, payment terms, checklist
  @Get('trips/:id')
  @RequirePermissions(PERMISSIONS.DRIVER_RUN_VIEW, PERMISSIONS.ODOMETER_LOG)
  async runSheet(@CurrentUser() user: RequestUser, @Param('id', SafeIdPipe) id: string) {
    return this.driver.runSheet(user, id);
  }

  @Post('trips/:id/start')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.ODOMETER_LOG)
  async startTrip(@CurrentUser() user: RequestUser, @Param('id', SafeIdPipe) id: string, @Body() dto: StartTripDto) {
    return this.driver.startTrip(user, id, dto);
  }

  // Mandatory geotagged POD photo + receiver + COD cash / UPI / cheque collection
  @Post('orders/:id/deliver')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.POD_UPLOAD)
  async deliver(@CurrentUser() user: RequestUser, @Param('id', SafeIdPipe) orderId: string, @Body() dto: DeliverOrderDto) {
    return this.driver.deliver(user, orderId, dto);
  }

  @Post('trips/:id/complete')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.ODOMETER_LOG)
  async completeTrip(@CurrentUser() user: RequestUser, @Param('id', SafeIdPipe) id: string, @Body() dto: CompleteTripDto) {
    return this.driver.completeTrip(user, id, dto);
  }
}
