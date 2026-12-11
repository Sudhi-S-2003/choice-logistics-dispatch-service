import { Controller, Get, Post, Put, Body, Param, Query, UseGuards, HttpCode, HttpStatus } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { DispatchService, Actor } from './dispatch.service';
import { TripHistoryService } from './trip-history.service';
import { DispatchHistoryQueryDto, TripHistoryQueryDto } from './dto/history.dto';
import {
  CreateTripDto,
  ListTripsQueryDto,
  TripBoardQueryDto,
  OverrideOptionsQueryDto,
  ListStagingQueryDto,
  ResequenceTripDto,
  AddStopDto,
  RemoveStopDto,
  MoveStopDto,
} from './dto/dispatch.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CurrentUser, RequestUser } from '../../common/decorators/current-user.decorator';
import { AccessToken } from '../../common/decorators/access-token.decorator';
import { CompanyId } from '../../common/decorators/company-id.decorator';
import { PERMISSIONS } from '../../common/constants/permissions.constant';
import { MoveTripDutyDto } from '../security/dto/security.dto';
import { SafeIdPipe } from '../../common/pipes/safe-id.pipe';

export const actorOf = (user: RequestUser): Actor => ({ id: user.id, role: user.roleCode ?? 'UNKNOWN' });

/** The supervisor's right to change a trip on the road (mirrors PermissionsGuard's wildcard). */
export const canOverride = (user: RequestUser) => (user.permissions ?? []).some((p) => p === '*' || p === '*.*' || p === PERMISSIONS.TRIP_OVERRIDE);

@ApiTags('Dispatch Board')
@ApiBearerAuth()
@Controller('dispatch')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class DispatchController {
  constructor(
    private readonly dispatch: DispatchService,
    private readonly trail: TripHistoryService,
  ) {}

  // Verified (and returned-to-depot) delivery orders waiting for a vehicle (paginated)
  @Get('staging')
  @RequirePermissions(PERMISSIONS.MANIFEST_ASSIGN)
  async getStaging(@CompanyId() companyId: string, @Query() query: ListStagingQueryDto) {
    return this.dispatch.getStaging(companyId, query);
  }

  @Get('counter-pickups')
  @RequirePermissions(PERMISSIONS.MANIFEST_ASSIGN)
  async getCounterPickups(@CompanyId() companyId: string, @Query() query: ListStagingQueryDto) {
    return this.dispatch.getCounterPickups(companyId, query);
  }

  @Get('trips')
  @RequirePermissions(PERMISSIONS.MANIFEST_ASSIGN, PERMISSIONS.TRIP_READ)
  async listTrips(@CompanyId() companyId: string, @Query() query: ListTripsQueryDto) {
    return this.dispatch.listTrips(companyId, query);
  }

  // The dispatch board (A6): every open trip of the book with its stops summarised, and the last few closed, in one answer
  @Get('board')
  @RequirePermissions(PERMISSIONS.MANIFEST_ASSIGN, PERMISSIONS.TRIP_READ)
  async board(@CompanyId() companyId: string, @Query() query: TripBoardQueryDto) {
    return this.dispatch.board(companyId, query);
  }

  // Step 1: assign orders to a vehicle and driver (LOADING)
  @Post('trips')
  @RequirePermissions(PERMISSIONS.MANIFEST_ASSIGN)
  async createTrip(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Body() dto: CreateTripDto) {
    return this.dispatch.createTrip(actorOf(user), companyId, dto);
  }

  // The assign dialog: vehicles with any open trip or transfer, drivers, and who can collect a trip's cash
  @Get('fleet')
  @RequirePermissions(PERMISSIONS.MANIFEST_ASSIGN, PERMISSIONS.TRIP_OVERRIDE)
  async fleet() {
    return this.dispatch.fleet();
  }

  @Get('override-options')
  @RequirePermissions(PERMISSIONS.TRIP_OVERRIDE)
  async overrideOptions(@CompanyId() companyId: string, @Query() query: OverrideOptionsQueryDto) {
    return this.dispatch.overrideOptions(companyId, query);
  }

  @Get('trips/:id')
  @RequirePermissions(PERMISSIONS.MANIFEST_ASSIGN, PERMISSIONS.TRIP_READ)
  async getTrip(@CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string) {
    return this.dispatch.getTrip(id, companyId);
  }

  // 0.2.0 step 5-15: one trip's dispatch trail, newest first, a page or a cursor at a time (trip_audit_logs_tripId_at_id_idx)
  @Get('trips/:id/history')
  @RequirePermissions(PERMISSIONS.MANIFEST_ASSIGN, PERMISSIONS.TRIP_READ)
  async tripHistory(@CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Query() query: TripHistoryQueryDto) {
    return this.trail.ofTrip(companyId, id, query);
  }

  // 0.2.0 step 5-15: the book's dispatch trail, or one order's (?orderId=), newest first (trip_audit_logs_companyId_at_id_idx,
  // trip_audit_logs_orderId_at_id_idx)
  @Get('history')
  @RequirePermissions(PERMISSIONS.MANIFEST_ASSIGN, PERMISSIONS.TRIP_READ)
  async history(@CompanyId() companyId: string, @Query() query: DispatchHistoryQueryDto) {
    return this.trail.ofBook(companyId, query);
  }

  // A handover closed in auth-staff-service moves the driver here, before the trip starts
  @Post('trips/:id/driver/handover')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.STAFF_HANDOVER, PERMISSIONS.HANDOVER_FORCE)
  async moveDriver(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: MoveTripDutyDto) {
    return this.dispatch.moveDriver(user, id, companyId, dto);
  }

  // Step 3: one-click release (mints invoices / IRN / e-Way Bills)
  @Post('trips/:id/release')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.TRIP_RELEASE)
  async releaseTrip(@CurrentUser() user: RequestUser, @AccessToken() token: string, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string) {
    return this.dispatch.releaseTrip(actorOf(user), token, id, companyId);
  }

  // Re-sequence delivery stops: billing while the trip is at the godown; on the road only the supervisor (403 SUPERVISOR_ONLY)
  @Put('trips/:id/sequence')
  @RequirePermissions(PERMISSIONS.MANIFEST_ASSIGN, PERMISSIONS.TRIP_OVERRIDE)
  async resequence(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: ResequenceTripDto) {
    return this.dispatch.resequence(actorOf(user), id, companyId, dto, canOverride(user));
  }

  // Overrides are the supervisor's alone, and only on a trip that is on the road
  @Post('trips/:id/add-stop')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.TRIP_OVERRIDE)
  async addStop(@CurrentUser() user: RequestUser, @AccessToken() token: string, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: AddStopDto) {
    return this.dispatch.addStop(actorOf(user), token, id, companyId, dto);
  }

  @Post('orders/:id/remove-stop')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.TRIP_OVERRIDE)
  async removeStop(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) orderId: string, @Body() dto: RemoveStopDto) {
    return this.dispatch.removeStop(actorOf(user), orderId, companyId, dto);
  }

  @Post('orders/:id/move-stop')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.TRIP_OVERRIDE)
  async moveStop(@CurrentUser() user: RequestUser, @AccessToken() token: string, @CompanyId() companyId: string, @Param('id', SafeIdPipe) orderId: string, @Body() dto: MoveStopDto) {
    return this.dispatch.moveStop(actorOf(user), token, orderId, companyId, dto);
  }
}
