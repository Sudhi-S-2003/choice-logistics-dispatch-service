import { Controller, Get, Post, Put, Delete, Body, Param, Query, UseGuards, HttpCode, HttpStatus } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { FleetService } from './fleet.service';
import { ListVehiclesQueryDto, ListYardsQueryDto, VehicleHistoryQueryDto, CreateYardDto, RenameYardDto, RelocateVehicleDto } from './dto/fleet.dto';
import { PaginationQueryDto } from '../../common/dto/pagination.dto';
import { CursorPaginationQueryDto } from '../../common/dto/cursor-query.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CurrentUser, RequestUser } from '../../common/decorators/current-user.decorator';
import { PERMISSIONS } from '../../common/constants/permissions.constant';
import { actorOf } from '../dispatch/dispatch.controller';
import { SafeIdPipe } from '../../common/pipes/safe-id.pipe';

@ApiTags('Fleet & Yards')
@ApiBearerAuth()
@Controller('fleet')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class FleetController {
  constructor(private readonly fleet: FleetService) {}

  @Get('vehicles')
  @RequirePermissions(PERMISSIONS.MANIFEST_ASSIGN, PERMISSIONS.FLEET_MANAGE)
  async listVehicles(@Query() query: ListVehiclesQueryDto) {
    return this.fleet.listVehicles(query);
  }

  // The supervisor corrects where a vehicle is, with a reason
  @Post('vehicles/:id/location')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.YARD_MANAGE)
  async relocate(@CurrentUser() user: RequestUser, @Param('id', SafeIdPipe) id: string, @Body() dto: RelocateVehicleDto) {
    return this.fleet.relocateVehicle(actorOf(user), id, dto);
  }

  @Get('vehicles/:id/history')
  @RequirePermissions(PERMISSIONS.MANIFEST_ASSIGN, PERMISSIONS.FLEET_MANAGE)
  async history(@Param('id', SafeIdPipe) id: string, @Query() query: VehicleHistoryQueryDto) {
    return this.fleet.vehicleHistory(id, query);
  }

  // Every journey and correction: who, taken from where, parked where, and any location mismatch
  @Get('vehicles/:id/locations')
  @RequirePermissions(PERMISSIONS.MANIFEST_ASSIGN, PERMISSIONS.FLEET_MANAGE)
  async locations(@Param('id', SafeIdPipe) id: string, @Query() query: CursorPaginationQueryDto) {
    return this.fleet.vehicleLocations(id, query);
  }

  @Get('board')
  @RequirePermissions(PERMISSIONS.MANIFEST_ASSIGN, PERMISSIONS.FLEET_MANAGE)
  async board(@Query() query: ListVehiclesQueryDto) {
    return this.fleet.board(query);
  }

  // Parking yards and staging bays (also the driver's and the godown's yard pickers)
  @Get('yards')
  @RequirePermissions(PERMISSIONS.MANIFEST_ASSIGN, PERMISSIONS.FLEET_MANAGE, PERMISSIONS.ODOMETER_LOG, PERMISSIONS.TRANSFER)
  async listYards(@Query() query: ListYardsQueryDto) {
    return this.fleet.listYards(query);
  }

  // The yard master is the supervisor's
  @Post('yards')
  @RequirePermissions(PERMISSIONS.YARD_MANAGE)
  async createYard(@CurrentUser() user: RequestUser, @Body() dto: CreateYardDto) {
    return this.fleet.createYard(actorOf(user), dto);
  }

  @Put('yards/:id')
  @RequirePermissions(PERMISSIONS.YARD_MANAGE)
  async renameYard(@CurrentUser() user: RequestUser, @Param('id', SafeIdPipe) id: string, @Body() dto: RenameYardDto) {
    return this.fleet.renameYard(actorOf(user), id, dto);
  }

  @Delete('yards/:id')
  @RequirePermissions(PERMISSIONS.YARD_MANAGE)
  async removeYard(@CurrentUser() user: RequestUser, @Param('id', SafeIdPipe) id: string) {
    return this.fleet.removeYard(actorOf(user), id);
  }
}
