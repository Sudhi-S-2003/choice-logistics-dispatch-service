import { ConflictException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { OrderPapers, OrderReaderService } from '../../infrastructure/readers/order-reader.service';
import { ERROR_CODES } from '../../common/constants/business.constants';

/** What goods may not travel without: the invoice number, the IRN (registered buyer) and the e-Way Bill (above the limit). */
export type Paper = 'INVOICE' | 'IRN' | 'EWAY_BILL';

export interface PaperStop {
  orderId: string;
  orderNo: string;
  invoiceNo: string | null;
  einvoice: unknown;
  ewayBill: unknown;
}

export interface CheckedStop<S extends PaperStop> {
  stop: S;
  missing: Paper[];
  held?: OrderPapers;
}

/**
 * Invoiced by a release of this trip that did not finish (0.2.0 step 5-11b, D2-60): the trip is still at the gate, and the stop's
 * invoice is younger than the stop (a release writes invoicedAt on the stop it numbers; an order returned to the depot comes onto a
 * trip with the invoice it had). Such an order keeps its invoice and e-Way Bill, and is no "returned order": its customer has not
 * had the invoice, and it goes out on its first release.
 */
export function invoicedByEarlierAttempt(stop: { invoicedAt: Date | null; createdAt: Date }, tripStatus: string): boolean {
  return (tripStatus === 'LOADING' || tripStatus === 'LOAD_CHECKED') && !!stop.invoicedAt && stop.invoicedAt.getTime() >= stop.createdAt.getTime();
}

const PAPER_WORDS: Record<Paper, string> = { INVOICE: 'its invoice number', IRN: 'its IRN', EWAY_BILL: 'its e-Way Bill' };
const json = (value: unknown) => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null);

/**
 * A stop's `einvoice` and `ewayBill` say whether compliance made that document: null is none (an unregistered buyer, a value within
 * the e-Way Bill limit), an object without its number is one still waited for (PENDING_RETRY, DEAD_LETTER) or CANCELLED. `held`
 * is what order-sales has on the order since, a number the retry worker obtained or a cancellation included.
 */
function lacks(own: unknown, held: unknown, number: 'irn' | 'ewbNo'): boolean {
  const mine = json(own);
  if (!mine) return false;
  const since = json(held);
  if (mine.status === 'CANCELLED' || since?.cancelledAt) return true;
  return !mine[number] && !since?.[number];
}

/**
 * The papers a stop has not got. Papers of another invoice of the order never count. The printed invoice is a paper only with its
 * number, so INVOICE reads the number, not the invoiced state (0.2.0 piece 13). From step 4-2 an invoiced stop may have no number
 * yet: Tally gives it after the release, compliance tells it (choice.compliance.document_minted) and order-sales stamps it on the
 * order, so `held` (the order's papers, v_dispatch_orders) brings it here. One invoice per order: the order's number is the stop's.
 * Until it comes the stop waits here (INVOICE, and the IRN and e-Way Bill it needs, which follow the number); the trip start and the
 * delivery stamp it on the stop (stampsSince).
 */
export function missingPapers(stop: Omit<PaperStop, 'orderId' | 'orderNo'>, held?: OrderPapers): Paper[] {
  const invoiceNo = stop.invoiceNo ?? held?.invoiceNo ?? null;
  const since = held && held.invoiceNo === invoiceNo ? held : undefined;
  return [
    ...(invoiceNo ? [] : (['INVOICE'] as const)),
    ...(lacks(stop.einvoice, since?.einvoice, 'irn') ? (['IRN'] as const) : []),
    ...(lacks(stop.ewayBill, since?.ewayBill, 'ewbNo') ? (['EWAY_BILL'] as const) : []),
  ];
}

/** The document as issued since, over the stop's own that waits for it. Null when there is nothing newer to keep. */
export function issuedSince(own: unknown, held: unknown, number: 'irn' | 'ewbNo'): Record<string, unknown> | null {
  const mine = json(own);
  const since = json(held);
  if (!mine || mine[number] || !since?.[number]) return null;
  return { ...mine, status: undefined, ...since };
}

/**
 * What a checked stop takes from the order now that its papers are there (0.2.0 step 4-2): the invoice number Tally gave after the
 * release (never over a number the stop holds), and the IRN and e-Way Bill issued since for that invoice. Null: nothing to write.
 * Written with a compare-and-set on the number (stampStop), so a replay or two starts at once write it once.
 */
export function stampsSince(stop: Omit<PaperStop, 'orderId' | 'orderNo'>, held?: OrderPapers): { invoiceNo?: string; einvoice?: Record<string, unknown>; ewayBill?: Record<string, unknown> } | null {
  const invoiceNo = !stop.invoiceNo && held?.invoiceNo ? held.invoiceNo : undefined;
  const same = held && held.invoiceNo === (stop.invoiceNo ?? held.invoiceNo);
  const einvoice = same ? issuedSince(stop.einvoice, held?.einvoice, 'irn') : null;
  const ewayBill = same ? issuedSince(stop.ewayBill, held?.ewayBill, 'ewbNo') : null;
  if (!invoiceNo && !einvoice && !ewayBill) return null;
  return { ...(invoiceNo ? { invoiceNo } : {}), ...(einvoice ? { einvoice } : {}), ...(ewayBill ? { ewayBill } : {}) };
}

/**
 * Trip papers checked on the server (D-N6): a trip starts, and a stop is delivered, only with its papers. Compliance's retry worker
 * goes on meanwhile; its answer reaches the order (order-sales stamps choice.compliance.document_minted) and is read from there.
 * A refused (DEAD_LETTER) or cancelled document is not a paper: it is retried in compliance, or the stop is returned to the depot.
 */
@Injectable()
export class StopPapersService {
  constructor(private readonly orders: OrderReaderService) {}

  /** One read for all the stops. An order book that cannot be read stops only a stop that does not hold its own papers. */
  async check<S extends PaperStop>(stops: S[]): Promise<CheckedStop<S>[]> {
    let held = new Map<string, OrderPapers>();
    try {
      held = await this.orders.papersOf(stops.map((s) => s.orderId));
    } catch (err) {
      if (stops.some((s) => missingPapers(s).length > 0)) throw err;
    }
    return stops.map((stop) => ({ stop, missing: missingPapers(stop, held.get(stop.orderId)), held: held.get(stop.orderId) }));
  }

  /** 409 PAPERS_PENDING naming the stops; nothing changes, so it goes through as soon as the papers are there. */
  async assertPapers<S extends PaperStop>(stops: S[], what: string): Promise<CheckedStop<S>[]> {
    const checked = await this.check(stops);
    const waiting = checked.filter((c) => c.missing.length > 0);
    if (waiting.length === 0) return checked;
    throw new ConflictException({
      error: ERROR_CODES.PAPERS_PENDING,
      message: `${what}: ${waiting.map((w) => `${w.stop.invoiceNo ?? w.stop.orderNo} waits for ${w.missing.map((p) => PAPER_WORDS[p]).join(' and ')}`).join('; ')}. It can go as soon as they are there; billing sees why on the e-Invoice and e-Way Bill queues.`,
      details: { stops: waiting.map((w) => ({ orderId: w.stop.orderId, orderNo: w.stop.orderNo, invoiceNo: w.stop.invoiceNo, missing: w.missing })) },
    });
  }

  /**
   * Writes on each checked stop what came since its release (stampsSince): the invoice number from Tally, the IRN and the e-Way Bill.
   * In the caller's transaction (the trip start, the delivery). The number only where the stop still has none (compare-and-set), so a
   * replay or a second start at once writes nothing more, and a stop's own number is never replaced.
   */
  async stamp<S extends PaperStop & { id: string }>(tx: Prisma.TransactionClient, checked: CheckedStop<S>[]): Promise<void> {
    for (const { stop, held } of checked) {
      const stamp = stampsSince(stop, held);
      if (!stamp) continue;
      await tx.tripStop.updateMany({
        where: { id: stop.id, ...(stamp.invoiceNo ? { invoiceNo: null } : {}) },
        data: {
          ...(stamp.invoiceNo ? { invoiceNo: stamp.invoiceNo } : {}),
          ...(stamp.einvoice ? { einvoice: stamp.einvoice as Prisma.InputJsonObject } : {}),
          ...(stamp.ewayBill ? { ewayBill: stamp.ewayBill as Prisma.InputJsonObject } : {}),
        },
      });
    }
  }
}
