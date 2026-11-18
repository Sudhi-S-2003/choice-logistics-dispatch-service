import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
import { Prisma } from '@prisma/client';
import { createReadPool, readQuery } from './pg-reader';
import { escapeLike } from '../../common/dto/list-query';

export interface DispatchOrder {
  orderId: string;
  orderNo: string;
  companyId: string;
  channel: string | null;
  seriesPrefix: string | null;
  invoiceNo: string | null;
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
  amountReceived: Prisma.Decimal;
  wantedBy: string | null;
  einvoice: unknown;
  ewayBill: unknown;
  lineCount: number;
  createdAt: Date;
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

// Column names come only from this map, never from a request
const ORDER_SORT_COLUMNS: Record<OrderPageFilter['sortBy'], string> = {
  createdAt: 'created_at',
  grandTotal: 'grand_total',
  orderNo: 'order_no',
};

const ORDER_COLUMNS = `order_id, order_no, invoice_no, customer_id, customer_name, customer_gstin, place_of_supply,
  is_inter_state, status, priority, delivery_required, delivery_trip_id, payment_mode, grand_total,
  amount_received, wanted_by, einvoice, eway_bill, line_count, created_at, company_id, channel, series_prefix`;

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
      `SELECT ${ORDER_COLUMNS} FROM v_dispatch_orders WHERE order_id = ANY($1::text[])`,
      [orderIds],
    );
    return new Map(rows.map((r) => [r.order_id, this.toOrder(r)]));
  }

  /**
   * One page of orders in the given statuses (staging pool / counter pickups), oldest first.
   */
  async pageOrders(companyId: string, statuses: string[], deliveryRequired: boolean, filter: OrderPageFilter, skip: number, take: number) {
    // Every value is a bound parameter; only fixed text and placeholders are concatenated
    const params: unknown[] = [statuses, deliveryRequired, companyId];
    const bind = (value: unknown) => '$' + params.push(value);
    const conditions = ['status = ANY($1::text[])', 'delivery_required = $2', 'company_id = $3'];

    if (filter.unassignedOnly) conditions.push('delivery_trip_id IS NULL');
    if (filter.search) {
      const like = bind(`%${escapeLike(filter.search)}%`);
      conditions.push(`(order_no ILIKE ${like} OR invoice_no ILIKE ${like} OR customer_name ILIKE ${like})`);
    }
    if (filter.customerId) conditions.push(`customer_id = ${bind(filter.customerId)}`);
    if (filter.priority?.length) conditions.push(`priority = ANY(${bind(filter.priority)}::text[])`);
    if (filter.paymentMode?.length) conditions.push(`payment_mode = ANY(${bind(filter.paymentMode)}::text[])`);
    if (filter.channel?.length) conditions.push(`channel = ANY(${bind(filter.channel)}::text[])`);
    // created_at is timestamp(3) holding UTC
    if (filter.range?.gte) conditions.push(`created_at >= (${bind(filter.range.gte.toISOString())}::timestamptz AT TIME ZONE 'UTC')`);
    if (filter.range?.lt) conditions.push(`created_at < (${bind(filter.range.lt.toISOString())}::timestamptz AT TIME ZONE 'UTC')`);

    const where = conditions.join(' AND ');
    const direction = filter.sortOrder === 'desc' ? 'DESC' : 'ASC';
    const countParams = [...params];
    const skipAt = bind(skip);
    const takeAt = bind(take);

    const [rows, count] = await Promise.all([
      readQuery<any>(
        this.pool,
        'choice_order_db',
        `SELECT ${ORDER_COLUMNS} FROM v_dispatch_orders WHERE ${where}
          ORDER BY CASE WHEN priority = 'URGENT' THEN 0 ELSE 1 END, wanted_by ASC NULLS LAST, ${ORDER_SORT_COLUMNS[filter.sortBy]} ${direction}, order_id ASC
          OFFSET ${skipAt} LIMIT ${takeAt}`,
        params,
      ),
      readQuery<{ total: string }>(this.pool, 'choice_order_db', `SELECT COUNT(*) AS total FROM v_dispatch_orders WHERE ${where}`, countParams),
    ]);
    return { items: rows.map((r) => this.toOrder(r)), total: Number(count[0]?.total ?? 0) };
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
           FROM v_dispatch_orders WHERE order_id = ANY($1::text[])`,
        [unique],
      );
      return new Map(rows.map((r) => [r.order_id, { invoiceNo: r.invoice_no, irn: r.irn || null, ewbNo: r.ewb_no || null }]));
    } catch {
      return new Map();
    }
  }

  async findLines(orderIds: string[]): Promise<DispatchOrderLine[]> {
    if (orderIds.length === 0) return [];
    const rows = await readQuery<any>(
      this.pool,
      'choice_order_db',
      `SELECT line_id, order_id, sku, item_name, uom, godown_id, requested_qty, verified_qty
         FROM v_dispatch_order_lines WHERE order_id = ANY($1::text[]) ORDER BY order_id, sku`,
      [orderIds],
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
      amountReceived: new Prisma.Decimal(r.amount_received),
      wantedBy: r.wanted_by ? new Date(r.wanted_by).toISOString().slice(0, 10) : null,
      einvoice: r.einvoice,
      ewayBill: r.eway_bill,
      lineCount: Number(r.line_count),
      createdAt: r.created_at,
    };
  }
}
