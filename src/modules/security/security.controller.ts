import { Controller, Get, Post, Body, Param, Query, UseGuards, HttpCode, HttpStatus } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { SecurityService, assertActsAsSecurity } from './security.service';
import { MarkLoadedDto, FlagLoadLineDto, LoadingTripsQueryDto, MoveTripDutyDto } from './dto/security.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CurrentUser, RequestUser } from '../../common/decorators/current-user.decorator';
import { CompanyId } from '../../common/decorators/company-id.decorator';
import { PERMISSIONS } from '../../common/constants/permissions.constant';
import { actorOf } from '../dispatch/dispatch.controller';
import { SafeIdPipe } from '../../common/pipes/safe-id.pipe';

@ApiTags('Security Gate')
@ApiBearerAuth()
@Controller('security')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class SecurityController {
  constructor(private readonly security: SecurityService) {}

  // Trucks at the gate awaiting physical load check (paginated)
  @Get('loading-trips')
  @RequirePermissions(PERMISSIONS.GATE_CHECK)
  async loadingTrips(@CompanyId() companyId: string, @Query() query: LoadingTripsQueryDto) {
    return this.security.loadingTrips(companyId, query);
  }

  // The gate's board (A6): the trips on the bay with their stops and load counts, in one answer
  @Get('loading-board')
  @RequirePermissions(PERMISSIONS.GATE_CHECK)
  async loadingBoard(@CompanyId() companyId: string) {
    return this.security.loadingBoard(companyId);
  }

  // The security phone's badge: trips loading now, { count, capped }
  @Get('loading-trips/count')
  @RequirePermissions(PERMISSIONS.GATE_CHECK)
  async loadingCount(@CompanyId() companyId: string) {
    return this.security.loadingCount(companyId);
  }

  // Take the load check before starting it; the first tick also takes a free one. Called by auth-staff-service's POST
  // /staff/duty/claim (DutyOwnerClient, kind LOAD_CHECK), which the security phone uses: kept in 0.2.0 step 5-14 for that caller
  @Post('trips/:id/claim')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.GATE_CHECK)
  async claim(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) tripId: string) {
    assertActsAsSecurity(user);
    return this.security.claimLoadCheck(actorOf(user), tripId, companyId);
  }

  // A handover closed in auth-staff-service moves the load check here
  @Post('trips/:id/claim/handover')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.STAFF_HANDOVER, PERMISSIONS.HANDOVER_FORCE)
  async moveClaim(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) tripId: string, @Body() dto: MoveTripDutyDto) {
    return this.security.moveLoadCheck(user, tripId, companyId, dto);
  }

  @Post('orders/:id/load')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.GATE_CHECK)
  async markLoaded(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) orderId: string, @Body() dto: MarkLoadedDto) {
    assertActsAsSecurity(user);
    return this.security.markLoaded(actorOf(user), orderId, companyId, dto);
  }

  @Post('orders/:id/flag')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.GATE_CHECK)
  async flagLine(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) orderId: string, @Body() dto: FlagLoadLineDto) {
    assertActsAsSecurity(user);
    return this.security.flagLine(actorOf(user), orderId, companyId, dto);
  }

  @Post('trips/:id/signoff')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.GATE_CHECK)
  async signOff(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) tripId: string) {
    assertActsAsSecurity(user);
    return this.security.signOff(actorOf(user), tripId, companyId);
  }
}
