import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { inList } from '../../common/utils/bounded';
import { createReadPool, Pool, readQuery } from './pg-reader';

/** An order's invoice as compliance holds it, while it stands. ewayStatus null: the invoice has no e-Way Bill row. */
export interface LiveOrderDocument {
  docNo: string;
  einvoiceStatus: string | null;
  ewayStatus: string | null;
}

/**
 * Reads compliance-einvoice-service through its contract views v_system_settings (the e-Way Bill threshold of each book)
 * and v_live_order_documents (the invoices still standing on orders, with their e-Way Bill status), connecting as
 * choice_compliance_reader. Optional: without COMPLIANCE_READ_DATABASE_URL it is off, and so is the e-Way Bill need on
 * trip stops; nothing else depends on it. These values only fill a screen, so an outage reads as nothing known.
 */
@Injectable()
export class ComplianceReaderService implements OnModuleDestroy {
  private readonly logger = new Logger(ComplianceReaderService.name);
  private readonly pool: Pool | null;

  constructor(config: ConfigService) {
    const url = config.get<string>('COMPLIANCE_READ_DATABASE_URL')?.trim();
    this.pool = url ? createReadPool(this.logger, url, 'logistics-dispatch-service', Number(config.get<string>('READ_POOL_MAX', '10'))) : null;
    if (!this.pool) {
      this.logger.log('COMPLIANCE_READ_DATABASE_URL is not set: the e-Way Bill need on trip stops is off (ewayBillNeeded and ewayStatus read null)');
    }
  }

  get enabled(): boolean {
    return this.pool !== null;
  }

  async onModuleDestroy() {
    await this.pool?.end();
  }

  /** The book's e-Way Bill threshold (compliance's settings; 0 when the book has none set). Null when off, unknown or unreachable. */
  async ewayThreshold(companyId: string): Promise<Prisma.Decimal | null> {
    if (!this.pool) return null;
    try {
      const rows = await readQuery<{ eway_threshold: string | number | null }>(
        this.pool,
        'choice_compliance_db',
        'SELECT eway_threshold FROM v_system_settings WHERE company_id = $1 LIMIT 1',
        [companyId],
      );
      const value = rows[0]?.eway_threshold;
      return value === undefined || value === null ? null : new Prisma.Decimal(value);
    } catch {
      return null;
    }
  }

  /** The invoice still standing on each order, by order id. Empty when off or unreachable. */
  async liveDocuments(companyId: string, orderIds: string[]): Promise<Map<string, LiveOrderDocument>> {
    const unique = [...new Set(orderIds.filter(Boolean))];
    if (!this.pool || unique.length === 0) return new Map();
    try {
      const rows = await readQuery<{ order_id: string; doc_no: string; einvoice_status: string | null; eway_status: string | null }>(
        this.pool,
        'choice_compliance_db',
        `SELECT order_id, doc_no, einvoice_status, eway_status
           FROM v_live_order_documents WHERE company_id = $1 AND order_id = ANY($2::text[]) LIMIT $3`,
        [companyId, inList(unique), unique.length],
      );
      return new Map(rows.map((r) => [r.order_id, { docNo: r.doc_no, einvoiceStatus: r.einvoice_status, ewayStatus: r.eway_status }]));
    } catch {
      return new Map();
    }
  }
}
