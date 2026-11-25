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
  distanceKm: number;
  vehicleNo: string;
  // The trip's freight, and the invoice's value with it, rounded to the rupee: compliance refuses another total
  otherCharges: number;
  totalValue: number;
}

export interface GeneratedDocuments {
  invoiceNo: string;
  einvoice: { irn: string; ackNo?: string; ackDate?: string; signedQr?: string } | null;
  ewayBill: { ewbNo: string; validUpto?: string; [key: string]: unknown } | null;
  // PENDING_RETRY means the number exists and the retry worker is still obtaining the IRN or e-Way Bill
  einvoiceStatus: string;
  ewayBillStatus: string;
  ewayBillId: string | null;
  ewayBillVehicleNo: string | null;
  otherCharges: number;
  roundOff: number;
  invoiceValue: number;
}

/**
 * Command client for compliance-einvoice-service (sequential invoice, IRN & QR, e-Way Bill).
 */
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

  /** May these orders be invoiced now? 409 BATCH_EXPIRED names each order and batch that expired since it was picked. */
  releaseCheck(token: string, companyId: string, orderIds: string[]) {
    return callDownstream<{ ready: true }>({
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

  /** Part B: the goods go out on another vehicle. Same invoice, same e-Way Bill number. */
  updateEwayVehicle(token: string, companyId: string, ewayBillId: string, body: { vehicleNo: string; reasonCode: string; remark?: string }) {
    return callDownstream<{ vehicleNo?: string; partB?: { vehicleNo: string; updatedAt: string | null } }>({
      service: 'compliance-einvoice-service',
      baseUrl: this.baseUrl,
      path: `/compliance/eway-bills/${encodeURIComponent(ewayBillId)}/vehicle`,
      method: 'PUT',
      token,
      companyId,
      body,
      timeoutMs: this.timeoutMs,
    });
  }
}
