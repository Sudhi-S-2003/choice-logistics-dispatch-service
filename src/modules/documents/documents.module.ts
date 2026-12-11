import { Module } from '@nestjs/common';
import { DocumentRenderClient } from '../../infrastructure/render/document-render.client';
import { DocumentsController } from './documents.controller';
import { DocumentsService } from './documents.service';
import { PhotosController } from './photos.controller';

@Module({
  controllers: [DocumentsController, PhotosController],
  // The trip manifest PDF, drawn by document-render-service (0.2.0 D2-48)
  providers: [DocumentsService, DocumentRenderClient],
})
export class DocumentsModule {}
