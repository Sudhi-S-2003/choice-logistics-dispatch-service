import { Injectable, Logger } from '@nestjs/common';
import { Prisma, Vehicle } from '@prisma/client';
import { ComplianceClient } from '../../infrastructure/clients/compliance.client';
import { EWB_PART_B_REASON_OTHER } from '../../common/constants/business.constants';
import { toNumber } from '../../common/utils/money.util';

export type MintableStop = Pick<
  Prisma.TripStopUncheckedCreateInput,
  'orderId' | 'customerId' | 'customerGstin' | 'customerStateCode' | 'orderNo'
> & {
  id?: string;
  invoiceNo?: string | null;
  einvoice?: unknown;
  ewayBill?: unknown;
  distanceKm?: unknown;
  grandTotal: Prisma.Decimal;
  extraCharges: Prisma.Decimal;
};

export interface MintedInvoice {
  stopId: string;
  orderId: string;
  invoiceNo: string;
  irn: string | null;
  ewbNo: string | null;
  einvoice: Prisma.InputJsonValue | null;
  ewayBill: Prisma.InputJsonValue | null;
  /** Already invoiced (returned to the depot): same documents, only Part B may have changed. */
  reused: boolean;
  /** Set when Part B moved to this trip's vehicle: from and to. */
  partB: { from: string | null; to: string } | null;
}

/** "KL-01-CD-4512" as an e-Way Bill writes it: "KL01CD4512". */
export const vehicleNoFor = (regNumber: string) => regNumber.replace(/[^A-Za-z0-9]/g, '').toUpperCase();

/**
 * Step 3 of secure dispatch: tax invoice, IRN & QR, e-Way Bill per stop.
 * compliance-einvoice-service is the only issuer. The call is idempotent, so releasing again after a failure is safe.
 */
@Injectable()
export class InvoiceMintingService {
  private readonly logger = new Logger(InvoiceMintingService.name);

  constructor(private readonly compliance: ComplianceClient) {}

  async mintForStop(token: string, companyId: string, stop: MintableStop, vehicle: Vehicle): Promise<MintedInvoice> {
    if (stop.invoiceNo) return this.keepDocuments(token, companyId, stop, vehicle);

    const docs = await this.compliance.generateDocuments(token, {
      companyCode: companyId,
      docType: 'INV',
      isB2B: !!stop.customerGstin,
      orderId: stop.orderId,
      customerId: stop.customerId,
      buyerGstin: stop.customerGstin ?? null,
      buyerStateCode: stop.customerStateCode ?? null,
      distanceKm: stop.distanceKm === null || stop.distanceKm === undefined ? 0 : toNumber(stop.distanceKm as Prisma.Decimal),
      vehicleNo: vehicleNoFor(vehicle.regNumber),
      totalValue: toNumber(stop.grandTotal.plus(stop.extraCharges)),
    });
    if (docs.einvoiceStatus === 'PENDING_RETRY' || docs.ewayBillStatus === 'PENDING_RETRY') {
      this.logger.warn(`${stop.orderNo} ${docs.invoiceNo}: IRP documents pending retry (e-invoice ${docs.einvoiceStatus}, e-way ${docs.ewayBillStatus})`);
    }
    return {
      stopId: stop.id ?? '',
      orderId: stop.orderId,
      invoiceNo: docs.invoiceNo,
      irn: docs.einvoice?.irn ?? null,
      ewbNo: docs.ewayBill?.ewbNo ?? null,
      einvoice: (docs.einvoice as Prisma.InputJsonValue) ?? null,
      ewayBill: (docs.ewayBill as Prisma.InputJsonValue) ?? null,
      reused: false,
      partB: null,
    };
  }

  /** An invoiced order keeps its invoice, IRN and e-Way Bill. Only Part B follows the goods onto this vehicle. */
  async keepDocuments(token: string, companyId: string, stop: MintableStop, vehicle: Vehicle): Promise<MintedInvoice> {
    const moved = await this.updatePartB(token, companyId, stop.ewayBill, vehicle);
    return {
      stopId: stop.id ?? '',
      orderId: stop.orderId,
      invoiceNo: stop.invoiceNo as string,
      irn: (stop.einvoice as { irn?: string } | null)?.irn ?? null,
      ewbNo: (stop.ewayBill as { ewbNo?: string } | null)?.ewbNo ?? null,
      einvoice: (stop.einvoice as Prisma.InputJsonValue) ?? null,
      ewayBill: moved?.ewayBill ?? (stop.ewayBill as Prisma.InputJsonValue) ?? null,
      reused: true,
      partB: moved?.partB ?? null,
    };
  }

  /** Nothing to do without an e-Way Bill, or when it already names this vehicle, so a retry changes nothing. */
  private async updatePartB(token: string, companyId: string, ewayBill: unknown, vehicle: Vehicle) {
    const bill = ewayBill as { id?: string; ewbNo?: string; vehicleNo?: string | null } | null | undefined;
    const to = vehicleNoFor(vehicle.regNumber);
    if (!bill?.id || bill.vehicleNo === to) return null;
    await this.compliance.updateEwayVehicle(token, companyId, bill.id, { vehicleNo: to, reasonCode: EWB_PART_B_REASON_OTHER, remark: 'Goods moved to another vehicle' });
    return {
      ewayBill: { ...bill, vehicleNo: to, partBUpdatedAt: new Date().toISOString() } as Prisma.InputJsonValue,
      partB: { from: bill.vehicleNo ?? null, to },
    };
  }
}
