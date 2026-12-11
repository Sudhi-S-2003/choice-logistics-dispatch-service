import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { Prisma, Vehicle } from '@prisma/client';
import { ComplianceClient, ExpiredEwayBill } from '../../infrastructure/clients/compliance.client';
import { ERROR_CODES, EWB_PART_B_REASON_OTHER } from '../../common/constants/business.constants';
import { formatInstant } from '../../common/utils/date.util';
import { dec, toNumber, ZERO } from '../../common/utils/money.util';
import { invoiceText } from '../../common/utils/invoice-number.util';

export type MintableStop = Pick<
  Prisma.TripStopUncheckedCreateInput,
  'orderId' | 'customerId' | 'customerGstin' | 'customerStateCode' | 'orderNo'
> & {
  id?: string;
  invoiceNo?: string | null;
  // The stop's invoiced state (0.2.0 piece 13): an invoiced stop keeps its documents
  invoicedAt?: Date | null;
  einvoice?: unknown;
  ewayBill?: unknown;
  distanceKm?: unknown;
  grandTotal: Prisma.Decimal;
  extraCharges: Prisma.Decimal;
};

export interface MintedInvoice {
  stopId: string;
  orderId: string;
  /** Null while the number is pending from Tally (0.2.0 step 4-2): never written over a number, stamped at the start or delivery. */
  invoiceNo: string | null;
  /** The stop's invoiced state, written with invoiceNo (0.2.0 piece 13): the stop's own when it was invoiced already, else now. */
  invoicedAt: Date;
  irn: string | null;
  ewbNo: string | null;
  einvoice: Prisma.InputJsonValue | null;
  ewayBill: Prisma.InputJsonValue | null;
  /** The invoice as compliance numbered it: its freight (taxed at 18%, D2-52) and its value, rounded to the rupee. Null: not asked. */
  invoice: { freight: Prisma.Decimal; value: Prisma.Decimal } | null;
  /** Already invoiced (returned to the depot): same documents, only Part B may have changed. */
  reused: boolean;
  /** Invoiced by a release of this trip that did not finish (0.2.0 step 5-11b): reused is false, its first release. */
  earlierAttempt?: boolean;
  /**
   * Set when Part B moved to this trip's vehicle: from and to, and compliance's tallyAlter of the bill (0.2.0 piece 13a): REQUESTED
   * when the sale is waiting or in Tally and its voucher must follow the new vehicle; null when the sale was not sent.
   */
  partB: { from: string | null; to: string; tallyAlter?: string | null } | null;
}

/**
 * A stop's money as its invoice has it: grandTotal + extraCharges is the invoice's value wherever the stop is shown or published,
 * and the driver collects what is left of it. Nothing when compliance was not asked.
 */
export function invoicedFigures(stop: { paymentMode: string; grandTotal: Prisma.Decimal; extraCharges: Prisma.Decimal; collectable: Prisma.Decimal }, m: MintedInvoice) {
  if (!m.invoice) return {};
  const { freight, value } = m.invoice;
  const due = stop.collectable.plus(value).minus(stop.grandTotal).minus(stop.extraCharges);
  return {
    // grandTotal keeps the freight's GST: only the freight's own value is extraCharges
    extraCharges: freight,
    grandTotal: value.minus(freight),
    collectable: stop.paymentMode === 'CREDIT' ? ZERO : due.gt(0) ? due : ZERO,
  };
}

/** The document, or what it waits for: null when the invoice needs none (stop-papers.service.ts reads it back). */
function paper(issued: object | null, status: string | undefined, known: object = {}): Prisma.InputJsonValue | null {
  if (issued) return issued as Prisma.InputJsonValue;
  return !status || status === 'NOT_APPLICABLE' ? null : ({ ...known, status } as Prisma.InputJsonValue);
}

/**
 * Where an expired e-Way Bill stopped a stop, and what the refusal says (0.2.0 step 5-11b): the release of a load-checked trip, a
 * stop added to a truck on the road, or one moved onto a released truck. Nothing is claimed, numbered or moved in any of them.
 */
export type HeldBy = 'release' | 'add' | 'move';
const HELD_WORDS: Record<HeldBy, { lead: string; extend: string; closed: string }> = {
  release: {
    lead: 'Release held, no new invoice was made.',
    extend: 'Extend it, or take the order off this trip.',
    closed: 'Revoke the order from this trip: it goes back to the depot with its invoice, and a new e-Way Bill cannot be made for the same invoice.',
  },
  add: {
    lead: 'Not added, nothing changed.',
    extend: 'Extend it first.',
    closed: 'It cannot go out on this invoice again: a new e-Way Bill cannot be made for the same invoice. Settle it with a credit note.',
  },
  move: {
    lead: 'Not moved, Part B unchanged.',
    extend: 'Extend it first.',
    closed: 'It cannot go out on this invoice again: a new e-Way Bill cannot be made for the same invoice. Bring it back to the depot and settle it with a credit note.',
  },
};

/** A stop asked of the release check: its order, and its number and id for the refusal. */
export interface ReleasableStop {
  id?: string;
  orderId: string;
  orderNo: string;
}

/** One stop held by an expired e-Way Bill, as the 409 names it (details.stops). */
export interface ExpiredEwayStop {
  stopId: string | null;
  orderId: string;
  orderNo: string;
  invoiceNo: string | null;
  ewayBillId: string;
  ewbNo: string;
  validUpto: string;
  extendableUntil: string;
  canExtend: boolean;
}

/**
 * The 409 EWAY_BILL_EXPIRED_ON_STOP body for the stops whose e-Way Bill has expired, or null when none has. Goods do not move on an
 * expired e-Way Bill: inside the extend window (validUpto + EWB_EXTEND_WINDOW_HOURS_AFTER, compliance's rule) the way out is Extend,
 * past it the order comes off the truck, because a second e-Way Bill for the same invoice is not made (one bill per invoice; the
 * portal refuses a second on the same document number; business-logic section 7). Never says the trip started: it has not.
 */
export function expiredEwayRefusal(stops: ReleasableStop[], expired: ExpiredEwayBill[], by: HeldBy = 'release'): { error: string; message: string; details: { stops: ExpiredEwayStop[] } } | null {
  const byOrder = new Map(expired.map((b) => [b.orderId, b]));
  const held: ExpiredEwayStop[] = stops.flatMap((s) => {
    const b = byOrder.get(s.orderId);
    return b
      ? [{ stopId: s.id ?? null, orderId: s.orderId, orderNo: s.orderNo, invoiceNo: b.docNo, ewayBillId: b.ewayBillId, ewbNo: b.ewbNo, validUpto: b.validUpto, extendableUntil: b.extendableUntil, canExtend: b.canExtend }]
      : [];
  });
  if (held.length === 0) return null;
  const said = HELD_WORDS[by];
  const words = held.map((h) => {
    const head = `${h.orderNo}: its e-Way Bill ${h.ewbNo}${h.invoiceNo ? ` (invoice ${h.invoiceNo})` : ''} expired on ${formatInstant(h.validUpto)}`;
    return h.canExtend
      ? `${head}; it can be extended until ${formatInstant(h.extendableUntil)}. ${said.extend}`
      : `${head} and can no longer be extended (the window closed on ${formatInstant(h.extendableUntil)}). ${said.closed}`;
  });
  return {
    error: ERROR_CODES.EWAY_BILL_EXPIRED_ON_STOP,
    message: `${said.lead} ${words.join(' ')}`,
    details: { stops: held },
  };
}

/** "KL-01-CD-4512" as an e-Way Bill writes it: "KL01CD4512". */
export const vehicleNoFor = (regNumber: string) => regNumber.replace(/[^A-Za-z0-9]/g, '').toUpperCase();

/**
 * Step 3 of secure dispatch: tax invoice, IRN & QR, e-Way Bill per stop.
 * compliance-einvoice-service is the only issuer. The call is idempotent, so releasing again after a failure is safe: an order
 * already invoiced gets the invoice that stands, with what its documents are by now.
 */
@Injectable()
export class InvoiceMintingService {
  private readonly logger = new Logger(InvoiceMintingService.name);

  constructor(private readonly compliance: ComplianceClient) {}

  /**
   * Refused whole before the first number, so a release is never half done: 409 BATCH_EXPIRED (stock expired since it was picked)
   * from compliance, or 409 EWAY_BILL_EXPIRED_ON_STOP (0.2.0 step 5-11b, D2-60) when an order invoiced already would go out on an
   * e-Way Bill that has expired. Every stop is asked, invoiced or not, in one call: compliance skips the stock check of an invoiced
   * order and answers its bill. Also asked before a stop is added or moved onto a released truck, before Part B or a number.
   */
  async assertReleasable(token: string, companyId: string, stops: ReleasableStop[], by: HeldBy = 'release'): Promise<void> {
    if (stops.length === 0) return;
    const answer = await this.compliance.releaseCheck(token, companyId, stops.map((s) => s.orderId));
    const refusal = expiredEwayRefusal(stops, answer?.ewayBillsExpired ?? [], by);
    if (refusal) throw new ConflictException(refusal);
  }

  async mintForStop(token: string, companyId: string, stop: MintableStop, vehicle: Vehicle): Promise<MintedInvoice> {
    const docs = await this.compliance.generateDocuments(token, {
      companyCode: companyId,
      docType: 'INV',
      isB2B: !!stop.customerGstin,
      orderId: stop.orderId,
      customerId: stop.customerId,
      buyerGstin: stop.customerGstin ?? null,
      buyerStateCode: stop.customerStateCode ?? null,
      // A stop with no distance sends null, never 0 as if it were real: compliance takes the customer's, else leaves it unknown and the
      // e-Way Bill portal works it out from the pincodes (0.2.0 D2-52, D6)
      distanceKm: stop.distanceKm === null || stop.distanceKm === undefined ? null : toNumber(stop.distanceKm as Prisma.Decimal),
      vehicleNo: vehicleNoFor(vehicle.regNumber),
      otherCharges: toNumber(stop.extraCharges),
      totalValue: toNumber(stop.grandTotal.plus(stop.extraCharges)),
    });
    // The stop's own number when it has one (invoiced before): a number never gives way to none
    const invoiceNo = docs.invoiceNo ?? stop.invoiceNo ?? null;
    if (!invoiceNo) {
      // Invoiced, its number pending from Tally (0.2.0 step 4-2): the IRN and the e-Way Bill follow the number, the stop waits for them
      this.logger.log(`${stop.orderNo}: invoiced, ${invoiceText(invoiceNo)}; the IRN and e-Way Bill follow it`);
    } else if (docs.einvoiceStatus === 'PENDING_RETRY' || docs.ewayBillStatus === 'PENDING_RETRY') {
      this.logger.warn(`${stop.orderNo} ${invoiceNo}: IRP documents pending retry (e-invoice ${docs.einvoiceStatus}, e-way ${docs.ewayBillStatus})`);
    }
    const ewayBill = paper(docs.ewayBill, docs.ewayBillStatus, { id: docs.ewayBillId, vehicleNo: docs.ewayBillVehicleNo });
    const moved = await this.updatePartB(token, companyId, ewayBill, vehicle);
    return {
      stopId: stop.id ?? '',
      orderId: stop.orderId,
      invoiceNo,
      invoicedAt: stop.invoicedAt ?? new Date(),
      irn: docs.einvoice?.irn ?? null,
      ewbNo: docs.ewayBill?.ewbNo ?? null,
      einvoice: paper(docs.einvoice, docs.einvoiceStatus),
      ewayBill: moved?.ewayBill ?? ewayBill,
      invoice: { freight: dec(docs.freight), value: dec(docs.invoiceValue) },
      reused: !!stop.invoicedAt,
      partB: moved?.partB ?? null,
    };
  }

  /** An invoiced order keeps its invoice, IRN and e-Way Bill. Only Part B follows the goods onto this vehicle. */
  async keepDocuments(token: string, companyId: string, stop: MintableStop, vehicle: Vehicle): Promise<MintedInvoice> {
    const moved = await this.updatePartB(token, companyId, stop.ewayBill, vehicle);
    return {
      stopId: stop.id ?? '',
      orderId: stop.orderId,
      invoiceNo: stop.invoiceNo ?? null,
      invoicedAt: stop.invoicedAt ?? new Date(),
      irn: (stop.einvoice as { irn?: string } | null)?.irn ?? null,
      ewbNo: (stop.ewayBill as { ewbNo?: string } | null)?.ewbNo ?? null,
      einvoice: (stop.einvoice as Prisma.InputJsonValue) ?? null,
      ewayBill: moved?.ewayBill ?? (stop.ewayBill as Prisma.InputJsonValue) ?? null,
      invoice: null,
      reused: true,
      partB: moved?.partB ?? null,
    };
  }

  /** Nothing to do without an e-Way Bill, or when it already names this vehicle, so a retry changes nothing. */
  private async updatePartB(token: string, companyId: string, ewayBill: unknown, vehicle: Vehicle) {
    const bill = ewayBill as { id?: string; ewbNo?: string; vehicleNo?: string | null; status?: string } | null | undefined;
    const to = vehicleNoFor(vehicle.regNumber);
    if (!bill?.id || bill.vehicleNo === to || bill.status === 'CANCELLED') return null;
    const updated = await this.compliance.updateEwayVehicle(token, companyId, bill.id, { vehicleNo: to, reasonCode: EWB_PART_B_REASON_OTHER, remark: 'Goods moved to another vehicle' });
    return {
      ewayBill: { ...bill, vehicleNo: to, partBUpdatedAt: new Date().toISOString() } as Prisma.InputJsonValue,
      partB: { from: bill.vehicleNo ?? null, to, tallyAlter: updated?.tallyAlter ?? null },
    };
  }
}
