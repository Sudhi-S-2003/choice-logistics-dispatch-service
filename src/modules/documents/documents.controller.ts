import { Controller, Get, Param, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { FastifyReply } from 'fastify';
import { DocumentsService } from './documents.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CurrentUser, RequestUser } from '../../common/decorators/current-user.decorator';
import { PERMISSIONS } from '../../common/constants/permissions.constant';
import { CompanyId } from '../../common/decorators/company-id.decorator';
import { SafeIdPipe } from '../../common/pipes/safe-id.pipe';
import { sendRenderedPdf } from '../../infrastructure/render/document-render.client';

/**
 * The trip manifest (loading list before release) as its one PDF, drawn by document-render-service (0.2.0 D2-48). Dispatch
 * reads any trip of the book; a driver only their own trip's. Private, no-store and nosniff (sendRenderedPdf); inline, or saved
 * with ?download=true. The trip bundle (/bundle/pdf) went with pdfkit: its pages were not the statutory documents (API-CLEANUP).
 */
@ApiTags('Trip Documents')
@ApiBearerAuth()
@Controller('logistics/trips')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class DocumentsController {
  constructor(private readonly documents: DocumentsService) {}

  @Get(':id/manifest/pdf')
  @RequirePermissions(PERMISSIONS.MANIFEST_ASSIGN, PERMISSIONS.DRIVER_RUN_VIEW)
  async manifest(
    @CurrentUser() user: RequestUser,
    @CompanyId() companyId: string,
    @Param('id', SafeIdPipe) id: string,
    @Query('download') download: string | undefined,
    @Res() reply: FastifyReply,
  ) {
    sendRenderedPdf(reply, await this.documents.manifest(user, id, companyId), download === 'true');
  }
}
