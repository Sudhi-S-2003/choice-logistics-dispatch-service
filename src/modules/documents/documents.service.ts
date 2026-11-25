import { Injectable } from '@nestjs/common';
import PDFDocument = require('pdfkit');
import { TripCoreService, TripDetail, StopDetail } from '../trips/trip-core.service';
import { formatInr, toNumber } from '../../common/utils/money.util';
import { formatInstant } from '../../common/utils/date.util';

type Doc = InstanceType<typeof PDFDocument>;

const MARGIN = 40;

/**
 * Server-side trip documents, streamed as one PDF so driver phones never stitch files.
 */
@Injectable()
export class DocumentsService {
  constructor(private readonly core: TripCoreService) {}

  async manifest(tripId: string, companyId: string): Promise<{ fileName: string; pdf: Buffer }> {
    const trip = await this.core.findCompanyTripOrThrow(tripId, companyId);
    const pdf = await this.render((doc) => this.drawManifest(doc, trip));
    return { fileName: `MANIFEST-${trip.tripNumber}.pdf`, pdf };
  }

  /**
   * Manifest + one invoice page per stop (original and transporter copy). Statutory invoice and
   * EWB-01 layouts come from compliance-einvoice-service once it is live; until then the pages
   * carry the invoice, IRN and e-Way Bill references recorded at release.
   */
  async bundle(tripId: string, companyId: string): Promise<{ fileName: string; pdf: Buffer }> {
    const trip = await this.core.findCompanyTripOrThrow(tripId, companyId);
    const stops = trip.stops.filter((s) => s.status !== 'REMOVED' && s.status !== 'MOVED');
    const pdf = await this.render((doc) => {
      this.drawManifest(doc, trip);
      for (const stop of stops) {
        for (const copy of ['ORIGINAL FOR RECIPIENT', 'DUPLICATE FOR TRANSPORTER']) {
          doc.addPage();
          this.drawInvoicePage(doc, trip, stop, copy);
        }
      }
    });
    return { fileName: `TRIP-BUNDLE-${trip.tripNumber.replace(/^TRIP-/, '')}.pdf`, pdf };
  }

  private render(draw: (doc: Doc) => void): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ size: 'A4', margin: MARGIN, info: { Title: 'Choice ERP Trip Document', Producer: 'logistics-dispatch-service' } });
      const chunks: Buffer[] = [];
      doc.on('data', (c: Buffer) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
      draw(doc);
      doc.end();
    });
  }

  private drawManifest(doc: Doc, trip: TripDetail) {
    doc.fontSize(16).font('Helvetica-Bold').text('Trip Delivery Manifest / Run Sheet');
    doc.moveDown(0.3).fontSize(10).font('Helvetica');
    doc.text(`Trip: ${trip.tripNumber}    Status: ${trip.status}    Route: ${trip.routeName}`);
    doc.text(`Vehicle: ${trip.vehicle.regNumber} (${trip.vehicle.model}, ${toNumber(trip.vehicle.payloadCapacity)} kg)    Driver: ${trip.driverId}`);
    // On the business zone's clock in the Indian form ("22 Nov 2026, 9:15 pm"), never a UTC time: an evening release kept its day (B4)
    doc.text(`Released: ${trip.releasedAt ? formatInstant(trip.releasedAt) : 'not yet released'}    Load checked by: ${trip.loadCheckedBy ?? '—'}`);
    doc.moveDown(0.8);

    const cols = [MARGIN, MARGIN + 22, MARGIN + 130, MARGIN + 290, MARGIN + 380, MARGIN + 440];
    const header = ['#', 'Order / Invoice', 'Customer & phone', 'Lines', 'Value', 'Collect'];
    doc.font('Helvetica-Bold');
    header.forEach((h, i) => doc.text(h, cols[i], doc.y, { continued: false, lineBreak: false }));
    doc.moveDown(1).font('Helvetica');

    let collectTotal = 0;
    const live = trip.stops.filter((s) => s.status !== 'REMOVED' && s.status !== 'MOVED');
    for (const s of live) {
      if (doc.y > 720) doc.addPage();
      const y = doc.y;
      const collect = toNumber(s.collectable);
      collectTotal += s.status === 'PENDING' ? collect : 0;
      doc.text(String(s.priority), cols[0], y, { width: 20 });
      doc.text(`${s.orderNo}\n${s.invoiceNo ?? '(invoice at release)'}`, cols[1], y, { width: 105 });
      doc.text(`${s.customerName}\n${s.customerPhone ?? ''}\n${s.customerAddress ?? ''}`, cols[2], y, { width: 155 });
      doc.text(String(s.lines.length), cols[3], y, { width: 50 });
      doc.text(formatInr(s.grandTotal.plus(s.extraCharges)), cols[4], y, { width: 60 });
      doc.text(s.paymentMode === 'CREDIT' ? 'Credit' : `COD ${formatInr(s.collectable)}`, cols[5], y, { width: 90 });
      doc.moveDown(0.6);
      doc.moveTo(MARGIN, doc.y).lineTo(555, doc.y).strokeColor('#cccccc').stroke();
      doc.moveDown(0.4);
    }

    doc.moveDown(0.5).font('Helvetica-Bold').text(`Stops: ${live.length}    Cash/UPI to collect: ${formatInr(collectTotal)}`);
    doc.moveDown(2).font('Helvetica');
    const y = doc.y;
    doc.text('Driver signature: ____________________', MARGIN, y);
    doc.text('Gatekeeper signature: ____________________', 300, y);
  }

  private drawInvoicePage(doc: Doc, trip: TripDetail, s: StopDetail, copy: string) {
    const irn = (s.einvoice as { irn?: string } | null)?.irn;
    const ewb = (s.ewayBill as { ewbNo?: string } | null)?.ewbNo;
    doc.fontSize(9).font('Helvetica').text(copy, { align: 'right' });
    doc.fontSize(15).font('Helvetica-Bold').text(s.customerGstin ? 'Tax Invoice (B2B)' : 'Tax Invoice (B2C)');
    doc.moveDown(0.4).fontSize(10).font('Helvetica');
    doc.text(`Invoice No: ${s.invoiceNo ?? 'Not yet minted (trip not released)'}`);
    doc.text(`IRN: ${irn ?? '—'}`);
    doc.text(`e-Way Bill: ${ewb ?? '—'}    Vehicle: ${trip.vehicle.regNumber}    Trip: ${trip.tripNumber}`);
    doc.moveDown(0.6);
    doc.text(`Buyer: ${s.customerName}${s.customerGstin ? ` (GSTIN ${s.customerGstin})` : ''}`);
    doc.text(`Ship to: ${s.customerAddress ?? '—'}`);
    doc.text(`Place of supply: ${s.customerStateCode ?? '—'}${s.isInterState ? ' (inter-state, IGST)' : ' (intra-state, CGST + SGST)'}`);
    doc.moveDown(0.8).font('Helvetica-Bold').text('Goods loaded');
    doc.font('Helvetica');
    for (const l of s.lines) {
      doc.text(`${l.sku}  ${l.itemName}  —  ${Number(l.qty.toFixed(3))} ${l.uom}`);
    }
    doc.moveDown(0.8);
    doc.text(`Order value: ${formatInr(s.grandTotal)}    Delivery charges: ${formatInr(s.extraCharges)}`);
    doc.font('Helvetica-Bold').text(`Invoice total: ${formatInr(s.grandTotal.plus(s.extraCharges))}    Terms: ${s.paymentMode === 'CREDIT' ? 'Credit' : `COD (${s.paymentMode})`}`);
  }
}
