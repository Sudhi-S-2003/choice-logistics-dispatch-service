import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { LoggerModule } from 'nestjs-pino';
import { loggerModuleParams } from './infrastructure/logging/logger.config';
import { DatabaseModule } from './infrastructure/database/database.module';
import { CacheModule } from './infrastructure/cache/cache.module';
import { MessagingModule } from './infrastructure/messaging/messaging.module';
import { ClientsModule } from './infrastructure/clients/clients.module';
import { ReadersModule } from './infrastructure/readers/readers.module';
import { StorageModule } from './infrastructure/storage/storage.module';
import { TripsModule } from './modules/trips/trips.module';
import { DispatchModule } from './modules/dispatch/dispatch.module';
import { SecurityModule } from './modules/security/security.module';
import { DriverModule } from './modules/driver/driver.module';
import { FleetModule } from './modules/fleet/fleet.module';
import { DocumentsModule } from './modules/documents/documents.module';
import { HealthModule } from './modules/health/health.module';
import { ExitAfterShutdown } from './infrastructure/shutdown/exit-after-shutdown.service';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    // Root module only; it is global
    LoggerModule.forRootAsync({ useFactory: loggerModuleParams }),
    DatabaseModule,
    CacheModule,
    MessagingModule,
    ClientsModule,
    ReadersModule,
    StorageModule,
    TripsModule,
    DispatchModule,
    SecurityModule,
    DriverModule,
    FleetModule,
    DocumentsModule,
    HealthModule,
  ],
  // Ends the process once shutdown has run, if a library still holds it open (0.2.0 piece 11a)
  providers: [ExitAfterShutdown],
})
export class AppModule {}
