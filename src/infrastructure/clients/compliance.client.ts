import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { callDownstream } from './downstream-http';

export interface GenerateDocumentsRequest {
  companyCode: string;
  docType: 'INV';
  isB2B: boolean;
  orderId: string;
  customerId: string;
  buyerGstin: string | null;
  buyerStateCode: string | null;
  // Null: the stop has none (0.2.0 D2-52, D6)
  distanceKm: number | null;
  vehicleNo: string;
  // The trip's freight (taxed at 18%, SAC 9965: 0.2.0 D2-52), and the invoice's value with it and its GST, rounded to the rupee:
  // compliance refuses another total
  otherCharges: number;
  totalValue: number;
}

/** An order's e-Way Bill that has expired (EXPIRED, or ACTIVE past validUpto), and until when it can still be extended. */
export interface ExpiredEwayBill {
  orderId: string;
  docNo: string | null;
  ewayBillId: string;
  ewbNo: string;
  status: string;
  validUpto: string;
  extendableUntil: string;
  canExtend: boolean;
}

/** POST /compliance/release-check (0.2.0 step 5-11b): ewayBillsExpired is optional, so an older compliance still answers. */
export interface ReleaseCheckAnswer {
  ready: true;
  ewayBillsExpired?: ExpiredEwayBill[];
}

export interface GeneratedDocuments {
  // Null while Tally numbers the series and has not given the number yet (0.2.0 step 4-1): the stop is invoiced all the same
  // (invoicedAt), waits at its papers check, and takes the number from the order (step 4-2)
  invoiceNo: string | null;
  einvoice: { irn: string; ackNo?: string; ackDate?: string; signedQr?: string } | null;
  ewayBill: { ewbNo: string; validUpto?: string; [key: string]: unknown } | null;
  // PENDING_RETRY means the number exists and the retry worker is still obtaining the IRN or e-Way Bill
  einvoiceStatus: string;
  ewayBillStatus: string;
  ewayBillId: string | null;
  ewayBillVehicleNo: string | null;
  // A Bill of Supply (every line 0%, no freight): no IRN
  billOfSupply?: boolean;
  // The freight as invoiced, its GST inside the taxes; otherCharges is only what is charged outside the tax (none today)
  freight: number;
  otherCharges: number;
  roundOff: number;
  invoiceValue: number;
}

/**
 * Command client for compliance-einvoice-service (sequential invoice, IRN & QR, e-Way Bill).
 */
// Longer than compliance waits for the government portal (28 s), so its answer is read
const PORTAL_TIMEOUT_MS = 30_000;

@Injectable()
export class ComplianceClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(config: ConfigService) {
    this.baseUrl = config.get<string>('COMPLIANCE_SERVICE_URL', 'http://localhost:4007');
    this.timeoutMs = Number(config.get<string>('COMPLIANCE_TIMEOUT_MS', '8000'));
  }

  // Longer budget than internal calls (AGENT.md §3.8): compliance waits on the government IRP / e-Way Bill APIs
  generateDocuments(token: string, body: GenerateDocumentsRequest): Promise<GeneratedDocuments> {
    return callDownstream<GeneratedDocuments>({
      service: 'compliance-einvoice-service',
      baseUrl: this.baseUrl,
      path: '/compliance/generate-documents',
      method: 'POST',
      token,
      companyId: body.companyCode,
      body,
      timeoutMs: this.timeoutMs,
    });
  }

  /**
   * May these orders be invoiced now? 409 BATCH_EXPIRED names each order and batch that expired since it was picked. The answer lists
   * the expired e-Way Bills of the orders invoiced already (0.2.0 step 5-11b): those cannot carry the goods out again.
   */
  releaseCheck(token: string, companyId: string, orderIds: string[]) {
    return callDownstream<ReleaseCheckAnswer>({
      service: 'compliance-einvoice-service',
      baseUrl: this.baseUrl,
      path: '/compliance/release-check',
      method: 'POST',
      token,
      companyId,
      body: { orderIds },
      timeoutMs: this.timeoutMs,
    });
  }

  /** Part B: the goods go out on another vehicle. Same invoice, same e-Way Bill number. Compliance waits for the portal's answer. */
  updateEwayVehicle(token: string, companyId: string, ewayBillId: string, body: { vehicleNo: string; reasonCode: string; remark?: string }) {
    // tallyAlter (0.2.0 piece 13a): REQUESTED when the sale's voucher, waiting or in Tally, must follow the new vehicle; null when not
    return callDownstream<{ vehicleNo?: string; partB?: { vehicleNo: string; updatedAt: string | null }; tallyAlter?: string | null }>({
      service: 'compliance-einvoice-service',
      baseUrl: this.baseUrl,
      path: `/compliance/eway-bills/${encodeURIComponent(ewayBillId)}/vehicle`,
      method: 'PUT',
      token,
      companyId,
      body,
      timeoutMs: Math.max(this.timeoutMs, PORTAL_TIMEOUT_MS),
    });
  }
}
