/**
 * 0.2.0 step 4-2 on a real PostgreSQL, small: logistics follows the number Tally gives (choice-doc plans/0.2.0/TALLY-NUMBERS-AND-IDS.md
 * section 5, logistics). While Tally numbers the series, compliance answers the release with the document and its figures but no number;
 * the number reaches the order (order-sales stamps compliance's choice.compliance.document_minted) and the stop reads it there.
 *  - A release creates the stop invoiced with no number, compliance's figures kept; trip_released and the trail say the number is
 *    pending (never "null").
 *  - Trip start waits at the papers check (409 PAPERS_PENDING, "its invoice number") until the order holds the number, then stamps it on
 *    the stop with the IRN; a stop's own number is never overwritten; a start replayed changes nothing.
 *  - A delivery (a stop added on the road) waits the same way and stamps the number.
 *  - A stop moved to another trip keeps its invoiced state, so its release there is "no new invoice".
 *
 *   STOP_NUMBERS_TEST_DATABASE_URL=<throwaway url> npm run test:stop-numbers-db   (run-db-suite.sh applies the init and the views)
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { Logger } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { TripCoreService } from '../src/modules/trips/trip-core.service';
import { StopPapersService } from '../src/modules/trips/stop-papers.service';
import { InvoiceMintingService } from '../src/modules/trips/invoice-minting.service';
import { DispatchService } from '../src/modules/dispatch/dispatch.service';
import { DriverService } from '../src/modules/driver/driver.service';
import { OutboxService } from '../src/infrastructure/messaging/outbox.service';
import { OrderPapers } from '../src/infrastructure/readers/order-reader.service';
import { Checks, codeOf, throwawayUrl } from './db-kit';
import { seedId } from '../prisma/seed-ids';

const logged: string[] = [];
const keep = (m: unknown) => void logged.push(String(m));
Logger.overrideLogger({ log: () => undefined, debug: () => undefined, verbose: () => undefined, warn: keep, error: keep });
const tid = (name: string): string => seedId(`test:numbers:${name}`);
const url = throwawayUrl(process.env.STOP_NUMBERS_TEST_DATABASE_URL ? 'STOP_NUMBERS_TEST_DATABASE_URL' : 'DATABASE_URL');
const D = (v: number | string) => new Prisma.Decimal(v);

async function main() {
  const p: any = new PrismaClient({ datasources: { db: { url } } });
  const checks = new Checks();
  const core = new TripCoreService(p, new OutboxService());
  // order-sales' v_dispatch_orders, as the papers check and the screens read it: what the order holds by now
  const orderPapers = new Map<string, OrderPapers>();
  const orders: any = {
    papersOf: async (ids: string[]) => new Map(ids.filter((id) => orderPapers.has(id)).map((id) => [id, orderPapers.get(id)!])),
    documentsOf: async (ids: string[]) =>
      new Map(ids.filter((id) => orderPapers.has(id)).map((id) => {
        const o = orderPapers.get(id)!;
        return [id, { invoiceNo: o.invoiceNo, irn: (o.einvoice as any)?.irn ?? null, ewbNo: (o.ewayBill as any)?.ewbNo ?? null }];
      })),
  };
  const papers = new StopPapersService(orders);
  // Compliance while Tally numbers the series (step 4-1): the document and its figures, no number; the IRN waits for the number
  const compliance: any = {
    releaseCheck: async () => ({ ready: true }),
    generateDocuments: async (_t: string, body: any) => ({
      invoiceNo: null, einvoice: null, ewayBill: null, einvoiceStatus: body.isB2B ? 'PENDING_RETRY' : 'NOT_APPLICABLE', ewayBillStatus: 'NOT_APPLICABLE',
      ewayBillId: null, ewayBillVehicleNo: null, freight: 0, otherCharges: 0, roundOff: 0, invoiceValue: Number(body.totalValue),
    }),
    updateEwayVehicle: async () => ({ tallyAlter: null }),
  };
  const minting = new InvoiceMintingService(compliance);
  const staff: any = { namesOf: async () => new Map() };
  const assembler: any = { freshTotals: async () => new Map() };
  const dispatch = new DispatchService(p, orders, staff, core, assembler, minting, {} as any, { enabled: false } as any, papers);
  const media: any = { isImageReference: () => true, store: async (_d: string, folder: string, name: string) => `/logistics/photos/${folder}/${name}.png` };
  const driver = new DriverService(p, media, core, dispatch, papers);
  const actor = { id: tid('usr-bil'), role: 'BILLING' };
  const driverUser: any = { id: tid('usr-driver'), companies: ['CTL'], permissions: ['trip:driver_run_view'] };

  await p.$executeRawUnsafe('TRUNCATE trip_stops, delivery_trips, vehicles, yards CASCADE');
  const yard = await p.yard.create({ data: { name: 'Number yard', nameKey: 'number yard' } });
  const vehicle = await p.vehicle.create({ data: { regNumber: 'KL-01-NB-4201', model: 'Ace', payloadCapacity: 750, currentOdometer: 10, currentYardId: yard.id } });
  const vehicle2 = await p.vehicle.create({ data: { regNumber: 'KL-01-NB-4202', model: 'Ace', payloadCapacity: 750, currentOdometer: 10, currentYardId: yard.id } });
  const trip = (n: number, status: string, vehicleId = vehicle.id) =>
    p.deliveryTrip.create({ data: { id: tid(`trip-${n}`), tripNumber: `TRIP-N-${n}`, companyId: 'CTL', vehicleId, driverId: driverUser.id, routeName: 'Test route', assignedBy: actor.id, status } });
  const stop = (tripId: string, orderId: string, over: Record<string, unknown> = {}) =>
    p.tripStop.create({
      data: {
        tripId, orderId, priority: 1, orderNo: `ORD-${orderId.slice(-4)}`, customerId: tid('cust'), customerName: 'Test customer', paymentMode: 'CREDIT', grandTotal: 1, collectable: 0,
        lines: { create: [{ orderLineId: tid(`line-${orderId}`), sku: 'ITEM-1', itemName: 'Test item', uom: 'Nos', qty: 1, loaded: true }] },
        ...over,
      },
    });
  const readStop = (id: string) => p.tripStop.findUniqueOrThrow({ where: { id } });
  const outbox = async (type: string) => (await p.outboxEvent.findMany({ orderBy: { createdAt: 'asc' }, take: 100 })).map((e: any) => e.value).filter((v: any) => v.eventType === type);
  const texts = async (tripId: string) => (await p.tripAuditLog.findMany({ where: { tripId }, take: 100 })).map((a: any) => a.detail as string);

  const orderA = tid('order-a');
  const orderB = tid('order-b');
  let stopA: any;
  let stopB: any;

  await checks.run('A release while Tally numbers: the stop is invoiced with no number and compliance\'s figures; trip_released and the trail say the number is pending', async () => {
    const t1 = await trip(1, 'LOAD_CHECKED');
    // A registered buyer (its IRN waits for the number) and an unregistered one already numbered by the ERP's series earlier
    stopA = await stop(t1.id, orderA, { customerGstin: '32ABCDE1234F1Z5' });
    stopB = await stop(t1.id, orderB, { priority: 2, invoiceNo: 'CW-00002/26-27', invoicedAt: new Date('2026-12-01T05:00:00.000Z') });
    logged.length = 0;
    const out = await dispatch.releaseTrip(actor, 'tok', t1.id, 'CTL');
    assert.strictEqual(out.status, 'STAGED');
    assert.deepStrictEqual(out.generatedInvoices.map((i: any) => i.invoiceNo), [null, 'CW-00002/26-27']);
    const a = await readStop(stopA.id);
    assert.deepStrictEqual([a.invoiceNo, a.invoicedAt !== null, (a.einvoice as any)?.status, a.grandTotal.toString()], [null, true, 'PENDING_RETRY', '1']);
    assert.strictEqual((await readStop(stopB.id)).invoiceNo, 'CW-00002/26-27', 'a stop invoiced before keeps its number');
    const [released] = await outbox('choice.logistics.trip_released');
    assert.deepStrictEqual(released.orders.map((o: any) => [o.orderId, o.invoiceNo, o.reused]), [[orderA, null, false], [orderB, 'CW-00002/26-27', true]]);
    const all = [...(await texts(t1.id)), ...logged];
    assert.ok(all.some((d) => d === `Invoice (number pending from Tally); released on TRIP-N-1 stop 1 on ${vehicle.regNumber}`), all.join('\n'));
    assert.ok(all.every((d) => !/\bnull\b/.test(d)), `no "null" in the texts:\n${all.join('\n')}`);
  });

  await checks.run('Trip start waits at the papers check until the order holds the number (409 PAPERS_PENDING), then stamps it on the stop with the IRN; replayed, nothing changes', async () => {
    const start = () => driver.startTrip(driverUser, tid('trip-1'), { startOdometer: 12, takenFromYardId: yard.id } as any);
    orderPapers.set(orderB, { invoiceNo: 'CW-00002/26-27', einvoice: null, ewayBill: null });
    const refused = await start().then(() => null, (e: any) => e);
    assert.deepStrictEqual([refused?.getStatus?.(), codeOf(refused)], [409, 'PAPERS_PENDING']);
    assert.deepStrictEqual(refused.getResponse().details.stops, [{ orderId: orderA, orderNo: stopA.orderNo, invoiceNo: null, missing: ['INVOICE', 'IRN'] }]);
    assert.match(refused.getResponse().message, /waits for its invoice number and its IRN/);
    // The number in, the IRN not yet: still waiting, for the IRN alone
    orderPapers.set(orderA, { invoiceNo: 'CW-00001/26-27', einvoice: { status: 'PENDING_RETRY' }, ewayBill: null });
    const irn = await start().then(() => null, (e: any) => e);
    assert.deepStrictEqual(irn.getResponse().details.stops, [{ orderId: orderA, orderNo: stopA.orderNo, invoiceNo: null, missing: ['IRN'] }]);
    assert.strictEqual((await readStop(stopA.id)).invoiceNo, null, 'a refused start writes nothing');
    orderPapers.set(orderA, { invoiceNo: 'CW-00001/26-27', einvoice: { irn: 'IRN-A', ackNo: 'ACK-A' }, ewayBill: null });
    assert.strictEqual((await start()).status, 'OUT_FOR_DELIVERY');
    const a = await readStop(stopA.id);
    assert.deepStrictEqual([a.invoiceNo, (a.einvoice as any)?.irn], ['CW-00001/26-27', 'IRN-A']);
    assert.strictEqual((await readStop(stopB.id)).invoiceNo, 'CW-00002/26-27');
    await assert.rejects(start(), (e: any) => codeOf(e) === 'TRIP_INVALID_STATE', 'a replayed start reads as before');
  });

  await checks.run('A stop\'s own number is never overwritten: the order holding another invoice counts for nothing', async () => {
    const t9 = await trip(9, 'STAGED', vehicle2.id);
    const own = await stop(t9.id, tid('order-own'), { invoiceNo: 'CW-00009/26-27', invoicedAt: new Date('2026-12-01T05:00:00.000Z') });
    orderPapers.set(tid('order-own'), { invoiceNo: 'CW-00099/26-27', einvoice: { irn: 'IRN-OTHER' }, ewayBill: null });
    assert.strictEqual((await driver.startTrip(driverUser, t9.id, { startOdometer: 12, takenFromYardId: yard.id } as any)).status, 'OUT_FOR_DELIVERY');
    const kept = await readStop(own.id);
    assert.deepStrictEqual([kept.invoiceNo, kept.einvoice], ['CW-00009/26-27', null]);
  });

  await checks.run('A delivery waits at the papers check for the number too (a stop added on the road), then stamps it', async () => {
    const orderC = tid('order-c');
    const added = await stop(tid('trip-1'), orderC, { priority: 3, invoicedAt: new Date() });
    const body: any = { podPhotoUrl: 'data:image/png;base64,AAAA', receiverName: 'Receiver' };
    const refused = await driver.deliver(driverUser, orderC, body).then(() => null, (e: any) => e);
    assert.deepStrictEqual([codeOf(refused), refused.getResponse().details.stops[0].missing], ['PAPERS_PENDING', ['INVOICE']]);
    orderPapers.set(orderC, { invoiceNo: 'CW-00003/26-27', einvoice: null, ewayBill: null });
    assert.strictEqual((await driver.deliver(driverUser, orderC, body)).status, 'DELIVERED');
    const c = await readStop(added.id);
    assert.deepStrictEqual([c.status, c.invoiceNo], ['DELIVERED', 'CW-00003/26-27']);
  });

  await checks.run('A stop moved to another trip keeps its invoiced state (and no number while it has none), so its release there is no new invoice', async () => {
    const orderD = tid('order-d');
    const invoicedAt = new Date('2026-12-02T06:00:00.000Z');
    await stop(tid('trip-1'), orderD, { priority: 4, invoicedAt });
    const target = await trip(5, 'LOADING', vehicle2.id);
    await dispatch.moveStop(actor, 'tok', orderD, 'CTL', { toTripId: target.id, reason: 'Closer route' } as any);
    const moved = await p.tripStop.findFirstOrThrow({ where: { tripId: target.id, orderId: orderD } });
    assert.deepStrictEqual([moved.status, moved.invoiceNo, moved.invoicedAt?.getTime()], ['PENDING', null, invoicedAt.getTime()]);
  });

  await p.$executeRawUnsafe('TRUNCATE trip_stops, delivery_trips, vehicles, yards CASCADE');
  await p.$disconnect();
  checks.report('checks passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
