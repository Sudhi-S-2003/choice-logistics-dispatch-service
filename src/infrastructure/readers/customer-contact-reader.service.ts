import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { inList } from '../../common/utils/bounded';
import { createReadPool, Pool, readQuery } from './pg-reader';

export interface CustomerContact {
  customerId: string;
  name: string;
  phone: string | null;
  address: string | null;
  area: string | null;
  pincode: string | null;
  distanceKm: Prisma.Decimal | null;
  gstin: string | null;
  stateCode: string | null;
}

/**
 * Reads customer-receivables-service contact data through its contract view v_customer_contact.
 */
@Injectable()
export class CustomerContactReaderService implements OnModuleDestroy {
  private readonly logger = new Logger(CustomerContactReaderService.name);
  private readonly pool: Pool;

  constructor(config: ConfigService) {
    this.pool = createReadPool(
      this.logger,
      config.get<string>('CUSTOMER_READ_DATABASE_URL'),
      'logistics-dispatch-service',
      Number(config.get<string>('READ_POOL_MAX', '10')),
    );
  }

  async onModuleDestroy() {
    await this.pool.end();
  }

  async findContacts(customerIds: string[]): Promise<Map<string, CustomerContact>> {
    const ids = [...new Set(customerIds)];
    if (ids.length === 0) return new Map();
    const rows = await readQuery<any>(
      this.pool,
      'choice_customer_db',
      `SELECT customer_id, name, phone, address, area, pincode, distance_km, gstin, state_code
         FROM v_customer_contact WHERE customer_id = ANY($1::uuid[]) LIMIT $2`,
      [inList(ids), ids.length],
    );
    return new Map(
      rows.map((r) => [
        r.customer_id,
        {
          customerId: r.customer_id,
          name: r.name,
          phone: r.phone,
          address: [r.address, r.area, r.pincode].filter(Boolean).join(', ') || null,
          area: r.area,
          pincode: r.pincode,
          distanceKm: r.distance_km === null ? null : new Prisma.Decimal(r.distance_km),
          gstin: r.gstin,
          stateCode: r.state_code,
        },
      ]),
    );
  }
}
