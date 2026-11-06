import { Controller, Get, Param, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { FastifyReply } from 'fastify';
import { DocumentsService } from './documents.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { PERMISSIONS } from '../../common/constants/permissions.constant';
import { CompanyId } from '../../common/decorators/company-id.decorator';
import { SafeIdPipe } from '../../common/pipes/safe-id.pipe';

@ApiTags('Trip Documents')
@ApiBearerAuth()
@Controller('logistics/trips')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class DocumentsController {
  constructor(private readonly documents: DocumentsService) {}

  @Get(':id/manifest/pdf')
  @RequirePermissions(PERMISSIONS.MANIFEST_ASSIGN, PERMISSIONS.DRIVER_RUN_VIEW)
  async manifest(@CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Res() reply: FastifyReply) {
    const { fileName, pdf } = await this.documents.manifest(id, companyId);
    this.sendPdf(reply, fileName, pdf);
  }

  @Get(':id/bundle/pdf')
  @RequirePermissions(PERMISSIONS.MANIFEST_ASSIGN, PERMISSIONS.DRIVER_RUN_VIEW)
  async bundle(@CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Res() reply: FastifyReply) {
    const { fileName, pdf } = await this.documents.bundle(id, companyId);
    this.sendPdf(reply, fileName, pdf);
  }

  private sendPdf(reply: FastifyReply, fileName: string, pdf: Buffer) {
    reply
      .header('Content-Type', 'application/pdf')
      .header('Content-Disposition', `inline; filename="${fileName}"`)
      .header('Content-Length', pdf.length)
      .send(pdf);
  }
}
