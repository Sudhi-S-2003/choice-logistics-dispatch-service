import { Global, Module } from '@nestjs/common';
import { ComplianceClient } from './compliance.client';

@Global()
@Module({
  providers: [ComplianceClient],
  exports: [ComplianceClient],
})
export class ClientsModule {}
