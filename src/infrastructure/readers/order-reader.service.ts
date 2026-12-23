import { BadRequestException, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { createReadPool, Pool, readQuery } from './pg-reader';
import { isInstant, KeyValue } from '../../common/dto/cursor-query.dto';
import { escapeLike } from '../../common/dto/list-query';
import { inList } from '../../common/utils/bounded';
import { isRealDate } from '../../common/utils/date.util';

export interface DispatchOrder {
  orderId: string;
  orderNo: string;
  companyId: string;
  channel: string | null;
  seriesPrefix: string | null;
  invoiceNo: string | null;
  // The order's invoiced state (0.2.0 piece 13), set with invoiceNo: what "invoiced" means, never the number
  invoicedAt: Date | null;
  customerId: string;
  customerName: string;
  customerGstin: string | null;
  placeOfSupply: string;
  isInterState: boolean;
  status: string;
  priority: string;
  deliveryRequired: boolean;
  deliveryTripId: string | null;
  paymentMode: string | null;
  grandTotal: Prisma.Decimal;
  // Inside grandTotal: the freight of an order released, and the rounding to the rupee
  extraCharges: Prisma.Decimal;
  roundOff: Prisma.Decimal;
  amountReceived: Prisma.Decimal;
  wantedBy: string | null;
  einvoice: unknown;
  ewayBill: unknown;
  lineCount: number;
  createdAt: Date;
  // The Ship to in one line (0.2.0 D2-52): name, address, city and pincode; null without one
  shipTo?: string | null;
}

export interface DispatchOrderLine {
  lineId: string;
  orderId: string;
  sku: string;
  itemName: string;
  uom: string;
  godownId: string;
  requestedQty: Prisma.Decimal;
  verifiedQty: Prisma.Decimal | null;
}

/** An order's documents as order-sales holds them: what compliance issued, and `cancelledAt` on one it cancelled since. */
export interface OrderPapers {
  invoiceNo: string | null;
  einvoice: unknown;
  ewayBill: unknown;
}

/** The statutory documents order-sales holds on an order: its invoice, and the IRN and e-Way Bill number if issued. */
export interface OrderDocuments {
  invoiceNo: string | null;
  irn: string | null;
  ewbNo: string | null;
}

export interface OrderPageFilter {
  search?: string;
  customerId?: string;
  priority?: string[];
  paymentMode?: string[];
  channel?: string[];
  range?: { gte?: Date; lt?: Date };
  /** Staging: not on a truck yet. */
  unassignedOnly?: boolean;
  sortBy: 'createdAt' | 'grandTotal' | 'orderNo';
  sortOrder: 'asc' | 'desc';
}

// Column names and their types come only from this map, never from a request
const ORDER_SORT_COLUMNS: Record<OrderPageFilter['sortBy'], { column: string; type: string }> = {
  createdAt: { column: 'created_at', type: 'timestamptz' },
  grandTotal: { column: 'grand_total', type: 'numeric' },
  orderNo: { column: 'order_no', type: 'text' },
};

// priority_key is order-sales' enum OrderPriority, and PostgreSQL sorts an enum by its declared order, not its text: URGENT is the
// first declared, so urgent orders come first, and a priority added after it sorts where it is declared (test/index-plans-db.ts
// checks both). Then the soonest wanted; an order with no date is after every date
const RANK = 'priority_key';
const PRIORITIES = ['URGENT', 'STANDARD'];
const WANTED = `COALESCE(wanted_by, 'infinity'::date)`;
const MAX_LINES_READ = 40_000; // The lines of a full trip's orders

/** Where an order stands in a page's order: its rank, the date wanted ('infinity' for none) and the sort's value. */
export function orderPosition(o: DispatchOrder, sortBy: OrderPageFilter['sortBy']): KeyValue[] {
  const value = sortBy === 'createdAt' ? o.createdAt.toISOString() : sortBy === 'grandTotal' ? o.grandTotal.toString() : o.orderNo;
  return [o.priority, o.wantedBy ?? 'infinity', value];
}

const ORDER_COLUMNS = `order_id, order_no, invoice_no, customer_id, customer_name, customer_gstin, place_of_supply,
  is_inter_state, status, priority, delivery_required, delivery_trip_id, payment_mode, grand_total,
  amount_received, wanted_by, einvoice, eway_bill, line_count, created_at, company_id, channel, series_prefix,
  extra_charges, round_off, ship_to_name, ship_to_address, ship_to_city, ship_to_pincode, invoiced_at`;

/**
 * Reads order-sales-service data through its contract views v_dispatch_orders / v_dispatch_order_lines.
 */
@Injectable()
export class OrderReaderService implements OnModuleDestroy {
  private readonly logger = new Logger(OrderReaderService.name);
  private readonly pool: Pool;

  constructor(config: ConfigService) {
    this.pool = createReadPool(
      this.logger,
      config.get<string>('ORDER_READ_DATABASE_URL'),
      'logistics-dispatch-service',
      Number(config.get<string>('READ_POOL_MAX', '10')),
    );
  }

  async onModuleDestroy() {
    await this.pool.end();
  }

  async findOrders(orderIds: string[]): Promise<Map<string, DispatchOrder>> {
    if (orderIds.length === 0) return new Map();
    const rows = await readQuery<any>(
      this.pool,
      'choice_order_db',
      `SELECT ${ORDER_COLUMNS} FROM v_dispatch_orders WHERE order_id = ANY($1::uuid[]) LIMIT $2`,
      [inList(orderIds), orderIds.length],
    );
    return new Map(rows.map((r) => [r.order_id, this.toOrder(r)]));
  }

  /** The conditions of a page and its count. Every value is a bound parameter; only fixed text and placeholders are concatenated. */
  private orderConditions(params: unknown[], companyId: string, statuses: string[], deliveryRequired: boolean, filter: OrderPageFilter) {
    params.push(statuses, deliveryRequired, companyId);
    const bind = (value: unknown) => '$' + params.push(value);
    // A status, a priority and a channel by their keys, the view's raw columns, whose type PostgreSQL gives the parameter: the
    // text columns beside them are casts, which no index serves
    const conditions = ['status_key = ANY($1)', 'delivery_required = $2', 'company_id = $3'];

    if (filter.unassignedOnly) conditions.push('delivery_trip_id IS NULL');
    if (filter.search) {
      const like = bind(`%${escapeLike(filter.search)}%`);
      conditions.push(`(order_no ILIKE ${like} OR invoice_no ILIKE ${like} OR customer_name ILIKE ${like})`);
    }
    if (filter.customerId) conditions.push(`customer_id = ${bind(filter.customerId)}`);
    if (filter.priority?.length) conditions.push(`priority_key = ANY(${bind(filter.priority)})`);
    if (filter.paymentMode?.length) conditions.push(`payment_mode = ANY(${bind(filter.paymentMode)}::text[])`);
    if (filter.channel?.length) conditions.push(`channel_key = ANY(${bind(filter.channel)})`);
    // created_at is an instant: the range's ends go in as ISO text with ::timestamptz
    if (filter.range?.gte) conditions.push(`created_at >= ${bind(filter.range.gte.toISOString())}::timestamptz`);
    if (filter.range?.lt) conditions.push(`created_at < ${bind(filter.range.lt.toISOString())}::timestamptz`);

    return { conditions, bind };
  }

  /**
   * One page of orders in the given statuses (staging pool / counter pickups): urgent first, then the soonest wanted, then the
   * sort. `after` is orderPosition of the last row of the page before.
   */
  async pageOrders(
    companyId: string,
    statuses: string[],
    deliveryRequired: boolean,
    filter: OrderPageFilter,
    after: { values: KeyValue[]; id: string } | null,
    take: number,
    skip: number,
  ): Promise<DispatchOrder[]> {
    const params: unknown[] = [];
    const { conditions, bind } = this.orderConditions(params, companyId, statuses, deliveryRequired, filter);
    const { column, type } = ORDER_SORT_COLUMNS[filter.sortBy];
    const desc = filter.sortOrder === 'desc';
    if (after) {
      const [rank, wanted, value] = after.values;
      const valid =
        (PRIORITIES.includes(String(rank)) || (await this.isPriority(String(rank)))) &&
        (wanted === 'infinity' || isRealDate(wanted)) &&
        (type !== 'timestamptz' || isInstant(value)) &&
        (type !== 'numeric' || /^-?\d{1,12}(\.\d{1,4})?$/.test(String(value)));
      if (!valid) throw new BadRequestException({ error: 'INVALID_CURSOR', message: 'The cursor is not valid' });
      const at = `(${bind(rank)}, ${bind(wanted)}::date)`;
      const sortAt = `${bind(String(value))}::${type}`;
      const idAt = bind(after.id);
      conditions.push(`(${RANK}, ${WANTED}) >= ${at} AND ((${RANK}, ${WANTED}) > ${at} OR ${column} ${desc ? '<' : '>'} ${sortAt} OR (${column} = ${sortAt} AND order_id > ${idAt}))`);
    }
    const rows = await readQuery<any>(
      this.pool,
      'choice_order_db',
      `SELECT ${ORDER_COLUMNS} FROM v_dispatch_orders WHERE ${conditions.join(' AND ')}
        ORDER BY ${RANK}, ${WANTED}, ${column} ${desc ? 'DESC' : 'ASC'}, order_id ASC
        LIMIT ${bind(take)} OFFSET ${bind(skip)}`,
      params,
    );
    return rows.map((r) => this.toOrder(r));
  }

  /** Whether order-sales has this priority: one added there since pages as the others do; anything else is no position in the list. */
  private async isPriority(value: string): Promise<boolean> {
    const rows = await readQuery<{ ok: number }>(
      this.pool,
      'choice_order_db',
      `SELECT 1 AS ok FROM pg_attribute a JOIN pg_enum e ON e.enumtypid = a.atttypid
        WHERE a.attrelid = 'v_dispatch_orders'::regclass AND a.attname = 'priority_key' AND e.enumlabel = $1 LIMIT 1`,
      [value],
    );
    return rows.length > 0;
  }

  /** How many orders the list has, at most `take`. */
  async countOrders(companyId: string, statuses: string[], deliveryRequired: boolean, filter: OrderPageFilter, take: number): Promise<number> {
    const params: unknown[] = [];
    const { conditions, bind } = this.orderConditions(params, companyId, statuses, deliveryRequired, filter);
    const rows = await readQuery<{ total: number }>(
      this.pool,
      'choice_order_db',
      `SELECT COUNT(*)::int AS total FROM (SELECT 1 FROM v_dispatch_orders WHERE ${conditions.join(' AND ')} LIMIT ${bind(take)}) o`,
      params,
    );
    return rows[0]?.total ?? 0;
  }

  /**
   * The invoice, IRN and e-Way Bill number on each order. order-sales stamps them from compliance's document_minted event,
   * an IRN or e-Way Bill the retry worker obtained after the release included. They only make a screen fuller, so an
   * outage reads as nothing known and never stops the work.
   */
  async documentsOf(orderIds: string[]): Promise<Map<string, OrderDocuments>> {
    const unique = [...new Set(orderIds.filter(Boolean))];
    if (unique.length === 0) return new Map();
    try {
      const rows = await readQuery<{ order_id: string; invoice_no: string | null; irn: string | null; ewb_no: string | null }>(
        this.pool,
        'choice_order_db',
        `SELECT order_id, invoice_no, einvoice->>'irn' AS irn, eway_bill->>'ewbNo' AS ewb_no
           FROM v_dispatch_orders WHERE order_id = ANY($1::uuid[]) LIMIT $2`,
        [inList(unique), unique.length],
      );
      return new Map(rows.map((r) => [r.order_id, { invoiceNo: r.invoice_no, irn: r.irn || null, ewbNo: r.ewb_no || null }]));
    } catch {
      return new Map();
    }
  }

  /** The godown each of these orders' lines was picked in, by line id. Like documentsOf, an outage reads as nothing known. */
  async godownsOf(orderIds: string[]): Promise<Map<string, string>> {
    if (orderIds.length === 0) return new Map();
    try {
      const rows = await readQuery<{ line_id: string; godown_id: string }>(
        this.pool,
        'choice_order_db',
        `SELECT line_id, godown_id FROM v_dispatch_order_lines WHERE order_id = ANY($1::uuid[]) LIMIT ${MAX_LINES_READ}`,
        [inList(orderIds)],
      );
      return new Map(rows.map((r) => [r.line_id, r.godown_id]));
    } catch {
      return new Map();
    }
  }

  /** The same documents, whole, for a truck about to leave or a delivery: a read that fails throws 503, never a guess. */
  async papersOf(orderIds: string[]): Promise<Map<string, OrderPapers>> {
    const unique = [...new Set(orderIds.filter(Boolean))];
    if (unique.length === 0) return new Map();
    const rows = await readQuery<{ order_id: string; invoice_no: string | null; einvoice: unknown; eway_bill: unknown }>(
      this.pool,
      'choice_order_db',
      'SELECT order_id, invoice_no, einvoice, eway_bill FROM v_dispatch_orders WHERE order_id = ANY($1::uuid[]) LIMIT $2',
      [inList(unique), unique.length],
    );
    return new Map(rows.map((r) => [r.order_id, { invoiceNo: r.invoice_no, einvoice: r.einvoice, ewayBill: r.eway_bill }]));
  }

  async findLines(orderIds: string[]): Promise<DispatchOrderLine[]> {
    if (orderIds.length === 0) return [];
    const rows = await readQuery<any>(
      this.pool,
      'choice_order_db',
      `SELECT line_id, order_id, sku, item_name, uom, godown_id, requested_qty, verified_qty
         FROM v_dispatch_order_lines WHERE order_id = ANY($1::uuid[]) ORDER BY order_id, sku, line_id LIMIT ${MAX_LINES_READ}`,
      [inList(orderIds)],
    );
    return rows.map((r) => ({
      lineId: r.line_id,
      orderId: r.order_id,
      sku: r.sku,
      itemName: r.item_name,
      uom: r.uom,
      godownId: r.godown_id,
      requestedQty: new Prisma.Decimal(r.requested_qty),
      verifiedQty: r.verified_qty === null ? null : new Prisma.Decimal(r.verified_qty),
    }));
  }

  private toOrder(r: any): DispatchOrder {
    return {
      orderId: r.order_id,
      orderNo: r.order_no,
      companyId: r.company_id,
      channel: r.channel,
      seriesPrefix: r.series_prefix,
      invoiceNo: r.invoice_no,
      invoicedAt: r.invoiced_at ?? null,
      customerId: r.customer_id,
      customerName: r.customer_name,
      customerGstin: r.customer_gstin,
      placeOfSupply: r.place_of_supply,
      isInterState: r.is_inter_state,
      status: r.status,
      priority: r.priority,
      deliveryRequired: r.delivery_required,
      deliveryTripId: r.delivery_trip_id,
      paymentMode: r.payment_mode,
      grandTotal: new Prisma.Decimal(r.grand_total),
      extraCharges: new Prisma.Decimal(r.extra_charges),
      roundOff: new Prisma.Decimal(r.round_off),
      amountReceived: new Prisma.Decimal(r.amount_received),
      // A DATE: the pg-reader keeps it YYYY-MM-DD text, never a local-midnight Date (B1, a day early east of UTC)
      wantedBy: r.wanted_by ?? null,
      einvoice: r.einvoice,
      ewayBill: r.eway_bill,
      lineCount: Number(r.line_count),
      createdAt: r.created_at,
      // The bill's Ship to (0.2.0 D2-52, D8): where the truck takes the goods, null without one
      shipTo: r.ship_to_name ? `${r.ship_to_name}, ${r.ship_to_address ?? ''}, ${r.ship_to_city ?? ''} ${r.ship_to_pincode ?? ''}`.trim() : null,
    };
  }
}
