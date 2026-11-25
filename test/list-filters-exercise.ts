// The date and order filters of a vehicle's locations and maintenance, the driver's trips and the trips, on a few rows: what they
// answer, and the index each reads (filter-plans.ts).
import 'reflect-metadata';
import * as assert from 'assert';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { DispatchService } from '../src/modules/dispatch/dispatch.service';
import { DriverService } from '../src/modules/driver/driver.service';
import { MyTripsQueryDto } from '../src/modules/driver/dto/driver.dto';
import { VehicleDatesQueryDto } from '../src/modules/fleet/dto/fleet.dto';
import { FleetService } from '../src/modules/fleet/fleet.service';
import { VehicleService } from '../src/modules/fleet/vehicles.service';
import { TripCoreService } from '../src/modules/trips/trip-core.service';
import { ask, FilterPlans, refused } from './filter-plans';

async function main() {
  const db = new FilterPlans();
  await db.open();
  await db.seed('vehicles', [{ id: 'v1', regNumber: 'KL-01-AB-1234' }]);
  const trip = (n: number, startedAt: string | null, over: object = {}) => ({ id: `t${n}`, tripNumber: `TRIP-${n}`, companyId: 'CTL', vehicleId: 'v1', driverId: 'drv1', createdAt: `2026-11-1${n}T06:00:00Z`, startedAt, status: 'TRIP_CLOSED', ...over });
  await db.seed('delivery_trips', [trip(1, '2026-11-11T08:00:00Z'), trip(2, '2026-11-12T08:00:00Z'), trip(3, '2026-11-13T18:20:00Z'), trip(4, null, { status: 'STAGED' })]);
  await db.seed('trip_stops', [{ id: 's1', tripId: 't1', orderId: 'ord1', status: 'MOVED' }, { id: 's2', tripId: 't3', orderId: 'ord1' }, { id: 's3', tripId: 't2', orderId: 'ord2' }]);
  await db.seed('vehicle_transfers', [{ id: 'x1', vehicleId: 'v1', status: 'RECEIVED', dispatchedAt: '2026-11-12T05:00:00Z' }, { id: 'x2', vehicleId: 'v1', status: 'RECEIVED', dispatchedAt: '2026-11-20T05:00:00Z' }]);
  await db.seed('vehicle_history', [{ id: 'h1', vehicleId: 'v1', eventType: 'RELOCATED', at: '2026-11-13T05:00:00Z' }]);
  await db.seed('vehicle_maintenance', [{ id: 'm1', vehicleId: 'v1', startedAt: '2026-11-01T06:00:00Z' }, { id: 'm2', vehicleId: 'v1', startedAt: '2026-11-13T18:20:00Z' }]);

  const prisma = db.prisma as any;
  const core = Object.assign(Object.create(TripCoreService.prototype), { prisma });
  const staff: any = { namesOf: async () => new Map() };
  const fleet = new FleetService(prisma, core, staff);
  const vehicles = new VehicleService(prisma, core, staff);
  const driver: DriverService = Object.assign(Object.create(DriverService.prototype), { prisma, core });
  const dispatch: DispatchService = Object.assign(Object.create(DispatchService.prototype), { prisma, core, staff });
  const dates = { from: '2026-11-12', to: '2026-11-13' }; // t3 and m2 are at 23:50 on the 13th in IST
  const ids = (r: any) => r.items.map((i: any) => i.id ?? i.tripId);

  await db.check("A vehicle's locations: from/to on when each began, in every branch and its count", async () => {
    const { result, sent } = await db.of<any>(() => fleet.vehicleLocations('v1', ask(dates)));
    assert.deepStrictEqual(ids(result), ['t3', 'h1', 't2', 'x1']);
    assert.strictEqual(result.pagination.totalItems, 4);
    await db.uses(sent, 'delivery_trips_vehicleId_startedAt_id_idx', /startedAt.*>=/);
    await db.uses(sent, 'vehicle_transfers_vehicleId_dispatchedAt_id_idx', /dispatchedAt.*>=/);
    await db.uses(sent, 'vehicle_history_vehicleId_eventType_at_id_idx', /at >=/);
    const first: any = await fleet.vehicleLocations('v1', ask({ ...dates, limit: 1 }));
    assert.deepStrictEqual(ids(await fleet.vehicleLocations('v1', ask({ ...dates, limit: 2, cursor: first.nextCursor }))), ['h1', 't2']);
  });

  await db.check('Maintenance: from/to on startedAt; from after to is refused, and a bad date', async () => {
    const { result, sent } = await db.of<any>(() => vehicles.maintenanceHistory('v1', ask(dates)));
    assert.deepStrictEqual(ids(result), ['m2']);
    await db.uses(sent, 'vehicle_maintenance_vehicleId_startedAt_id_idx', /startedAt.*>=/);
    await refused(() => vehicles.maintenanceHistory('v1', ask({ from: '2026-11-13', to: '2026-11-12' })), 'INVALID_DATE_RANGE');
    assert.ok(validateSync(plainToInstance(VehicleDatesQueryDto, { to: 'tomorrow' })).length);
  });

  await db.check("The driver's trips: from/to on the day each was made, and each row says its dates", async () => {
    const user: any = { id: 'drv1', companies: ['CTL', 'FS'] };
    const { result, sent } = await db.of<any>(() => driver.myTrips(user, ask(dates)));
    assert.deepStrictEqual(ids(result), ['t3', 't2']);
    assert.deepStrictEqual([result.items[0].createdAt, result.items[0].startedAt, result.items[0].closedAt], ['2026-11-13T06:00:00.000Z', '2026-11-13T18:20:00.000Z', null]);
    await db.uses(sent, 'delivery_trips_driverId_createdAt_id_idx', /createdAt.*>=/);
    assert.ok(validateSync(plainToInstance(MyTripsQueryDto, { from: '2026-13-01' })).length);
  });

  await db.check('Trips: the ones an order is on, or was on before it moved', async () => {
    const { result, sent } = await db.of<any>(() => dispatch.listTrips('CTL', ask({ orderId: 'ord1', sortBy: 'createdAt', sortOrder: 'desc' })));
    assert.deepStrictEqual(ids(result), ['t3', 't1']);
    await db.uses(sent, 'trip_stops_orderId_status_idx', /orderId/);
    const none: any = await dispatch.listTrips('CTL', ask({ orderId: 'no-such', sortBy: 'createdAt', sortOrder: 'desc' }));
    assert.deepStrictEqual(none.items, []);
  });
  await db.end();
}

void main();
