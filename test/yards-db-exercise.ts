/**
 * The yard master on a real PostgreSQL, a few rows: what is written at the same moment. A throwaway database only, with the
 * migration applied; it deletes the yards and the vehicles.
 *
 *   YARDS_TEST_DATABASE_URL=<url> npx ts-node test/yards-db-exercise.ts
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { PrismaClient } from '@prisma/client';
import { PERMISSIONS } from '../src/common/constants/permissions.constant';
import { DispatchService } from '../src/modules/dispatch/dispatch.service';
import { FleetService } from '../src/modules/fleet/fleet.service';
import { VehicleService } from '../src/modules/fleet/vehicles.service';
import { TransferEventsConsumer } from '../src/modules/trips/transfer-events.consumer';
import { TripCoreService } from '../src/modules/trips/trip-core.service';
import { Checks, codeOf, throwawayUrl } from './db-kit';
import { seedId } from '../prisma/seed-ids';
/** A test row's id by its readable name (D2-22b: ids are uuid columns): the same name gives the same id. */
const tid = (name: string): string => seedId(`test:${name}`);

const url = throwawayUrl('YARDS_TEST_DATABASE_URL');
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
const answer = (run: Promise<unknown>) => run.then(() => 'OK', codeOf);
const ARUN = { id: tid('usr-arun') } as any;
const WHY = { reason: 'Lease ended' };

async function main() {
  const p: any = new PrismaClient({ datasources: { db: { url } } });
  const core = new TripCoreService(p, {} as any);
  // Its audit line comes last, so each write keeps its locks a while after the check, before it commits
  const slowCore = new TripCoreService(p, {} as any);
  slowCore.audit = (async (tx: any, entry: any) => {
    const line = await core.audit(tx, entry);
    await wait(700);
    return line;
  }) as any;
  const fleet = new FleetService(p, core, {} as any);
  const slow = new FleetService(p, slowCore, {} as any);
  const checks = new Checks();

  await p.$executeRawUnsafe('TRUNCATE yards, vehicles CASCADE');
  const a = await fleet.createYard(ARUN, { name: 'Alpha' });
  const b = await fleet.createYard(ARUN, { name: 'Beta' });
  const bay = await fleet.createYard(ARUN, { name: 'Bay', kind: 'STAGING_BAY' });
  const v = await p.vehicle.create({ data: { regNumber: 'KL-01-AB-1234', model: 'Ace', payloadCapacity: 750, currentOdometer: 1, currentYardId: a.id } });
  const at = async () => (await p.vehicle.findUnique({ where: { id: v.id } })).currentYardId;
  /** The first starts, the second while the first holds its locks. */
  const together = async (first: () => Promise<unknown>, second: () => Promise<unknown>) => {
    const one = answer(first());
    await wait(250);
    const two = await answer(second());
    return [await one, two];
  };

  await checks.run('a vehicle parked and its yard removed at once: the first wins, and no vehicle is ever at a removed yard', async () => {
    assert.deepStrictEqual(await together(() => slow.deactivateYard(ARUN, b.id, WHY), () => fleet.relocateVehicle(ARUN, v.id, { yardId: b.id, reason: 'Moved' })), ['OK', 'YARD_NOT_FOUND']);
    assert.strictEqual(await at(), a.id);
    await fleet.reinstateYard(ARUN, b.id, { reason: 'Lease renewed' });
    assert.deepStrictEqual(await together(() => slow.relocateVehicle(ARUN, v.id, { yardId: b.id, reason: 'Moved' }), () => fleet.deactivateYard(ARUN, b.id, WHY)), ['OK', 'YARD_IN_USE']);
    assert.strictEqual(await at(), b.id);
  });

  await checks.run('a trip staged on a bay being removed is refused', async () => {
    const dispatch = Object.assign(Object.create(DispatchService.prototype), {
      prisma: p, core, assembler: { assemble: async () => [] },
      staff: { findPeople: async () => new Map([[tid('usr-d'), { id: tid('usr-d'), name: 'Suresh', isActive: true, permissions: [PERMISSIONS.DRIVE] }]]) },
    }) as DispatchService;
    const trip = { vehicleId: v.id, driverId: tid('usr-d'), routeName: 'Pettah', stagingBayId: bay.id, stops: [] } as any;
    assert.deepStrictEqual(await together(() => slow.deactivateYard(ARUN, bay.id, WHY), () => dispatch.createTrip(ARUN, 'CTL', trip)), ['OK', 'YARD_NOT_FOUND']);
    assert.strictEqual(await p.deliveryTrip.count(), 0);
  });

  await checks.run('a transfer received at a yard being removed is kept, and its vehicle has no yard on record', async () => {
    await p.vehicleTransfer.create({ data: { id: tid('x1'), companyId: 'CTL', challanNo: 'DC-1', vehicleId: v.id, status: 'IN_TRANSIT', createdBy: 'usr', dispatchedAt: new Date() } });
    const consumer = new TransferEventsConsumer({} as any, {} as any, p, core) as any;
    const c = await fleet.createYard(ARUN, { name: 'Gamma' });
    assert.deepStrictEqual(await together(() => slow.deactivateYard(ARUN, c.id, WHY), () => consumer.received({ transferId: tid('x1'), parkedAtYardId: c.id })), ['OK', 'OK']);
    assert.strictEqual(await at(), null);
    const row = await p.vehicleTransfer.findUnique({ where: { id: tid('x1') } });
    assert.deepStrictEqual([row.status, row.parkedAtYardId], ['RECEIVED', c.id]);
  });

  await checks.run('one name, the last two parking yards and a reinstatement, each twice at once: once each', async () => {
    const add = (name: string) => answer(fleet.createYard(ARUN, { name }));
    assert.deepStrictEqual((await Promise.all([add('Delta'), add(' DELTA ')])).sort(), ['NAME_TAKEN', 'OK']);
    const delta = await p.yard.findUnique({ where: { nameKey: 'delta' } });
    await fleet.deactivateYard(ARUN, delta.id, WHY);
    const back = () => answer(fleet.reinstateYard(ARUN, delta.id, { reason: 'Again' }));
    assert.deepStrictEqual((await Promise.all([back(), back()])).sort(), ['OK', 'YARD_ACTIVE']);
    await fleet.deactivateYard(ARUN, delta.id, WHY);
    const remove = (id: string) => answer(fleet.deactivateYard(ARUN, id, WHY));
    assert.deepStrictEqual((await Promise.all([remove(a.id), remove(b.id)])).sort(), ['LAST_YARD', 'OK']);
  });

  await checks.run('a workshop stay corrected, then cancelled while an end comes at once: the cancel wins, the vehicle is free at its old reading', async () => {
    const names = { namesOf: async () => new Map() } as any;
    const vehicles = new VehicleService(p, core, names);
    const slowVehicles = new VehicleService(p, slowCore, names);
    const w = await p.vehicle.create({ data: { regNumber: 'KL-01-AB-5678', model: 'Ace', payloadCapacity: 750, currentOdometer: 40, currentYardId: a.id } });
    const inWorkshop = await vehicles.startMaintenance(ARUN, w.id, { reason: 'Brakes' });
    const stayId = inWorkshop.maintenance!.id;
    const corrected = await vehicles.correctMaintenance(ARUN, w.id, stayId, { reason: 'Brakes and clutch', workshop: 'City Motors' });
    assert.deepStrictEqual([corrected.maintenance!.reason, corrected.maintenance!.workshop], ['Brakes and clutch', 'City Motors']);
    assert.deepStrictEqual(
      await together(() => slowVehicles.cancelMaintenance(ARUN, w.id, stayId, { reason: 'Sent by mistake' }), () => vehicles.endMaintenance(ARUN, w.id, { odometer: 55 })),
      ['OK', 'NOT_IN_MAINTENANCE'],
    );
    const after = await p.vehicle.findUnique({ where: { id: w.id } });
    assert.deepStrictEqual([after.status, Number(after.currentOdometer)], ['AVAILABLE', 40]);
    const stay = await p.vehicleMaintenance.findUnique({ where: { id: stayId } });
    assert.ok(stay.cancelledAt && stay.endedAt, 'closed as cancelled');
    assert.deepStrictEqual([stay.cancelReason, stay.endOdometer, stay.cost], ['Sent by mistake', null, null]);
    assert.strictEqual(await p.vehicleHistory.count({ where: { vehicleId: w.id, eventType: 'MAINTENANCE_CANCELLED' } }), 1);
    assert.strictEqual(await answer(vehicles.correctMaintenance(ARUN, w.id, stayId, { reason: 'Brakes' })), 'NOT_IN_MAINTENANCE');
  });

  await p.$disconnect();
  checks.report();
}

void main();
