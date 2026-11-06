import { Injectable, NotFoundException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { OrderReaderService, DispatchOrder, DispatchOrderLine } from '../../infrastructure/readers/order-reader.service';
import { CustomerContactReaderService } from '../../infrastructure/readers/customer-contact-reader.service';
import { ASSIGNABLE_ORDER_STATUSES, ERROR_CODES } from '../../common/constants/business.constants';
import { dec, ZERO } from '../../common/utils/money.util';
import { TripCoreService } from './trip-core.service';

export interface StopRequest {
  orderId: string;
  priority: number;
  extraCharges?: number;
}

export interface AssembledStop {
  order: DispatchOrder;
  data: Omit<Prisma.TripStopUncheckedCreateInput, 'tripId'>;
}

/**
 * Builds trip stops and their security checklist from the order-sales and customer contract
 * views (AGENT.md §3.5). Snapshots keep the run-sheet readable even if the owner is briefly down.
 */
@Injectable()
export class StopAssemblerService {
  constructor(
    private readonly orders: OrderReaderService,
    private readonly contacts: CustomerContactReaderService,
    private readonly core: TripCoreService,
  ) {}

  /**
   * Validates that every order exists, is assignable and is not on another live stop.
   */
  async assemble(companyId: string, requests: StopRequest[], opts: { allowStatuses?: string[] } = {}): Promise<AssembledStop[]> {
    const orderIds = requests.map((r) => r.orderId);
    const orders = await this.orders.findOrders(orderIds);

    const missing = orderIds.filter((id) => !orders.has(id));
    if (missing.length > 0) {
      throw new NotFoundException({
        error: ERROR_CODES.ORDER_NOT_FOUND,
        message: `Unknown orders: ${missing.join(', ')}`,
        details: { orderIds: missing },
      });
    }

    // One trip, one company: invoices of the two books never share a manifest
    const otherCompany = [...orders.values()].filter((o) => o.companyId !== companyId);
    if (otherCompany.length > 0) {
      throw new ConflictException({
        error: ERROR_CODES.ORDER_OTHER_COMPANY,
        message: `Orders belong to the other company's book: ${otherCompany.map((o) => `${o.orderNo} (${o.companyId})`).join(', ')}`,
        details: { companyId, orderIds: otherCompany.map((o) => o.orderId) },
      });
    }

    const allowed = opts.allowStatuses ?? ASSIGNABLE_ORDER_STATUSES;
    const notAssignable = [...orders.values()].filter((o) => !allowed.includes(o.status) || !o.deliveryRequired);
    if (notAssignable.length > 0) {
      throw new ConflictException({
        error: ERROR_CODES.ORDER_NOT_ASSIGNABLE,
        message: `Orders must be verified delivery orders (or returned to depot): ${notAssignable.map((o) => `${o.orderNo} is ${o.status}${o.deliveryRequired ? '' : ' (counter pickup)'}`).join('; ')}`,
        details: { orders: notAssignable.map((o) => ({ orderId: o.orderId, status: o.status, deliveryRequired: o.deliveryRequired })) },
      });
    }

    for (const id of orderIds) {
      const live = await this.core.findLiveStop(id);
      if (live) {
        throw new ConflictException({
          error: ERROR_CODES.ORDER_ALREADY_ON_TRIP,
          message: `${orders.get(id)!.orderNo} is already on ${live.trip.tripNumber}`,
          details: { orderId: id, tripId: live.tripId },
        });
      }
    }

    const [contacts, lines] = await Promise.all([
      this.contacts.findContacts([...orders.values()].map((o) => o.customerId)),
      this.orders.findLines(orderIds),
    ]);

    // An order already invoiced keeps its totals, freight included, whatever the new trip's form says
    const keptFreight = new Map<string, Prisma.Decimal>();
    for (const order of orders.values()) {
      if (order.invoiceNo) keptFreight.set(order.orderId, (await this.core.lastInvoicedStop(order.orderId))?.extraCharges ?? ZERO);
    }

    return requests.map((r) => {
      const order = orders.get(r.orderId)!;
      const contact = contacts.get(order.customerId);
      const extraCharges = keptFreight.get(order.orderId) ?? dec(r.extraCharges ?? 0);
      return {
        order,
        data: {
          orderId: order.orderId,
          priority: r.priority,
          extraCharges,
          orderNo: order.orderNo,
          customerId: order.customerId,
          customerName: order.customerName,
          customerPhone: contact?.phone ?? null,
          customerAddress: contact?.address ?? null,
          customerGstin: order.customerGstin ?? contact?.gstin ?? null,
          customerStateCode: order.placeOfSupply ?? contact?.stateCode ?? null,
          distanceKm: contact?.distanceKm ?? null,
          paymentMode: order.paymentMode ?? 'CREDIT',
          grandTotal: order.grandTotal,
          collectable: this.collectable(order, extraCharges),
          isInterState: order.isInterState,
          channel: order.channel,
          seriesPrefix: order.seriesPrefix,
          // A returned-to-depot order keeps its invoice, IRN and e-Way Bill on the next trip
          invoiceNo: order.invoiceNo,
          einvoice: (order.einvoice as Prisma.InputJsonValue) ?? Prisma.JsonNull,
          ewayBill: (order.ewayBill as Prisma.InputJsonValue) ?? Prisma.JsonNull,
          lines: { create: this.checklist(lines.filter((l) => l.orderId === order.orderId)) },
        },
      };
    });
  }

  /**
   * Fresh security checklist rows for an order (after a recheck re-verifies it).
   */
  async freshChecklist(orderId: string) {
    return this.checklist(await this.orders.findLines([orderId]));
  }

  /**
   * The order's total as it stands, for a stop snapshotted earlier. Releasing a trip sends the stop's total to compliance,
   * which books anything above the order's total as other charges, so the snapshot must follow a rate or discount edit.
   */
  async freshTotals(orderId: string, extraCharges: Prisma.Decimal) {
    const order = (await this.orders.findOrders([orderId])).get(orderId);
    return order ? { grandTotal: order.grandTotal, collectable: this.collectable(order, extraCharges) } : {};
  }

  // COD orders collect the balance plus delivery charges; credit orders collect nothing on the road
  private collectable(order: DispatchOrder, extraCharges: Prisma.Decimal): Prisma.Decimal {
    if (order.paymentMode === 'CREDIT') return ZERO;
    const due = order.grandTotal.plus(extraCharges).minus(order.amountReceived);
    return due.gt(0) ? due : ZERO;
  }

  private checklist(lines: DispatchOrderLine[]) {
    return lines.map((l) => ({
      orderLineId: l.lineId,
      sku: l.sku,
      itemName: l.itemName,
      uom: l.uom,
      // Load what the godown actually verified
      qty: l.verifiedQty ?? l.requestedQty,
    }));
  }
}
