import { Injectable, NotFoundException, Optional, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ERROR_CODES } from '../../common/constants/business.constants';
import { isWildcard, PERMISSIONS } from '../../common/constants/permissions.constant';
import { RequestUser } from '../../common/decorators/current-user.decorator';
import { toNumber } from '../../common/utils/money.util';
import { ComplianceReaderService } from '../../infrastructure/readers/compliance-reader.service';
import { OrderDocuments, OrderReaderService } from '../../infrastructure/readers/order-reader.service';
import { shortName, StaffReaderService } from '../../infrastructure/readers/staff-reader.service';
import { DocumentRenderClient, RenderedDocument } from '../../infrastructure/render/document-render.client';
import { StopDetail, TripCoreService, TripDetail } from '../trips/trip-core.service';

/** Stops that left the trip (taken off, or moved to another truck) are not on its manifest. */
const OFF_THE_TRIP = ['REMOVED', 'MOVED'];

const json = (value: unknown) => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null);
const text = (value: unknown) => (typeof value === 'string' && value ? value : null);

/** The decimals a quantity prints with: those it holds (three at most), so 12 prints "12" and 2.5 "2.5". */
const qtyPrecision = (qty: Prisma.Decimal) => Math.min(3, qty.decimalPlaces());

/**
 * Logistics' printed document (0.2.0 D2-48): the trip manifest, or the loading list before release, one PDF drawn by
 * document-render-service (it replaced the pdfkit run sheet, which printed ₹ as a wrong character). The route has checked the
 * permission; here the trip must be in the caller's book, and a driver who does not assign trips sees only their own trip's
 * papers. Another trip, or none, is the same 404.
 */
@Injectable()
export class DocumentsService {
  constructor(
    private readonly core: TripCoreService,
    private readonly compliance: ComplianceReaderService,
    private readonly staff: StaffReaderService,
    private readonly render: DocumentRenderClient,
    // The invoice numbers Tally gave after the release (0.2.0 step 4-2), read from the order until the stop is stamped. Optional for
    // the exercises that build the service by hand
    @Optional() private readonly orders?: OrderReaderService,
  ) {}

  async manifest(user: Pick<RequestUser, 'id' | 'permissions'>, tripId: string, companyId: string): Promise<RenderedDocument> {
    const notFound = () => new NotFoundException({ error: ERROR_CODES.TRIP_NOT_FOUND, message: `Trip ${tripId} does not exist` });
    let trip: TripDetail;
    try {
      trip = await this.core.findCompanyTripOrThrow(tripId, companyId);
    } catch (err) {
      if (err instanceof NotFoundException) throw notFound();
      throw err;
    }
    const perms = user.permissions ?? [];
    if (!isWildcard(perms) && !perms.includes(PERMISSIONS.MANIFEST_ASSIGN) && trip.driverId !== user.id) throw notFound();

    const stops = trip.stops.filter((s) => !OFF_THE_TRIP.includes(s.status));
    if (stops.length === 0) {
      throw new UnprocessableEntityException({ error: ERROR_CODES.TRIP_EMPTY, message: `${trip.tripNumber} has no orders on it: there is nothing to print.` });
    }
    const [seller, people] = await Promise.all([
      this.compliance.sellerOf(companyId),
      this.staff.findPeople([trip.driverId, trip.collectorId ?? '', trip.loadCheckedBy ?? ''].filter(Boolean)).catch(() => {
        throw new ServiceUnavailableException({ error: 'RENDER_UNAVAILABLE', message: 'The staff names could not be read for the print; try again in a moment.' });
      }),
    ]);
    const name = (id: string | null) => (id ? (people.has(id) ? shortName(people.get(id)!.name) : null) : null);
    // What changes the manifest: the trip's own moves and any stop's (a delivery, a removal)
    const changed = [trip.updatedAt, ...stops.map((s) => s.updatedAt)].reduce((a, b) => (b > a ? b : a));
    // An invoiced stop still without its number shows the order's (0.2.0 step 4-2: Tally gives it after the release, order-sales
    // stamps it, the trip start stamps the stop), with its IRN and e-Way Bill: one invoice per order. Each that came counts in the
    // version, so a print made before it is not served again after
    const lacking = stops.filter((s) => s.invoicedAt && !s.invoiceNo);
    const held = lacking.length > 0 && this.orders ? await this.orders.documentsOf(lacking.map((s) => s.orderId)) : new Map<string, OrderDocuments>();
    const came = [...held.values()].reduce((n, d) => n + [d.invoiceNo, d.irn, d.ewbNo].filter(Boolean).length, 0);
    const data = {
      tripNo: trip.tripNumber,
      kind: trip.releasedAt ? 'MANIFEST' : 'LOADING_LIST',
      createdAt: trip.createdAt.toISOString(),
      releasedAt: trip.releasedAt?.toISOString() ?? null,
      seller,
      routeName: trip.routeName || null,
      vehicle: { regNumber: trip.vehicle.regNumber, model: trip.vehicle.model || null, payloadKg: trip.vehicle.payloadCapacity == null ? null : toNumber(trip.vehicle.payloadCapacity) },
      driver: { name: name(trip.driverId) ?? 'Not in the staff directory' },
      collector: name(trip.collectorId),
      loadCheckedBy: name(trip.loadCheckedBy) ?? (trip.loadCheckedBy ? trip.loadCheckedBy : null),
      stops: stops.map((s) => this.stop(s, s.invoiceNo ? undefined : held.get(s.orderId))),
    };
    return this.render.render('trip-manifest', { companyId, docId: trip.id, version: `${trip.status}:${changed.toISOString()}${came > 0 ? `:${came}` : ''}`, final: !!trip.releasedAt, data });
  }

  private stop(s: StopDetail, held?: OrderDocuments) {
    const ewayBill = json(s.ewayBill);
    const ewbNo = text(ewayBill?.ewbNo) ?? held?.ewbNo ?? null;
    return {
      priority: s.priority,
      orderNo: s.orderNo,
      invoiceNo: s.invoiceNo ?? held?.invoiceNo ?? null,
      ewayBillNo: ewbNo,
      // Compliance made an e-Way Bill row for the invoice and its number has not come yet (stop-papers.service.ts)
      ewayBillRequired: !!ewayBill && !ewbNo,
      irn: text(json(s.einvoice)?.irn) ?? held?.irn ?? null,
      // The customer as the stop froze it from order-sales and receivables when the order was put on the trip
      customer: { name: s.customerName, address: s.customerAddress, phone: s.customerPhone, gstin: s.customerGstin, stateCode: s.customerStateCode },
      items: s.lines.map((l) => ({ name: l.itemName, qty: toNumber(l.qty), uom: l.uom, qtyPrecision: qtyPrecision(l.qty) })),
      invoiceValue: toNumber(s.grandTotal.plus(s.extraCharges)),
      paymentMode: s.paymentMode,
      collect: toNumber(s.collectable),
    };
  }
}
