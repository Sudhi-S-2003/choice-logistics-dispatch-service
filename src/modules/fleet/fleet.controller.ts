import { Controller, Get, Post, Put, Body, Param, Query, UseGuards, HttpCode, HttpStatus } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { FleetService } from './fleet.service';
import { VehicleService } from './vehicles.service';
import {
  VehicleDatesQueryDto,
  ListVehiclesQueryDto,
  ListYardsQueryDto,
  VehicleHistoryQueryDto,
  CreateYardDto,
  UpdateYardDto,
  YardReasonDto,
  RelocateVehicleDto,
  CreateVehicleDto,
  UpdateVehicleDto,
  VehicleReasonDto,
  StartMaintenanceDto,
  CorrectMaintenanceDto,
  EndMaintenanceDto,
  VehicleDocumentDto,
  UpdateVehicleDocumentDto,
  ExpiringDocumentsQueryDto,
} from './dto/fleet.dto';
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
  constructor(
    private readonly fleet: FleetService,
    private readonly vehicles: VehicleService,
  ) {}

  @Get('vehicles')
  @RequirePermissions(PERMISSIONS.MANIFEST_ASSIGN, PERMISSIONS.FLEET_MANAGE)
  async listVehicles(@Query() query: ListVehiclesQueryDto) {
    return this.fleet.listVehicles(query);
  }

  // ---------------------------------------------------------------- the vehicle master: logistics:vehicle_manage writes

  @Post('vehicles')
  @RequirePermissions(PERMISSIONS.VEHICLE_MANAGE)
  async createVehicle(@CurrentUser() user: RequestUser, @Body() dto: CreateVehicleDto) {
    return this.vehicles.create(actorOf(user), dto);
  }

  @Get('vehicles/:id')
  @RequirePermissions(PERMISSIONS.MANIFEST_ASSIGN, PERMISSIONS.FLEET_MANAGE)
  async vehicle(@Param('id', SafeIdPipe) id: string) {
    return this.vehicles.detail(id);
  }

  @Put('vehicles/:id')
  @RequirePermissions(PERMISSIONS.VEHICLE_MANAGE)
  async updateVehicle(@CurrentUser() user: RequestUser, @Param('id', SafeIdPipe) id: string, @Body() dto: UpdateVehicleDto) {
    return this.vehicles.update(actorOf(user), id, dto);
  }

  @Post('vehicles/:id/retire')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.VEHICLE_MANAGE)
  async retireVehicle(@CurrentUser() user: RequestUser, @Param('id', SafeIdPipe) id: string, @Body() dto: VehicleReasonDto) {
    return this.vehicles.retire(actorOf(user), id, dto);
  }

  @Post('vehicles/:id/reinstate')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.VEHICLE_MANAGE)
  async reinstateVehicle(@CurrentUser() user: RequestUser, @Param('id', SafeIdPipe) id: string, @Body() dto: VehicleReasonDto) {
    return this.vehicles.reinstate(actorOf(user), id, dto);
  }

  @Get('vehicles/:id/maintenance')
  @RequirePermissions(PERMISSIONS.MANIFEST_ASSIGN, PERMISSIONS.FLEET_MANAGE)
  async maintenanceHistory(@Param('id', SafeIdPipe) id: string, @Query() query: VehicleDatesQueryDto) {
    return this.vehicles.maintenanceHistory(id, query);
  }

  @Post('vehicles/:id/maintenance')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.VEHICLE_MANAGE)
  async startMaintenance(@CurrentUser() user: RequestUser, @Param('id', SafeIdPipe) id: string, @Body() dto: StartMaintenanceDto) {
    return this.vehicles.startMaintenance(actorOf(user), id, dto);
  }

  @Post('vehicles/:id/maintenance/end')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.VEHICLE_MANAGE)
  async endMaintenance(@CurrentUser() user: RequestUser, @Param('id', SafeIdPipe) id: string, @Body() dto: EndMaintenanceDto) {
    return this.vehicles.endMaintenance(actorOf(user), id, dto);
  }

  // An open stay: correct the work, the workshop and the expected return, or cancel it (entered by mistake) with a reason
  @Put('vehicles/:id/maintenance/:stayId')
  @RequirePermissions(PERMISSIONS.VEHICLE_MANAGE)
  async correctMaintenance(
    @CurrentUser() user: RequestUser,
    @Param('id', SafeIdPipe) id: string,
    @Param('stayId', SafeIdPipe) stayId: string,
    @Body() dto: CorrectMaintenanceDto,
  ) {
    return this.vehicles.correctMaintenance(actorOf(user), id, stayId, dto);
  }

  @Post('vehicles/:id/maintenance/:stayId/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.VEHICLE_MANAGE)
  async cancelMaintenance(
    @CurrentUser() user: RequestUser,
    @Param('id', SafeIdPipe) id: string,
    @Param('stayId', SafeIdPipe) stayId: string,
    @Body() dto: VehicleReasonDto,
  ) {
    return this.vehicles.cancelMaintenance(actorOf(user), id, stayId, dto);
  }

  @Get('vehicles/:id/documents')
  @RequirePermissions(PERMISSIONS.MANIFEST_ASSIGN, PERMISSIONS.FLEET_MANAGE)
  async vehicleDocuments(@Param('id', SafeIdPipe) id: string) {
    return this.vehicles.documents(id);
  }

  @Post('vehicles/:id/documents')
  @RequirePermissions(PERMISSIONS.VEHICLE_MANAGE)
  async addVehicleDocument(@CurrentUser() user: RequestUser, @Param('id', SafeIdPipe) id: string, @Body() dto: VehicleDocumentDto) {
    return this.vehicles.addDocument(actorOf(user), id, dto);
  }

  @Put('vehicles/:id/documents/:documentId')
  @RequirePermissions(PERMISSIONS.VEHICLE_MANAGE)
  async updateVehicleDocument(
    @CurrentUser() user: RequestUser,
    @Param('id', SafeIdPipe) id: string,
    @Param('documentId', SafeIdPipe) documentId: string,
    @Body() dto: UpdateVehicleDocumentDto,
  ) {
    return this.vehicles.updateDocument(actorOf(user), id, documentId, dto);
  }

  @Post('vehicles/:id/documents/:documentId/remove')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.VEHICLE_MANAGE)
  async removeVehicleDocument(
    @CurrentUser() user: RequestUser,
    @Param('id', SafeIdPipe) id: string,
    @Param('documentId', SafeIdPipe) documentId: string,
    @Body() dto: VehicleReasonDto,
  ) {
    return this.vehicles.removeDocument(actorOf(user), id, documentId, dto);
  }

  // Papers in force running out soon (and those run out), for the vehicles page and the board
  @Get('documents/expiring')
  @RequirePermissions(PERMISSIONS.MANIFEST_ASSIGN, PERMISSIONS.FLEET_MANAGE)
  async expiringDocuments(@Query() query: ExpiringDocumentsQueryDto) {
    return this.vehicles.expiring(query);
  }

  // The godown's G2G transfer form: which vehicle can carry the stock (e-Way Bill Part B). Read only, and only the fields
  // the form shows, so inventory:transfer gets no odometer, payload, drivers or collectors
  @Get('transfer-vehicles')
  @RequirePermissions(PERMISSIONS.TRANSFER)
  async transferVehicles() {
    return this.fleet.transferVehicles();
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
  async locations(@Param('id', SafeIdPipe) id: string, @Query() query: VehicleDatesQueryDto) {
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
  async updateYard(@CurrentUser() user: RequestUser, @Param('id', SafeIdPipe) id: string, @Body() dto: UpdateYardDto) {
    return this.fleet.updateYard(actorOf(user), id, dto);
  }

  @Post('yards/:id/deactivate')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.YARD_MANAGE)
  async deactivateYard(@CurrentUser() user: RequestUser, @Param('id', SafeIdPipe) id: string, @Body() dto: YardReasonDto) {
    return this.fleet.deactivateYard(actorOf(user), id, dto);
  }

  @Post('yards/:id/reinstate')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.YARD_MANAGE)
  async reinstateYard(@CurrentUser() user: RequestUser, @Param('id', SafeIdPipe) id: string, @Body() dto: YardReasonDto) {
    return this.fleet.reinstateYard(actorOf(user), id, dto);
  }
}
