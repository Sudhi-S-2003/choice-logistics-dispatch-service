import { Injectable, NotFoundException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { OrderReaderService, DispatchOrder, DispatchOrderLine } from '../../infrastructure/readers/order-reader.service';
import { CustomerContactReaderService } from '../../infrastructure/readers/customer-contact-reader.service';
import { ASSIGNABLE_ORDER_STATUSES, ERROR_CODES } from '../../common/constants/business.constants';
import { dec, freightWithGst, ZERO } from '../../common/utils/money.util';
import { TripCoreService } from './trip-core.service';

export interface StopRequest {
  orderId: string;
  priority: number;
  extraCharges?: number;
}

export interface AssembledStop {
  order: DispatchOrder;
  data: Omit<Prisma.TripStopUncheckedCreateInput, 'tripId' | 'grandTotal' | 'extraCharges' | 'collectable'> & { grandTotal: Prisma.Decimal; extraCharges: Prisma.Decimal; collectable: Prisma.Decimal };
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

    return requests.map((r) => {
      const order = orders.get(r.orderId)!;
      const contact = contacts.get(order.customerId);
      // An order already invoiced (invoicedAt, the state, 0.2.0 piece 13) keeps its totals, its freight among them, whatever the new
      // trip's form says
      const charges = order.invoicedAt ? order.extraCharges : order.extraCharges.plus(dec(r.extraCharges ?? 0));
      return {
        order,
        data: {
          orderId: order.orderId,
          priority: r.priority,
          extraCharges: charges,
          ...this.figures(order, charges),
          orderNo: order.orderNo,
          customerId: order.customerId,
          customerName: order.customerName,
          customerPhone: contact?.phone ?? null,
          // The bill's Ship to when it has one (0.2.0 D2-52, D8): the truck takes the goods there, not to the ledger address
          customerAddress: order.shipTo ?? contact?.address ?? null,
          customerGstin: order.customerGstin ?? contact?.gstin ?? null,
          customerStateCode: order.placeOfSupply ?? contact?.stateCode ?? null,
          // The customer's distance is to its own address: with a Ship to it is not known (null), and the e-Way Bill portal works it
          // out from the pincodes (D6)
          distanceKm: order.shipTo ? null : (contact?.distanceKm ?? null),
          paymentMode: order.paymentMode ?? 'CREDIT',
          isInterState: order.isInterState,
          channel: order.channel,
          seriesPrefix: order.seriesPrefix,
          // A returned-to-depot order keeps its invoice, IRN and e-Way Bill on the next trip
          invoiceNo: order.invoiceNo,
          invoicedAt: order.invoicedAt,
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
   * The orders' totals as they stand, for stops snapshotted earlier: an edit's rate or discount is followed at once, and all of
   * them are read again at the release, where compliance refuses any other value. One read; an unknown order is not in the answer.
   */
  async freshTotals(stops: { orderId: string; extraCharges: Prisma.Decimal }[]) {
    const orders = await this.orders.findOrders(stops.map((s) => s.orderId));
    return new Map(
      stops.flatMap((s) => {
        const order = orders.get(s.orderId);
        return order ? [[s.orderId, this.figures(order, s.extraCharges)] as const] : [];
      }),
    );
  }

  /**
   * A stop's money with these charges (freight). The invoice rounds its whole value to the rupee, freight included, so the total is
   * rounded again here by compliance's rule (its invoice-totals.ts, which decides). grandTotal is kept without the charges:
   * grandTotal + extraCharges is the invoice's value everywhere. Freight is taxed at 18% (0.2.0 D2-52), so its GST is inside
   * grandTotal. A COD stop collects what is left of it; a credit one nothing.
   */
  private figures(order: DispatchOrder, charges: Prisma.Decimal) {
    const value = charges.equals(order.extraCharges)
      ? order.grandTotal
      : order.grandTotal
          .minus(order.roundOff)
          .minus(freightWithGst(order.extraCharges, order.isInterState))
          .plus(freightWithGst(charges, order.isInterState))
          .toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP);
    const due = value.minus(order.amountReceived);
    return { grandTotal: value.minus(charges), collectable: order.paymentMode === 'CREDIT' || due.lte(0) ? ZERO : due };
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
