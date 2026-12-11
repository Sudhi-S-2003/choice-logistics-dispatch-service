import { Controller, Get, NotFoundException, Param, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { FastifyReply } from 'fastify';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { MediaStorageService } from '../../infrastructure/storage/media-storage.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CurrentUser, RequestUser } from '../../common/decorators/current-user.decorator';
import { PERMISSIONS } from '../../common/constants/permissions.constant';
import { ERROR_CODES } from '../../common/constants/business.constants';
import { SafeIdPipe } from '../../common/pipes/safe-id.pipe';

/**
 * A trip's POD and cheque photos (0.2.0 F4), the only way to them: the store's address is never public. The trip must be in one
 * of the caller's books; a driver without trip:read sees the photos of their own trips alone. Another trip, or none, is 404.
 *
 * The trip is found by its id alone and its own company checked against the token's books (0.2.0 M2): the web shows a photo with
 * a plain <img src>, which sends the session cookie but no X-Company-Id, so reading the company from the request would look for
 * a second book's trip in the default book and answer 404.
 */
export function maySeePhoto(user: Pick<RequestUser, 'id' | 'permissions' | 'companies'>, trip: { companyId: string; driverId: string } | null): boolean {
  if (!trip || !(user.companies ?? []).includes(trip.companyId)) return false;
  const seesAll = user.permissions.includes('*') || user.permissions.includes(PERMISSIONS.TRIP_READ) || user.permissions.includes(PERMISSIONS.TRIP_CASH_COLLECT);
  return seesAll || trip.driverId === user.id;
}

@ApiTags('Trip Photos')
@ApiBearerAuth()
@Controller('logistics/photos')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class PhotosController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly media: MediaStorageService,
  ) {}

  @Get(':tripId/:file')
  @RequirePermissions(PERMISSIONS.TRIP_READ, PERMISSIONS.DRIVER_RUN_VIEW, PERMISSIONS.TRIP_CASH_COLLECT)
  async photo(
    @CurrentUser() user: RequestUser,
    @Param('tripId', SafeIdPipe) tripId: string,
    @Param('file') file: string,
    @Res() reply: FastifyReply,
  ) {
    const trip = await this.prisma.deliveryTrip.findUnique({ where: { id: tripId }, select: { id: true, companyId: true, driverId: true } });
    // Not in the person's books, or not theirs to see: the same 404 as no trip, so no trip's existence leaks
    if (!trip || !maySeePhoto(user, trip)) throw new NotFoundException({ error: ERROR_CODES.PHOTO_NOT_FOUND, message: 'No such photo' });
    const { body, contentType } = await this.media.read(trip.id, file);
    reply.header('Content-Type', contentType).header('Cache-Control', 'private, max-age=300').header('X-Content-Type-Options', 'nosniff').send(body);
  }
}
