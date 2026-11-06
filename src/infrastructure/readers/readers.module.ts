import { Global, Module } from '@nestjs/common';
import { OrderReaderService } from './order-reader.service';
import { CustomerContactReaderService } from './customer-contact-reader.service';
import { StaffReaderService } from './staff-reader.service';

/**
 * Read-only pg pools onto sibling services' contract views (AGENT.md §3.5).
 */
@Global()
@Module({
  providers: [OrderReaderService, CustomerContactReaderService, StaffReaderService],
  exports: [OrderReaderService, CustomerContactReaderService, StaffReaderService],
})
export class ReadersModule {}
