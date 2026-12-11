import { Injectable, Logger, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { inList } from '../../common/utils/bounded';
import { createReadPool, Pool, readQuery } from './pg-reader';
import { SettingsSnapshotService } from '../settings/settings-snapshot.service';

/** An order's invoice as compliance holds it, while it stands. ewayStatus null: the invoice has no e-Way Bill row. */
export interface LiveOrderDocument {
  // Null while its number is pending from Tally (0.2.0 step 4-1, 4-2): the invoice stands all the same
  docNo: string | null;
  einvoiceStatus: string | null;
  ewayStatus: string | null;
  // The bill itself (0.2.0 step 5-11b): its id for Extend, its validity, and the end of its extend window (validUpto + the window)
  ewayBillId: string | null;
  ewayValidUpto: Date | null;
  ewayExtendableUntil: Date | null;
}

/**
 * Reads the e-Way Bill threshold of each book from this service's snapshot of compliance's settings (0.2.0 D2-47, last known
 * good), and compliance-einvoice-service's contract view v_live_order_documents (the invoices still standing on orders, with their e-Way Bill status), connecting as
 * choice_compliance_reader. Optional: without COMPLIANCE_READ_DATABASE_URL it is off, and so is the e-Way Bill need on
 * trip stops; nothing else depends on it. These values only fill a screen, so an outage reads as nothing known.
 */
@Injectable()
export class ComplianceReaderService implements OnModuleDestroy {
  private readonly logger = new Logger(ComplianceReaderService.name);
  private readonly pool: Pool | null;

  constructor(
    config: ConfigService,
    private readonly snapshot: SettingsSnapshotService,
  ) {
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
      return new Prisma.Decimal((await this.snapshot.current(companyId)).settings.ewayThreshold);
    } catch {
      // Display only (compliance decides the e-Way Bill itself when it issues the invoice): a refused snapshot reads as not known
      return null;
    }
  }

  /** The invoice still standing on each order, by order id. Empty when off or unreachable. */
  async liveDocuments(companyId: string, orderIds: string[]): Promise<Map<string, LiveOrderDocument>> {
    const unique = [...new Set(orderIds.filter(Boolean))];
    if (!this.pool || unique.length === 0) return new Map();
    try {
      const rows = await readQuery<{
        order_id: string;
        doc_no: string | null;
        einvoice_status: string | null;
        eway_status: string | null;
        eway_bill_id: string | null;
        eway_valid_upto: Date | null;
        eway_extendable_until: Date | null;
      }>(
        this.pool,
        'choice_compliance_db',
        `SELECT order_id, doc_no, einvoice_status, eway_status, eway_bill_id, eway_valid_upto, eway_extendable_until
           FROM v_live_order_documents WHERE company_id = $1 AND order_id = ANY($2::uuid[]) LIMIT $3`,
        [companyId, inList(unique), unique.length],
      );
      return new Map(
        rows.map((r) => [
          r.order_id,
          { docNo: r.doc_no, einvoiceStatus: r.einvoice_status, ewayStatus: r.eway_status, ewayBillId: r.eway_bill_id, ewayValidUpto: r.eway_valid_upto, ewayExtendableUntil: r.eway_extendable_until },
        ]),
      );
    } catch {
      return new Map();
    }
  }

  /**
   * The company's seller block for the printed trip manifest (0.2.0 D2-48), from compliance's v_company_master: the name,
   * address, GSTIN and FSSAI as the company master holds them now. Unlike the reads above, a print needs it: off or
   * unreadable is 503 RENDER_UNAVAILABLE.
   */
  async sellerOf(companyId: string): Promise<{ name: string; address: string | null; city: string | null; pincode: string | null; stateCode: string | null; gstin: string | null; pan: string | null; phone: string | null; email: string | null; fssai: string | null }> {
    if (this.pool) {
      try {
        const rows = await readQuery<any>(
          this.pool,
          'choice_compliance_db',
          'SELECT name, address, city, pincode, state_code, gstin, pan, phone, email, fssai FROM v_company_master WHERE company_id = $1 LIMIT 1',
          [companyId],
        );
        const r = rows[0];
        if (r) return { name: r.name, address: r.address, city: r.city, pincode: r.pincode, stateCode: r.state_code, gstin: r.gstin, pan: r.pan, phone: r.phone, email: r.email, fssai: r.fssai };
      } catch {
        // readQuery has logged it
      }
    }
    throw new ServiceUnavailableException({ error: 'RENDER_UNAVAILABLE', message: "The company's details could not be read for the print; try again in a moment." });
  }
}
