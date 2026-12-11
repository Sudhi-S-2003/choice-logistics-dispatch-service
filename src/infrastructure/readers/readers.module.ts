import { Global, Module } from '@nestjs/common';
import { SettingsSnapshotService } from '../settings/settings-snapshot.service';
import { OrderReaderService } from './order-reader.service';
import { CustomerContactReaderService } from './customer-contact-reader.service';
import { StaffReaderService } from './staff-reader.service';
import { ComplianceReaderService } from './compliance-reader.service';

/**
 * Read-only pg pools onto sibling services' contract views (AGENT.md §3.5).
 */
@Global()
@Module({
  providers: [SettingsSnapshotService, OrderReaderService, CustomerContactReaderService, StaffReaderService, ComplianceReaderService],
  exports: [SettingsSnapshotService, OrderReaderService, CustomerContactReaderService, StaffReaderService, ComplianceReaderService],
})
export class ReadersModule {}
