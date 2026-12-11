/**
 * 0.2.0 step 5-11b (D2-60) on a real PostgreSQL, small: a trip with an order whose e-Way Bill has expired, and an order invoiced by a
 * release that did not finish.
 *  - Release is refused up front (409 EWAY_BILL_EXPIRED_ON_STOP) naming the stop, its bill and the extend window: nothing claimed,
 *    no number asked for, the trip open to changes; Extend inside the window, Revoke past it; never "the trip has started".
 *  - Extended (compliance answers nothing expired), the same release goes through: the returned order keeps its invoice.
 *  - A stop moved onto a released truck, or added to one on the road, is refused the same way before Part B or a number.
 *  - An order invoiced by a release that did not finish shows so on the trip (invoicedByEarlierAttempt), and its release counts it
 *    apart from the returned orders (reused false, earlierAttempt true): its customer has not had the invoice.
 *  - 8 workers: four release retries and four deliveries of billing's revoke of that order, at once. The release claim and the revoke
 *    exclude each other: either the revoke wins (the stop off, the trip back to loading, no release) or the release does (released
 *    once, the revoked stop back at the depot with its invoice); never both, never a trip left releasing.
 *
 *   RELEASE_EWAY_TEST_DATABASE_URL=<throwaway url> npm run test:release-eway-db   (run-db-suite.sh applies the init and the views)
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { Logger } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { TripCoreService } from '../src/modules/trips/trip-core.service';
import { StopPapersService } from '../src/modules/trips/stop-papers.service';
import { InvoiceMintingService } from '../src/modules/trips/invoice-minting.service';
import { OrderEventsConsumer } from '../src/modules/trips/order-events.consumer';
import { DispatchService } from '../src/modules/dispatch/dispatch.service';
import { OutboxService } from '../src/infrastructure/messaging/outbox.service';
import { ExpiredEwayBill } from '../src/infrastructure/clients/compliance.client';
import { Checks, codeOf, messageOf, throwawayUrl } from './db-kit';
import { seedId } from '../prisma/seed-ids';

const keep = (_m: unknown) => undefined;
Logger.overrideLogger({ log: keep, debug: keep, verbose: keep, warn: keep, error: keep });
const tid = (name: string): string => seedId(`test:release-eway:${name}`);
const url = throwawayUrl(process.env.RELEASE_EWAY_TEST_DATABASE_URL ? 'RELEASE_EWAY_TEST_DATABASE_URL' : 'DATABASE_URL');
const D = (v: number | string) => new Prisma.Decimal(v);
const HOUR = 3_600_000;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const p: any = new PrismaClient({ datasources: { db: { url } } });
  const checks = new Checks();
  const core = new TripCoreService(p, new OutboxService());
  const orders: any = { papersOf: async () => new Map(), documentsOf: async () => new Map() };
  const papers = new StopPapersService(orders);

  // Compliance: the release check answers the bills listed in `expired`; documents are idempotent by order (one number each)
  let expired: ExpiredEwayBill[] = [];
  let failFor: string | null = null;
  const numbers = new Map<string, string>();
  const asked = { check: 0, documents: 0, partB: 0 };
  const compliance: any = {
    releaseCheck: async (_t: string, _c: string, ids: string[]) => {
      asked.check += 1;
      return { ready: true, ewayBillsExpired: expired.filter((b) => ids.includes(b.orderId)) };
    },
    generateDocuments: async (_t: string, body: any) => {
      asked.documents += 1;
      await pause(5);
      if (failFor === body.orderId) throw new Error('IRP timed out');
      if (!numbers.has(body.orderId)) numbers.set(body.orderId, `CW-${String(numbers.size + 1).padStart(5, '0')}/26-27`);
      return {
        invoiceNo: numbers.get(body.orderId), einvoice: null, ewayBill: null, einvoiceStatus: 'NOT_APPLICABLE', ewayBillStatus: 'NOT_APPLICABLE',
        ewayBillId: null, ewayBillVehicleNo: null, freight: 0, otherCharges: 0, roundOff: 0, invoiceValue: Number(body.totalValue),
      };
    },
    updateEwayVehicle: async () => {
      asked.partB += 1;
      return { tallyAlter: null };
    },
  };
  const minting = new InvoiceMintingService(compliance);
  const staff: any = { namesOf: async () => new Map() };
  let assembled: any = null;
  const assembler: any = { freshTotals: async () => new Map(), assemble: async () => [assembled] };
  const dispatch = new DispatchService(p, orders, staff, core, assembler, minting, {} as any, { enabled: false } as any, papers);
  const consumer = new OrderEventsConsumer({ get: () => 'false' } as any, {} as any, p, core, assembler);
  const revoke = (orderId: string) => (consumer as any).dropFromTrip(orderId, 'Customer asked to hold it', tid('usr-bil'), 'REVOKED_FROM_TRIP', 'Customer asked to hold it');
  const actor = { id: tid('usr-bil'), role: 'BILLING' };

  await p.$executeRawUnsafe('TRUNCATE trip_stops, delivery_trips, vehicles, yards, outbox_events CASCADE');
  const yard = await p.yard.create({ data: { name: 'e-Way yard', nameKey: 'e-way yard' } });
  let vehicles = 0;
  const vehicle = () => p.vehicle.create({ data: { regNumber: `KL-01-EW-${4300 + ++vehicles}`, model: 'Ace', payloadCapacity: 750, currentOdometer: 10, currentYardId: yard.id } });
  const trip = async (n: number, status: string) =>
    p.deliveryTrip.create({
      data: { id: tid(`trip-${n}`), tripNumber: `TRIP-E-${n}`, companyId: 'CTL', vehicleId: (await vehicle()).id, driverId: tid(`driver-${n}`), routeName: 'Test route', assignedBy: actor.id, status },
    });
  const stop = (tripId: string, orderId: string, over: Record<string, unknown> = {}) =>
    p.tripStop.create({
      data: {
        tripId, orderId, priority: 1, orderNo: `ORD-${orderId.slice(-4)}`, customerId: tid('cust'), customerName: 'Test customer', paymentMode: 'CREDIT', grandTotal: 1, collectable: 0,
        lines: { create: [{ orderLineId: tid(`line-${orderId}`), sku: 'ITEM-1', itemName: 'Test item', uom: 'Nos', qty: 1, loaded: true }] },
        ...over,
      },
    });
  const readTrip = (id: string) => p.deliveryTrip.findUniqueOrThrow({ where: { id } });
  const readStop = (id: string) => p.tripStop.findUniqueOrThrow({ where: { id } });
  const released = async (tripId: string) =>
    (await p.outboxEvent.findMany({ orderBy: { createdAt: 'asc' }, take: 200 })).map((e: any) => e.value).filter((v: any) => v.eventType === 'choice.logistics.trip_released' && v.tripId === tripId);
  const bill = (orderId: string, canExtend: boolean): ExpiredEwayBill => {
    const validUpto = new Date(Date.now() - (canExtend ? 2 : 10) * HOUR);
    return { orderId, docNo: 'CW-00090/26-27', ewayBillId: tid(`ewb-${orderId}`), ewbNo: '361000000090', status: 'EXPIRED', validUpto: validUpto.toISOString(), extendableUntil: new Date(validUpto.getTime() + 8 * HOUR).toISOString(), canExtend };
  };
  // An order returned to the depot with its invoice: invoiced days before it came onto this trip
  const returnedAt = new Date(Date.now() - 3 * 24 * HOUR);

  await checks.run('Release with an expired e-Way Bill: 409 EWAY_BILL_EXPIRED_ON_STOP before anything is claimed or numbered, naming the stop, its bill and the extend window', async () => {
    const t1 = await trip(1, 'LOAD_CHECKED');
    const a = await stop(t1.id, tid('order-1a'), { invoiceNo: 'CW-00090/26-27', invoicedAt: returnedAt, ewayBill: { id: tid('ewb-order-1a'), ewbNo: '361000000090', status: 'EXPIRED', vehicleNo: 'KL01EW4300' } });
    const b = await stop(t1.id, tid('order-1b'), { priority: 2 });
    // Compliance answers an invoiced order with the invoice that stands
    numbers.set(tid('order-1a'), 'CW-00090/26-27');
    expired = [bill(tid('order-1a'), true)];
    const before = { ...asked };
    const err = await dispatch.releaseTrip(actor, 'tok', t1.id, 'CTL').then(() => null, (e: any) => e);
    assert.deepStrictEqual([err?.getStatus?.(), codeOf(err)], [409, 'EWAY_BILL_EXPIRED_ON_STOP']);
    const [held] = err.getResponse().details.stops;
    assert.deepStrictEqual([held.stopId, held.orderId, held.ewayBillId, held.canExtend], [a.id, tid('order-1a'), expired[0].ewayBillId, true]);
    assert.strictEqual(held.extendableUntil, expired[0].extendableUntil);
    assert.match(messageOf(err), /^Release held, no new invoice was made\. ORD-\w+: its e-Way Bill 361000000090 \(invoice CW-00090\/26-27\) expired on .+; it can be extended until .+\. Extend it, or take the order off this trip\.$/);
    assert.ok(!/started/.test(messageOf(err)));
    assert.deepStrictEqual([asked.check - before.check, asked.documents - before.documents, asked.partB - before.partB], [1, 0, 0], 'one check for the trip, no number, no Part B');
    const t = await readTrip(t1.id);
    assert.deepStrictEqual([t.status, t.releasingSince], ['LOAD_CHECKED', null], 'nothing claimed');
    assert.deepStrictEqual([(await readStop(b.id)).invoicedAt, (await released(t1.id)).length], [null, 0]);
    // Past the window: Revoke, and no second e-Way Bill offered
    expired = [bill(tid('order-1a'), false)];
    const closed = await dispatch.releaseTrip(actor, 'tok', t1.id, 'CTL').then(() => null, (e: any) => e);
    assert.match(messageOf(closed), /can no longer be extended \(the window closed on .+\)\. Revoke the order from this trip: it goes back to the depot with its invoice, and a new e-Way Bill cannot be made for the same invoice\./);
  });

  await checks.run('Extended (nothing expired now): the same release goes through; the returned order keeps its invoice and counts as returned', async () => {
    expired = [];
    const out = await dispatch.releaseTrip(actor, 'tok', tid('trip-1'), 'CTL');
    assert.strictEqual(out.status, 'STAGED');
    const byOrder = new Map(out.generatedInvoices.map((i: any) => [i.orderId, i]));
    assert.deepStrictEqual([(byOrder.get(tid('order-1a')) as any).invoiceNo, (byOrder.get(tid('order-1a')) as any).reused, (byOrder.get(tid('order-1a')) as any).earlierAttempt], ['CW-00090/26-27', true, undefined]);
    assert.strictEqual((byOrder.get(tid('order-1b')) as any).reused, undefined);
    const [event] = await released(tid('trip-1'));
    assert.deepStrictEqual(event.orders.map((o: any) => [o.orderId, o.reused]), [[tid('order-1a'), true], [tid('order-1b'), false]]);
  });

  await checks.run('A stop moved onto a released truck, or added to one on the road, with an expired e-Way Bill: refused before Part B or a number, and nothing moves', async () => {
    const from = await trip(3, 'OUT_FOR_DELIVERY');
    const to = await trip(4, 'STAGED');
    const c = await stop(from.id, tid('order-3c'), { invoiceNo: 'CW-00091/26-27', invoicedAt: returnedAt, ewayBill: { id: tid('ewb-order-3c'), ewbNo: '361000000091', status: 'ACTIVE', vehicleNo: 'KL01EW4303' } });
    expired = [bill(tid('order-3c'), true)];
    const before = { ...asked };
    const moved = await dispatch.moveStop(actor, 'tok', tid('order-3c'), 'CTL', { toTripId: to.id, reason: 'Closer route' } as any).then(() => null, (e: any) => e);
    assert.deepStrictEqual([codeOf(moved), messageOf(moved).startsWith('Not moved, Part B unchanged.'), /Extend it first\./.test(messageOf(moved))], ['EWAY_BILL_EXPIRED_ON_STOP', true, true]);
    assert.strictEqual(asked.partB - before.partB, 0, 'Part B was not asked');
    assert.deepStrictEqual([(await readStop(c.id)).status, await p.tripStop.count({ where: { tripId: to.id } })], ['PENDING', 0]);

    const road = await trip(5, 'OUT_FOR_DELIVERY');
    const orderD = tid('order-5d');
    assembled = {
      data: {
        orderId: orderD, priority: 1, orderNo: 'ORD-5D', customerId: tid('cust'), customerName: 'Test customer', paymentMode: 'CREDIT', grandTotal: D(1), extraCharges: D(0), collectable: D(0),
        invoiceNo: 'CW-00092/26-27', invoicedAt: returnedAt, lines: { create: [] },
      },
    };
    expired = [bill(orderD, false)];
    const added = await dispatch.addStop(actor, 'tok', road.id, 'CTL', { orderId: orderD, reason: 'Customer called' } as any).then(() => null, (e: any) => e);
    assert.deepStrictEqual([codeOf(added), messageOf(added).startsWith('Not added, nothing changed.')], ['EWAY_BILL_EXPIRED_ON_STOP', true]);
    assert.match(messageOf(added), /a new e-Way Bill cannot be made for the same invoice/);
    assert.deepStrictEqual([asked.documents - before.documents, await p.tripStop.count({ where: { tripId: road.id } })], [0, 0], 'no number asked, no stop made');
    expired = [];
  });

  await checks.run('Invoiced by a release that did not finish: the trip shows it (invoicedByEarlierAttempt), and the retry counts it apart from returned orders (reused false, earlierAttempt true)', async () => {
    const t6 = await trip(6, 'LOAD_CHECKED');
    const e = await stop(t6.id, tid('order-6e'));
    const f = await stop(t6.id, tid('order-6f'), { priority: 2 });
    failFor = tid('order-6f');
    await assert.rejects(dispatch.releaseTrip(actor, 'tok', t6.id, 'CTL'), /IRP timed out/);
    failFor = null;
    const kept = await readStop(e.id);
    assert.ok(kept.invoiceNo && kept.invoicedAt, 'the number issued stays on its stop');
    assert.deepStrictEqual([(await readTrip(t6.id)).status, (await readTrip(t6.id)).releasingSince], ['LOAD_CHECKED', null]);
    const view = await dispatch.getTrip(t6.id, 'CTL');
    assert.deepStrictEqual(view.stops.map((s: any) => [s.orderId, s.invoicedByEarlierAttempt]), [[tid('order-6e'), true], [tid('order-6f'), false]]);
    const out = await dispatch.releaseTrip(actor, 'tok', t6.id, 'CTL');
    const byOrder = new Map(out.generatedInvoices.map((i: any) => [i.orderId, i]));
    assert.deepStrictEqual([(byOrder.get(tid('order-6e')) as any).invoiceNo, (byOrder.get(tid('order-6e')) as any).reused, (byOrder.get(tid('order-6e')) as any).earlierAttempt], [kept.invoiceNo, undefined, true]);
    const [event] = await released(t6.id);
    assert.deepStrictEqual(event.orders.map((o: any) => [o.orderId, o.reused]), [[tid('order-6e'), false], [tid('order-6f'), false]], 'not a returned order: its invoice goes to the customer');
    assert.strictEqual((await readStop(f.id)).invoicedAt !== null, true);
    // Released, it is no longer "invoiced by an earlier attempt"
    assert.deepStrictEqual((await dispatch.getTrip(t6.id, 'CTL')).stops.map((s: any) => s.invoicedByEarlierAttempt), [false, false]);
  });

  await checks.run('A change read while the trip was at the gate and written after its release is refused (409 TRIP_INVALID_STATE), not applied to the released truck; tried again, the revoke brings the stop back to the depot', async () => {
    const t7 = await trip(7, 'STAGED');
    const s = await stop(t7.id, tid('order-7s'), { invoiceNo: 'CW-00093/26-27', invoicedAt: new Date() });
    const stale = { ...t7, status: 'LOAD_CHECKED' };
    const answer = await p.$transaction((tx: any) => core.holdNotReleasing(tx, stale)).then(() => 'OK', codeOf);
    assert.strictEqual(answer, 'TRIP_INVALID_STATE');
    await revoke(tid('order-7s'));
    assert.strictEqual((await readStop(s.id)).status, 'RETURNED_TO_DEPOT');
  });

  await checks.run('8 workers: four release retries and four deliveries of the revoke of an order invoiced by an earlier attempt, at once; one outcome wins whole, never a trip left releasing', async () => {
    const outcomes: string[] = [];
    for (let round = 0; round < 3; round++) {
      const t = await trip(10 + round, 'LOAD_CHECKED');
      const g = await stop(t.id, tid(`order-${round}g`));
      const h = await stop(t.id, tid(`order-${round}h`), { priority: 2 });
      // The earlier attempt: g numbered, h not
      await p.tripStop.update({ where: { id: g.id }, data: { invoiceNo: `CW-9${round}001/26-27`, invoicedAt: new Date(Date.now() + 1000) } });
      numbers.set(tid(`order-${round}g`), `CW-9${round}001/26-27`);
      // Who comes first varies by round: the revokes at once, once the releases have begun, or later still
      const head = [0, 15, 40][round];
      const releases = Array.from({ length: 4 }, async () => {
        for (let i = 0; i < 20; i++) {
          try {
            await dispatch.releaseTrip(actor, 'tok', t.id, 'CTL');
            return 'released';
          } catch (err: any) {
            const code = codeOf(err);
            if (code === 'TRIP_NOT_LOAD_CHECKED') return 'refused';
            if (code === 'TRIP_INVALID_STATE' && /already released/.test(messageOf(err))) return 'already';
            if (code !== 'TRIP_INVALID_STATE') throw err;
            await pause(10);
          }
        }
        return 'gave up';
      });
      const revokes = Array.from({ length: 4 }, async () => {
        await pause(head);
        // Kafka tries the event again while the trip is releasing, or when a stop changed under it
        for (let i = 0; i < 200; i++) {
          try {
            await revoke(tid(`order-${round}g`));
            return 'done';
          } catch (err: any) {
            if (!['TRIP_RELEASING', 'TRIP_INVALID_STATE'].includes(codeOf(err))) throw err;
            await pause(10);
          }
        }
        return 'gave up';
      });
      const results = await Promise.all([...releases, ...revokes]);
      assert.ok(!results.includes('gave up'), results.join(','));
      const after = await readTrip(t.id);
      const [sg, sh] = [await readStop(g.id), await readStop(h.id)];
      const events = await released(t.id);
      assert.strictEqual(after.releasingSince, null, 'never left releasing');
      assert.ok(events.length <= 1, 'released once at most');
      if (after.status === 'STAGED') {
        assert.deepStrictEqual([events.length, sg.status, sh.status], [1, 'RETURNED_TO_DEPOT', 'PENDING'], 'released, then the revoke brought it back with its invoice');
        assert.strictEqual(sg.invoiceNo, `CW-9${round}001/26-27`, 'its number kept, never another');
        outcomes.push('release first');
      } else {
        assert.deepStrictEqual([after.status, events.length, sg.status, sh.status], ['LOADING', 0, 'REMOVED', 'PENDING'], 'the revoke won: off the trip, which loads again');
        assert.strictEqual(sg.invoiceNo, `CW-9${round}001/26-27`);
        outcomes.push('revoke first');
      }
      const stopRows = await p.tripStop.count({ where: { orderId: tid(`order-${round}g`), status: { in: ['PENDING', 'RECHECK'] } } });
      assert.strictEqual(stopRows, 0, 'the revoked order rides on no truck');
    }
    console.log(`      outcomes: ${outcomes.join(', ')}`);
  });

  await p.$executeRawUnsafe('TRUNCATE trip_stops, delivery_trips, vehicles, yards, outbox_events CASCADE');
  await p.$disconnect();
  checks.report('checks passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
