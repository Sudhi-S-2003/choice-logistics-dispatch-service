import { ConflictException, Injectable } from '@nestjs/common';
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

/** The papers a stop has not got. Papers of another invoice of the order never count. */
export function missingPapers(stop: Omit<PaperStop, 'orderId' | 'orderNo'>, held?: OrderPapers): Paper[] {
  if (!stop.invoiceNo) return ['INVOICE'];
  const since = held?.invoiceNo === stop.invoiceNo ? held : undefined;
  return [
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
}
