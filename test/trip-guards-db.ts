/**
 * 0.2.0 piece 7 on a real PostgreSQL, small.
 *  - F16: one open stop per order across every trip: the database refuses a second (trip_stops_one_open_per_order), answered
 *    ORDER_ALREADY_ON_TRIP; once the first leaves (MOVED), the order may go on another.
 *  - F13: a stop's status is changed only from the status it was read in: a delivery since wins, the move is refused.
 *  - F10: a trip claimed for release takes no stop change (TRIP_RELEASING) and shows `releasing` to order-sales on v_open_trips;
 *    the claim and a change wait for each other on the trip's row, whichever comes first wins.
 *  - F4: a photo is stored through the storage provider and read back only by its own path; a missing or unsafe name is 404.
 *  - D2-48: the trip manifest PDF's data from a stored trip (the render client faked); another driver's or book's trip is 404.
 *  - A6 (5 Dec 2026): a trip with its most live stops takes no more (TRIP_FULL), checked under the trip row's lock on add-stop and
 *    move-stop, so two at once cannot both take the last place.
 *
 *   TRIP_GUARDS_TEST_DATABASE_URL=<throwaway url> npm run test:trip-guards-db   (run-db-suite.sh applies the init and the views)
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { TripCoreService } from '../src/modules/trips/trip-core.service';
import { MediaStorageService } from '../src/infrastructure/storage/media-storage.service';
import { LocalStorageProvider } from '../src/infrastructure/storage/local-storage.provider';
import { maySeePhoto, PhotosController } from '../src/modules/documents/photos.controller';
import { DocumentsService } from '../src/modules/documents/documents.service';
import { Checks, codeOf, throwawayUrl } from './db-kit';
import { seedId } from '../prisma/seed-ids';

Logger.overrideLogger(false);
const tid = (name: string): string => seedId(`test:guards:${name}`);
const url = throwawayUrl('TRIP_GUARDS_TEST_DATABASE_URL');
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
// A 1x1 PNG
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

async function main() {
  const p: any = new PrismaClient({ datasources: { db: { url } } });
  const core = new TripCoreService(p, {} as any);
  const checks = new Checks();

  await p.$executeRawUnsafe('TRUNCATE trip_stops, delivery_trips, vehicles CASCADE');
  const vehicle = await p.vehicle.create({ data: { regNumber: 'KL-01-AB-9001', model: 'Ace', payloadCapacity: 750, currentOdometer: 1 } });
  const trip = (n: number, status: string) =>
    p.deliveryTrip.create({ data: { id: tid(`trip-${n}`), tripNumber: `TRIP-G-${n}`, companyId: 'CTL', vehicleId: vehicle.id, driverId: tid('usr-driver'), routeName: 'Test route', assignedBy: tid('usr-sup'), status } });
  const stop = (tripId: string, orderId: string, status = 'PENDING') =>
    p.tripStop.create({
      data: { tripId, orderId, priority: 1, orderNo: `ORD-${orderId.slice(0, 4)}`, customerId: tid('cust'), customerName: 'Test customer', paymentMode: 'CASH', grandTotal: 100, collectable: 100, status },
    });
  const t1 = await trip(1, 'LOAD_CHECKED');
  const t2 = await trip(2, 'LOADING');

  await checks.run('F16: a second open stop of one order is refused by the database (ORDER_ALREADY_ON_TRIP); after a move it may go on another', async () => {
    const order = tid('order-1');
    const first = await stop(t1.id, order);
    const err = await stop(t2.id, order).then(() => null, (e: unknown) => e);
    assert.ok(TripCoreService.isOrderOnAnotherTrip(err), `refused as a second open stop: ${err}`);
    assert.throws(() => TripCoreService.rethrowOrderOnAnotherTrip(err), (e: any) => codeOf(e) === 'ORDER_ALREADY_ON_TRIP');
    await p.tripStop.update({ where: { id: first.id }, data: { status: 'MOVED' } });
    await stop(t2.id, order);
    assert.strictEqual(await p.tripStop.count({ where: { orderId: order, status: { in: ['PENDING', 'RECHECK'] } } }), 1);
  });

  await checks.run('F13: a stop changed only from the status it was read in: delivered meanwhile, the move is refused and the delivery stands', async () => {
    const read = await stop(t1.id, tid('order-2'));
    await p.tripStop.update({ where: { id: read.id }, data: { status: 'DELIVERED' } });
    const answer = await p.$transaction((tx: any) => core.moveStopFrom(tx, read, { status: 'MOVED' })).then(() => 'OK', codeOf);
    assert.strictEqual(answer, 'TRIP_INVALID_STATE');
    assert.strictEqual((await p.tripStop.findUnique({ where: { id: read.id } })).status, 'DELIVERED');
  });

  await checks.run('F10: a trip claimed for release takes no stop change, and v_open_trips says releasing; cleared, it takes changes again', async () => {
    await p.deliveryTrip.update({ where: { id: t1.id }, data: { releasingSince: new Date() } });
    const answer = await p.$transaction((tx: any) => core.holdNotReleasing(tx, t1)).then(() => 'OK', codeOf);
    assert.strictEqual(answer, 'TRIP_RELEASING');
    const [view] = await p.$queryRawUnsafe(`SELECT releasing FROM v_open_trips WHERE trip_id = $1::uuid`, t1.id);
    assert.strictEqual(view.releasing, true);
    await p.deliveryTrip.update({ where: { id: t1.id }, data: { releasingSince: null } });
    assert.strictEqual(await p.$transaction((tx: any) => core.holdNotReleasing(tx, t1)).then(() => 'OK', codeOf), 'OK');
  });

  await checks.run('F10: a change and the release claim wait for each other on the trip row: the first wins either way', async () => {
    const claim = () => p.deliveryTrip.updateMany({ where: { id: t1.id, status: 'LOAD_CHECKED', releasingSince: null }, data: { releasingSince: new Date() } });
    // The change first: it holds the row; the claim waits, then claims (the change committed with releasing still null)
    const change = p.$transaction(async (tx: any) => {
      await core.holdNotReleasing(tx, t1);
      await wait(500);
    });
    await wait(100);
    const claimed = await claim();
    await change;
    assert.strictEqual(claimed.count, 1);
    // The claim first (in a transaction that holds a while): the change waits, then is refused
    await p.deliveryTrip.update({ where: { id: t1.id }, data: { releasingSince: null } });
    const held = p.$transaction(async (tx: any) => {
      await tx.deliveryTrip.updateMany({ where: { id: t1.id, releasingSince: null }, data: { releasingSince: new Date() } });
      await wait(500);
    });
    await wait(100);
    const refused = await p.$transaction((tx: any) => core.holdNotReleasing(tx, t1)).then(() => 'OK', codeOf);
    await held;
    assert.strictEqual(refused, 'TRIP_RELEASING');
    await p.deliveryTrip.update({ where: { id: t1.id }, data: { releasingSince: null } });
  });

  await checks.run('A6: room for a stop: a trip with its most live stops takes no more (409 TRIP_FULL), a stop moved off does not count, and add-stop and move-stop ask', async () => {
    const t7 = await trip(7, 'OUT_FOR_DELIVERY');
    await stop(t7.id, tid('order-cap-1'));
    await stop(t7.id, tid('order-cap-2'), 'DELIVERED');
    await stop(t7.id, tid('order-cap-3'), 'MOVED');
    // Two live stops (PENDING, DELIVERED); the moved one keeps its row for the history and is not counted
    assert.strictEqual(await core.assertRoomForStop(t7, 3).then(() => 'OK', codeOf), 'OK');
    const full = await core.assertRoomForStop(t7, 2).then(() => null, (e: any) => e);
    assert.deepStrictEqual([full?.getStatus?.(), codeOf(full), full?.getResponse?.().details], [409, 'TRIP_FULL', { maxStops: 2 }]);
    assert.strictEqual(await p.$transaction((tx: any) => core.assertRoomForStop(t7, 2, tx)).then(() => 'OK', codeOf), 'TRIP_FULL', 'in a transaction too');
    // The service asks before minting and again under the trip's lock, on add-stop and move-stop alike
    const source = require('fs').readFileSync(join(__dirname, '..', 'src', 'modules', 'dispatch', 'dispatch.service.ts'), 'utf8');
    assert.strictEqual((source.match(/assertRoomForStop\(trip, MAX_STOPS_PER_TRIP(, tx)?\)/g) ?? []).length, 2, 'add-stop');
    assert.strictEqual((source.match(/assertRoomForStop\(target, MAX_STOPS_PER_TRIP(, tx)?\)/g) ?? []).length, 2, 'move-stop');
  });

  await checks.run('A6: two stops for the last place at once: the trip row is locked, the second waits and is refused TRIP_FULL', async () => {
    const t7 = { id: tid('trip-7'), tripNumber: 'TRIP-G-7' };
    const add = (order: string, hold: number) =>
      p.$transaction(async (tx: any) => {
        await core.assertRoomForStop(t7, 3, tx);
        await tx.tripStop.create({
          data: { tripId: t7.id, orderId: tid(order), priority: 9, orderNo: 'ORD-RACE', customerId: tid('cust'), customerName: 'Test customer', paymentMode: 'CASH', grandTotal: 100, collectable: 100 },
        });
        await wait(hold);
      });
    const first = add('order-race-1', 500).then(() => 'OK', codeOf);
    await wait(100);
    const second = await add('order-race-2', 0).then(() => 'OK', codeOf);
    assert.deepStrictEqual([await first, second], ['OK', 'TRIP_FULL']);
    assert.strictEqual(await p.tripStop.count({ where: { tripId: t7.id, status: { in: ['PENDING', 'RECHECK', 'DELIVERED'] } } }), 3);
  });

  await checks.run('F4: a photo goes through the storage provider and comes back only by its own path; missing or unsafe names are 404', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'photos-'));
    try {
      const media = new MediaStorageService({ get: (_k: string, d?: string) => d } as any, new LocalStorageProvider(dir));
      const path = await media.store(PNG, t1.id, 'pod-ORD-1', 'POD_PHOTO_MANDATORY');
      assert.match(path, new RegExp(`^/logistics/photos/${t1.id}/pod-ORD-1-[0-9a-f-]{36}\\.png$`));
      const file = path.split('/').pop()!;
      const { body, contentType } = await media.read(t1.id, file);
      const chunks: Buffer[] = [];
      for await (const c of body) chunks.push(c as Buffer);
      assert.strictEqual(contentType, 'image/png');
      assert.ok(Buffer.concat(chunks).subarray(1, 4).toString() === 'PNG', 'the stored bytes');
      await assert.rejects(media.read(t1.id, 'pod-none.png'), (e: any) => codeOf(e) === 'PHOTO_NOT_FOUND');
      await assert.rejects(media.read(t1.id, '../../etc/passwd'), (e: any) => codeOf(e) === 'PHOTO_NOT_FOUND');
      await assert.rejects(media.read(t2.id, file), (e: any) => codeOf(e) === 'PHOTO_NOT_FOUND', 'another trip has no such photo');
      await assert.rejects(media.store('data:image/png;base64,aGVsbG8=', t1.id, 'pod', 'POD_PHOTO_MANDATORY'), (e: any) => codeOf(e) === 'POD_PHOTO_MANDATORY');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await checks.run('M2: a photo opens by its link in either book (no company header): the trip\'s own book is checked, and a person outside it, or another driver, gets 404', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'photos-'));
    try {
      const media = new MediaStorageService({ get: (_k: string, d?: string) => d } as any, new LocalStorageProvider(dir));
      const fsTrip = await p.deliveryTrip.create({ data: { id: tid('trip-fs'), tripNumber: 'TRIP-G-FS', companyId: 'FS', vehicleId: vehicle.id, driverId: tid('usr-driver'), routeName: 'Test route', assignedBy: tid('usr-sup'), status: 'TRIP_CLOSED' } });
      const photos = new PhotosController(p, media);
      const open = async (user: any, tripId: string, file: string) => {
        let sent: unknown = null;
        const reply: any = { header: () => reply, send: (b: unknown) => ((sent = b), reply) };
        await photos.photo(user, tripId, file, reply);
        return sent;
      };
      const fsFile = (await media.store(PNG, fsTrip.id, 'pod-FS-1', 'POD_PHOTO_MANDATORY')).split('/').pop()!;
      const ctlFile = (await media.store(PNG, t1.id, 'pod-CTL-1', 'POD_PHOTO_MANDATORY')).split('/').pop()!;
      const both = { id: tid('usr-sup'), permissions: ['trip:read'], companies: ['CTL', 'FS'] };
      const ctlOnly = { ...both, companies: ['CTL'] };
      assert.ok(await open(both, fsTrip.id, fsFile), 'a second-book photo opens with no company header');
      assert.ok(await open(both, t1.id, ctlFile));
      await assert.rejects(open(ctlOnly, fsTrip.id, fsFile), (e: any) => codeOf(e) === 'PHOTO_NOT_FOUND', 'a person outside the trip\'s book');
      assert.ok(await open(ctlOnly, t1.id, ctlFile));
      const driver = { id: tid('usr-driver'), permissions: ['trip:driver_run_view'], companies: ['FS'] };
      assert.ok(await open(driver, fsTrip.id, fsFile), 'the trip\'s own driver');
      await assert.rejects(open({ ...driver, id: tid('usr-other-driver') }, fsTrip.id, fsFile), (e: any) => codeOf(e) === 'PHOTO_NOT_FOUND', 'another driver');
      assert.strictEqual(maySeePhoto(both, null), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await checks.run('D2-48: the manifest PDF\'s data from a stored trip: the stops still on it in run order with their frozen customer and lines; another driver or book is 404', async () => {
    const released = new Date('2026-12-01T18:00:00.000Z');
    const t3 = await p.deliveryTrip.create({ data: { id: tid('trip-3'), tripNumber: 'TRIP-G-3', companyId: 'CTL', vehicleId: vehicle.id, driverId: tid('usr-driver'), routeName: 'Test route', assignedBy: tid('usr-sup'), status: 'OUT_FOR_DELIVERY', releasedAt: released } });
    const kept = await p.tripStop.create({
      data: { tripId: t3.id, orderId: tid('order-m1'), priority: 2, orderNo: 'ORD-M1', invoiceNo: 'CW/0009/26-27', customerId: tid('cust'), customerName: 'Frozen Name & Co', customerAddress: '9 Test Street', paymentMode: 'CASH', grandTotal: 500, extraCharges: 20, collectable: 520, ewayBill: { ewbNo: '361000000009' } },
    });
    await p.tripStopLine.create({ data: { stopId: kept.id, orderLineId: tid('line-m1'), sku: 'MILK-1L', itemName: 'Milk 1 L', uom: 'Nos', qty: 12 } });
    await p.tripStop.create({ data: { tripId: t3.id, orderId: tid('order-m2'), priority: 1, orderNo: 'ORD-M2', customerId: tid('cust'), customerName: 'Gone', paymentMode: 'CREDIT', grandTotal: 1, collectable: 0, status: 'REMOVED' } });
    const sent: any[] = [];
    const documents = new DocumentsService(
      core,
      { sellerOf: async () => ({ name: 'Test Company', gstin: '32AAAAA0000A1Z5' }) } as any,
      { findPeople: async () => new Map([[tid('usr-driver'), { id: tid('usr-driver'), name: 'Driver Test (Driver)' }]]) } as any,
      { render: async (docType: string, req: any) => (sent.push({ docType, req }), { pdf: Buffer.from('%PDF'), fileName: 'm.pdf', pages: 1 }) } as any,
    );
    await documents.manifest({ id: tid('usr-driver'), permissions: ['trip:driver_run_view'] }, t3.id, 'CTL');
    const d = sent[0].req.data;
    assert.strictEqual(sent[0].docType, 'trip-manifest');
    assert.strictEqual(d.kind, 'MANIFEST');
    assert.strictEqual(d.releasedAt, released.toISOString());
    assert.strictEqual(d.driver.name, 'Driver Test');
    assert.deepStrictEqual(d.stops.map((s: any) => s.orderNo), ['ORD-M1'], 'the removed stop is not on it');
    assert.deepStrictEqual(d.stops[0].customer, { name: 'Frozen Name & Co', address: '9 Test Street', phone: null, gstin: null, stateCode: null });
    assert.deepStrictEqual(d.stops[0].items, [{ name: 'Milk 1 L', qty: 12, uom: 'Nos', qtyPrecision: 0 }]);
    assert.strictEqual(d.stops[0].invoiceValue, 520);
    assert.strictEqual(d.stops[0].ewayBillNo, '361000000009');
    await assert.rejects(documents.manifest({ id: tid('usr-other-driver'), permissions: ['trip:driver_run_view'] }, t3.id, 'CTL'), (e: any) => codeOf(e) === 'TRIP_NOT_FOUND', 'another driver');
    await assert.rejects(documents.manifest({ id: tid('usr-sup'), permissions: ['dispatch:manifest_assign'] }, t3.id, 'FS'), (e: any) => codeOf(e) === 'TRIP_NOT_FOUND', 'another book');
    assert.strictEqual(sent.length, 1);
  });

  await p.$executeRawUnsafe('TRUNCATE trip_stops, delivery_trips, vehicles CASCADE');
  await p.$disconnect();
  checks.report();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
