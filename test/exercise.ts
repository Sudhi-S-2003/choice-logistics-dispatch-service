/**
 * In-process checks of what runs without PostgreSQL, Redis or Kafka: the driver's delivery retry, who may re-sequence
 * stops, the wildcard in both spellings, who may force a duty move and what the godown may read of the fleet, through the
 * real services and guard on stubs. It does not
 * prove the SQL or the row locks; those run on staging.
 *
 *   npx ts-node test/exercise.ts
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { ConflictException, ConsoleLogger, ExecutionContext, ForbiddenException, HttpException, Logger, RequestMethod, ServiceUnavailableException, ValidationPipe } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { addDays, businessToday } from '../src/common/utils/date.util';
import { PERMISSIONS } from '../src/common/constants/permissions.constant';
import { RequestUser } from '../src/common/decorators/current-user.decorator';
import { canOverride, DispatchController } from '../src/modules/dispatch/dispatch.controller';
import { SecurityController } from '../src/modules/security/security.controller';
import { DutyMoveGuardService } from '../src/modules/trips/duty-move-guard.service';
import { PERMISSIONS_KEY } from '../src/common/decorators/permissions.decorator';
import { DispatchService } from '../src/modules/dispatch/dispatch.service';
import { DeliverOrderDto, MyTripsQueryDto } from '../src/modules/driver/dto/driver.dto';
import { boundedList } from '../src/common/dto/bounded-list';
import { encodeCursor } from '../src/common/dto/cursor';
import { SecurityService } from '../src/modules/security/security.service';
import { DriverService, parseGeo } from '../src/modules/driver/driver.service';
import { MediaStorageService } from '../src/infrastructure/storage/media-storage.service';
import { StorageObjectMissing } from '../src/infrastructure/storage/storage.provider';
import { invoicedByEarlierAttempt, Paper, StopPapersService } from '../src/modules/trips/stop-papers.service';
import { StopAssemblerService } from '../src/modules/trips/stop-assembler.service';
import { expiredEwayRefusal, InvoiceMintingService } from '../src/modules/trips/invoice-minting.service';
import { settlingAsOutage } from '../src/modules/trips/order-events.consumer';
import { isRefusal, isTransient } from '../src/infrastructure/messaging/parked-events';
import { ListTripsQueryDto, OverrideOptionsQueryDto } from '../src/modules/dispatch/dto/dispatch.dto';
import { TRIP_DETAIL_INCLUDE, TripCoreService } from '../src/modules/trips/trip-core.service';
import { OrderReaderService } from '../src/infrastructure/readers/order-reader.service';
import { ACTIVE_TRIP_STATUSES, KAFKA_EVENTS, LIVE_STOP_STATUSES, PRE_RELEASE_STATUSES } from '../src/common/constants/business.constants';
import { ComplianceReaderService } from '../src/infrastructure/readers/compliance-reader.service';
import { METHOD_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { PermissionsGuard } from '../src/common/guards/permissions.guard';
import { FleetController } from '../src/modules/fleet/fleet.controller';
import { FleetService } from '../src/modules/fleet/fleet.service';
import { DriverController } from '../src/modules/driver/driver.controller';
import { DocumentsController } from '../src/modules/documents/documents.controller';
import { normaliseRegNumber, VehicleService } from '../src/modules/fleet/vehicles.service';
import { nextPaperDue, papersInForce } from '../src/modules/fleet/vehicle-papers';
import { ListVehiclesQueryDto, ListYardsQueryDto, StartMaintenanceDto, UpdateVehicleDocumentDto, VehicleDocumentDto, YardReasonDto } from '../src/modules/fleet/dto/fleet.dto';

const results: { name: string; ok: boolean; error?: string }[] = [];
async function check(name: string, run: () => Promise<unknown> | unknown) {
  try {
    await run();
    results.push({ name, ok: true });
  } catch (err: any) {
    results.push({ name, ok: false, error: err?.message ?? String(err) });
  }
}
const codeOf = (err: unknown) => ((err as HttpException).getResponse?.() as any)?.error;
/** Runs with Nest's log lines collected instead of printed, then puts the console logger back. */
async function withLogs<T>(run: () => Promise<T> | T, lines: string[] = []): Promise<T> {
  const keep = (message: unknown) => void lines.push(String(message));
  Logger.overrideLogger({ log: keep, error: keep, warn: keep, debug: keep, verbose: keep, fatal: keep });
  try {
    return await run();
  } finally {
    Logger.overrideLogger(new ConsoleLogger());
  }
}
async function refuses(run: () => Promise<unknown>, status: number, code: string, message?: RegExp) {
  try {
    await run();
  } catch (err) {
    if (!(err instanceof HttpException)) throw err;
    assert.strictEqual(err.getStatus(), status, err.message);
    assert.strictEqual(codeOf(err), code);
    if (message) assert.match(err.message, message);
    return;
  }
  assert.fail(`expected ${status} ${code}`);
}

const person = (id: string, permissions: string[]): RequestUser => ({ id, permissions } as unknown as RequestUser);
const SURESH = person('usr-suresh', [PERMISSIONS.DRIVER_RUN_VIEW]);
const ANJALI = person('usr-anjali', [PERMISSIONS.MANIFEST_ASSIGN]);
const ARUN = person('usr-arun', ['*']);
const deliveredAt = new Date('2026-11-09T06:30:00.000Z');
const body = (over: Partial<DeliverOrderDto> = {}) => ({ receiverName: 'Ravi', podPhotoUrl: 'data:image/png;base64,AA', collection: [], sourceRequestId: 'pod-1', ...over }) as DeliverOrderDto;

/** A driver service whose database knows one POD, made by this driver for order o1 with ₹1,200 collected. */
function driverWith(pod: Record<string, unknown> | null, deliverOnce: () => Promise<unknown>) {
  const svc = Object.create(DriverService.prototype) as any;
  svc.prisma = { proofOfDelivery: { findUnique: async ({ where }: any) => (pod && where.driverId_sourceRequestId.driverId === pod.driverId && where.driverId_sourceRequestId.sourceRequestId === pod.sourceRequestId ? pod : null) } };
  svc.deliverOnce = deliverOnce;
  return svc as DriverService;
}
const firstPod = { orderId: 'o1', driverId: SURESH.id, sourceRequestId: 'pod-1', deliveredAt, collections: [{ amount: new Prisma.Decimal(1200) }] };

async function main() {
  await check('a delivery retried with the same sourceRequestId returns the first success, not 409 already DELIVERED', async () => {
    let calls = 0;
    const svc = driverWith(firstPod, async () => { calls++; throw new ConflictException({ error: 'TRIP_INVALID_STATE', message: 'already DELIVERED' }); });
    const again = await svc.deliver(SURESH, 'o1', body());
    assert.deepStrictEqual(again, { orderId: 'o1', status: 'DELIVERED', deliveredAt: deliveredAt.toISOString(), deliveredByDriverId: SURESH.id, collected: 1200 });
    assert.strictEqual(calls, 0, 'the retry never touches the stop again');
  });

  await check('a retry that raced the first one gets the winner\'s success; without a key the 409 stands', async () => {
    let pod: any = null;
    const svc = driverWith(null, async () => { pod = firstPod; throw new ConflictException({ error: 'TRIP_INVALID_STATE', message: 'updated concurrently' }); });
    (svc as any).prisma.proofOfDelivery.findUnique = async () => pod;
    assert.strictEqual((await svc.deliver(SURESH, 'o1', body())).collected, 1200);
    pod = null;
    await refuses(() => svc.deliver(SURESH, 'o1', body({ sourceRequestId: undefined })), 409, 'TRIP_INVALID_STATE');
  });

  await check('the POD keeps the position as numbers too, as the driver\'s screen writes it or plain; other text has none', async () => {
    const read = (text: string | null) => Object.values(parseGeo(text)).map(String);
    for (const text of ['8.5241° N, 76.9366° E (±12 m)', '8.5241,76.9366']) assert.deepStrictEqual(read(text), ['8.5241', '76.9366'], text);
    for (const text of [null, 'near the hotel', '95.1° N, 76.9° E (±12 m)']) assert.deepStrictEqual(read(text), [], String(text));
  });

  await check('the same key on another order is refused, and another driver\'s key is not theirs', async () => {
    const svc = driverWith(firstPod, async () => ({ fresh: true }));
    await refuses(() => svc.deliver(SURESH, 'o2', body()), 409, 'REQUEST_ID_REUSED');
    assert.deepStrictEqual(await svc.deliver(person('usr-biju', []), 'o1', body()), { fresh: true });
  });

  await check('the POD stores the key, unique per driver, in a new migration', async () => {
    const source = readFileSync(join(process.cwd(), 'src', 'modules', 'driver', 'driver.service.ts'), 'utf8');
    assert.match(source, /sourceRequestId: dto\.sourceRequestId \?\? null,/);
    const schema = readFileSync(join(process.cwd(), 'prisma', 'schema.prisma'), 'utf8');
    assert.match(schema, /@@unique\(\[driverId, sourceRequestId\]\)/);
    const migration = readFileSync(join(process.cwd(), 'prisma', 'migrations', '20261105000000_init', 'migration.sql'), 'utf8');
    assert.match(migration, /CREATE UNIQUE INDEX "proofs_of_delivery_driverId_sourceRequestId_key"/);
    const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
    await assert.rejects(() => pipe.transform({ receiverName: 'Ravi', sourceRequestId: 'bad id!' }, { type: 'body', metatype: DeliverOrderDto }));
  });

  await check('on the road only the supervisor re-sequences stops; billing may while the trip is at the godown (demo overrides.ts)', async () => {
    const trip = (status: string) => ({ id: 't1', tripNumber: 'TRIP-2026-0001', status, stops: [{ id: 's1', orderId: 'o1' }, { id: 's2', orderId: 'o2' }] });
    let current = trip('OUT_FOR_DELIVERY');
    const written: unknown[] = [];
    const svc = Object.create(DispatchService.prototype) as any;
    svc.core = {
      findCompanyTripOrThrow: async () => current,
      assertTripStatus: () => undefined,
      publish: async () => undefined,
    };
    svc.prisma = { $transaction: async (run: any) => run({ tripStop: { update: async (a: unknown) => written.push(a) }, tripOverrideLog: { create: async () => undefined } }) };
    svc.getTrip = async () => ({ id: 't1' });
    const dto = { stops: [{ orderId: 'o1', priority: 2 }, { orderId: 'o2', priority: 1 }] } as any;
    const actor = { id: ANJALI.id, role: 'BILLING' };
    await refuses(() => (svc as DispatchService).resequence(actor, 't1', 'CTL', dto, canOverride(ANJALI)), 403, 'SUPERVISOR_ONLY', /Only the supervisor can change a trip that is on the road/);
    assert.strictEqual(written.length, 0);
    await (svc as DispatchService).resequence({ id: ARUN.id, role: 'ADMIN' }, 't1', 'CTL', dto, canOverride(ARUN));
    assert.strictEqual(written.length, 2);
    current = trip('LOAD_CHECKED');
    await (svc as DispatchService).resequence(actor, 't1', 'CTL', dto, canOverride(ANJALI));
    assert.strictEqual(written.length, 4);
    assert.strictEqual(canOverride(person('x', [PERMISSIONS.TRIP_OVERRIDE])), true);
    assert.strictEqual(canOverride(ANJALI), false);
  });

  await check('the supervisor\'s wildcard reads any run sheet and takes any payment in both spellings, * and *.*', () => {
    const svc = Object.create(DriverService.prototype) as any;
    const trip = { driverId: SURESH.id, tripNumber: 'TRIP-2026-0001', companyId: 'CTL' };
    const inBooks = (p: RequestUser) => ({ ...p, companies: ['CTL'] }) as RequestUser;
    const collection = [{ mode: 'CASH' }, { mode: 'CHEQUE' }] as any;
    for (const wildcard of ['*', '*.*']) {
      const boss = inBooks(person('usr-arun', [wildcard]));
      assert.doesNotThrow(() => svc.assertMayView(boss, trip), wildcard);
      assert.doesNotThrow(() => svc.assertCollectionPermissions(boss, collection), wildcard);
    }
    assert.doesNotThrow(() => svc.assertMayView(inBooks(person('x', [PERMISSIONS.TRIP_OVERRIDE])), trip));
    assert.throws(() => svc.assertMayView(inBooks(person('usr-rajesh', [PERMISSIONS.DRIVER_RUN_VIEW])), trip), /assigned to another driver/);
    assert.throws(() => svc.assertCollectionPermissions(inBooks(person('x', [PERMISSIONS.CASH_COLLECT])), collection), new RegExp(PERMISSIONS.CHEQUE_PHOTO_UPLOAD));
    assert.throws(() => svc.assertCollectionPermissions(inBooks(person('x', [PERMISSIONS.CHEQUE_PHOTO_UPLOAD])), collection), new RegExp(PERMISSIONS.CASH_COLLECT));
  });

  await check('forcing a duty move needs staff:handover_force (or the wildcard); admin:roles:manage no longer stands in for it', async () => {
    assert.strictEqual(PERMISSIONS.HANDOVER_FORCE, 'staff:handover_force');
    const open = { kind: 'TRIP', tripId: 't1', companyId: 'CTL', fromUserId: SURESH.id, toUserId: 'usr-rajesh' };
    const guard = new DutyMoveGuardService({ findOpenHandover: async () => open } as any);
    const move = { fromUserId: SURESH.id, toUserId: 'usr-rajesh', handoverId: 'h1' };
    for (const forcer of [person('usr-arun', ['*']), person('usr-arun', ['*.*']), person('x', [PERMISSIONS.STAFF_HANDOVER, PERMISSIONS.HANDOVER_FORCE])]) {
      await guard.assertBackedByHandover(forcer, 'TRIP', 't1', 'CTL', move);
    }
    await refuses(() => guard.assertBackedByHandover(person('x', [PERMISSIONS.STAFF_HANDOVER, 'admin:roles:manage']), 'TRIP', 't1', 'CTL', move), 403, 'DUTY_MOVE_REFUSED');
    await guard.assertBackedByHandover(person('usr-rajesh', [PERMISSIONS.STAFF_HANDOVER]), 'TRIP', 't1', 'CTL', move);
    for (const [controller, method] of [[DispatchController, 'moveDriver'], [SecurityController, 'moveClaim']] as const) {
      assert.deepStrictEqual(Reflect.getMetadata(PERMISSIONS_KEY, (controller.prototype as any)[method]), [PERMISSIONS.STAFF_HANDOVER, PERMISSIONS.HANDOVER_FORCE], `${controller.name}.${method}`);
    }
  });

  await check('the godown (inventory:transfer) reads GET /fleet/transfer-vehicles and nothing more of the fleet; no write lets it in', () => {
    const guard = new PermissionsGuard(new Reflector());
    const through = (user: RequestUser, controller: Function, method: string) => {
      const handler = (controller.prototype as any)[method];
      assert.ok(handler, `${controller.name}.${method}`);
      const context = { getHandler: () => handler, getClass: () => controller, switchToHttp: () => ({ getRequest: () => ({ user }) }) } as unknown as ExecutionContext;
      return guard.canActivate(context);
    };
    const MANOJ = person('usr-manoj', [PERMISSIONS.TRANSFER, 'inventory:stock_read']);
    assert.strictEqual(through(MANOJ, FleetController, 'transferVehicles'), true);
    assert.strictEqual(through(MANOJ, FleetController, 'listYards'), true, 'the yard picker already let the godown in');
    for (const [controller, method] of [[FleetController, 'listVehicles'], [FleetController, 'board'], [FleetController, 'relocate'], [FleetController, 'createYard'], [DispatchController, 'fleet']] as const) {
      assert.throws(() => through(MANOJ, controller, method), ForbiddenException, `${controller.name}.${method}`);
    }
    // The supervisor's wildcard in both spellings; the dispatcher does not need it (the assign dialog has GET /dispatch/fleet)
    for (const wildcard of ['*', '*.*']) assert.strictEqual(through(person('usr-arun', [wildcard]), FleetController, 'transferVehicles'), true, wildcard);
    assert.throws(() => through(ANJALI, FleetController, 'transferVehicles'), ForbiddenException);
    // Every write in the service: inventory:transfer is in none of them
    for (const controller of [FleetController, DispatchController, SecurityController, DriverController, DocumentsController]) {
      for (const method of Object.getOwnPropertyNames(controller.prototype)) {
        const handler = (controller.prototype as any)[method];
        const verb = Reflect.getMetadata(METHOD_METADATA, handler);
        if (verb === undefined || verb === RequestMethod.GET) continue;
        assert.ok(!(Reflect.getMetadata(PERMISSIONS_KEY, handler) ?? []).includes(PERMISSIONS.TRANSFER), `${controller.name}.${method} lets inventory:transfer write`);
      }
    }
  });

  await check('the transfer vehicle list answers only the form\'s fields, reads no odometer or payload, and says what a busy vehicle is on', async () => {
    let asked: any;
    const svc = Object.create(FleetService.prototype) as any;
    svc.prisma = {
      vehicle: {
        findMany: async (args: any) => {
          asked = args;
          return [
            { id: 'v1', regNumber: 'KL-01-AB-1234', model: 'Tata Ace', status: 'AVAILABLE', currentYardId: 'y1', currentYard: { name: 'Chackai Yard' }, trips: [], transfers: [] },
            { id: 'v2', regNumber: 'KL-01-CD-5678', model: 'Eicher Pro', status: 'ON_TRIP', currentYardId: null, currentYard: null, trips: [{ tripNumber: 'TRIP-2026-0007' }], transfers: [] },
            { id: 'v3', regNumber: 'KL-01-EF-9012', model: 'Bolero Pickup', status: 'AVAILABLE', currentYardId: 'y2', currentYard: { name: 'Pettah Depot' }, trips: [], transfers: [{ challanNo: 'DC-2026-0003' }] },
          ];
        },
      },
    };
    const { vehicles } = await svc.transferVehicles();
    assert.deepStrictEqual(Object.keys(asked.select).sort(), ['currentYard', 'currentYardId', 'id', 'model', 'regNumber', 'status', 'transfers', 'trips']);
    assert.ok(asked.take > 0, 'bounded');
    assert.deepStrictEqual(asked.select.trips.select, { tripNumber: true });
    assert.deepStrictEqual(asked.select.transfers.select, { challanNo: true });
    assert.deepStrictEqual(asked.select.transfers.where, { status: 'IN_TRANSIT' });
    assert.deepStrictEqual(vehicles, [
      { id: 'v1', regNumber: 'KL-01-AB-1234', model: 'Tata Ace', status: 'AVAILABLE', currentYardId: 'y1', yardName: 'Chackai Yard', onTrip: null, onTransfer: null },
      { id: 'v2', regNumber: 'KL-01-CD-5678', model: 'Eicher Pro', status: 'ON_TRIP', currentYardId: null, yardName: null, onTrip: 'TRIP-2026-0007', onTransfer: null },
      { id: 'v3', regNumber: 'KL-01-EF-9012', model: 'Bolero Pickup', status: 'AVAILABLE', currentYardId: 'y2', yardName: 'Pettah Depot', onTrip: null, onTransfer: 'DC-2026-0003' },
    ]);
  });

  // --- Data access (AGENT.md §3.3, §3.9)

  await check('vehicle locations is one UNION ALL ordered at, source, id, paged by keyset; no source is read whole', () => {
    const source = readFileSync(join(process.cwd(), 'src', 'modules', 'fleet', 'fleet.service.ts'), 'utf8');
    assert.match(source, /UNION ALL/);
    assert.match(source, /ORDER BY at DESC, source DESC, id DESC/);
    assert.match(source, /\(x\.\$\{atCol\}, \$\{source\}::text, x\.id\) < \(\$\{afterAt\}::timestamptz, \$\{after\.source\}::text, \$\{after\.id\}::uuid\)/);
    assert.match(source, /take: MAX_YARDS/);
    assert.doesNotMatch(source, /rows\.slice\(query\.skip, reach\)/);
  });

  await check('the trip list refuses page with cursor and pages by keyset on createdAt', async () => {
    const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true });
    await refuses(() => pipe.transform({ page: '2', cursor: 'abc' }, { type: 'query', metatype: ListTripsQueryDto }), 400, 'CURSOR_WITH_PAGE');
    const source = readFileSync(join(process.cwd(), 'src', 'modules', 'dispatch', 'dispatch.service.ts'), 'utf8');
    assert.match(source, /boundedList\(\s+query,\s+\{ sortBy: query\.sortBy, sortOrder: query\.sortOrder, date: true \}/);
    // A sort with no index of its own is refused, not answered by a scan
    await refuses(() => pipe.transform({ sortBy: 'status' }, { type: 'query', metatype: ListTripsQueryDto }), 400, 'Bad Request');
    // Nor a page further in than 1,000 rows: the cursor goes there
    const svc = Object.create(DispatchService.prototype) as any;
    const deep = (await pipe.transform({ page: '42', limit: '25' }, { type: 'query', metatype: ListTripsQueryDto })) as ListTripsQueryDto;
    await refuses(() => (svc as DispatchService).listTrips('CTL', deep), 400, 'USE_CURSOR');
  });

  await check('the bounded list: a filter of one value is never dropped, whatever the caller left out of its where', async () => {
    const asked: any[] = [];
    const run = (cursor?: string) =>
      boundedList(
        { page: 1, limit: 1, skip: 0, cursor },
        { sortBy: 'at', sortOrder: 'desc', date: true },
        { companyId: 'CTL' } as any,
        async (args) => (asked.push(args), cursor ? [] : [{ id: 'a', at: new Date() }, { id: 'b', at: new Date() }]),
        async (args) => (asked.push(args), 7),
        { each: [{ status: 'OPEN' }] as any[], keys: async () => assert.fail('one value is read as a plain filter') },
      );
    const answer = await run();
    assert.deepStrictEqual(answer.rows.map((r) => r.id), ['a']);
    assert.deepStrictEqual(asked.map((a) => a.where), Array(2).fill({ AND: [{ companyId: 'CTL' }, { status: 'OPEN' }] }), 'the rows and the count');
    asked.length = 0;
    await run(answer.nextCursor!);
    assert.ok(asked.length > 0);
    for (const a of asked) assert.deepStrictEqual(a.where.AND[0], { AND: [{ companyId: 'CTL' }, { status: 'OPEN' }] });
    // And every filter of several values this service gives as branches is in the list's own where as well
    for (const [file, filter] of [['dispatch/dispatch.service.ts', 'status: { in: query.status as TripStatus[] }'], ['fleet/fleet.service.ts', 'eventType: { in: query.eventType as VehicleEventType[] }']]) {
      assert.ok(readFileSync(join(process.cwd(), 'src', 'modules', ...file.split('/')), 'utf8').includes(filter), filter);
    }
  });

  await check('a cursor that is not one of ours is 400 INVALID_CURSOR on every list, never 500: a bad date, a bad number, another sort, rubbish', async () => {
    const none = new Proxy({}, { get: (_t, name) => (name === 'findUnique' ? async () => ({ id: 'v1', trips: [], transfers: [] }) : async () => []) });
    const empty: any = new Proxy({ $queryRaw: async () => [] }, { get: (t: any, name: string) => t[name] ?? none });
    const core = new TripCoreService(empty, {} as any);
    const staff = { namesOf: async () => new Map() } as any;
    const orders = Object.assign(Object.create(OrderReaderService.prototype), { pool: { query: async () => ({ rows: [] }) } });
    const dispatch = Object.assign(Object.create(DispatchService.prototype), { prisma: empty, core, staff, orders }) as DispatchService;
    const driver = Object.assign(Object.create(DriverService.prototype), { prisma: empty, core }) as DriverService;
    const fleet = new FleetService(empty, core, staff);
    const vehicles = new VehicleService(empty, core, staff);
    const security = new SecurityService(empty, core, {} as any, staff);
    const staging = { sortBy: 'createdAt', sortOrder: 'asc' };
    const lists: [string, 'asc' | 'desc', (q: any) => Promise<unknown>][] = [
      ['createdAt', 'desc', (q) => dispatch.listTrips('CTL', { ...q, sortBy: 'createdAt', sortOrder: 'desc' })],
      ['createdAt', 'asc', (q) => dispatch.getStaging('CTL', { ...q, ...staging })],
      ['createdAt', 'asc', (q) => dispatch.getCounterPickups('CTL', { ...q, ...staging })],
      ['createdAt', 'desc', (q) => dispatch.overrideOptions('CTL', q)],
      ['createdAt', 'desc', (q) => driver.myTrips({ ...SURESH, companies: ['CTL'] } as RequestUser, q)],
      ['at', 'desc', (q) => fleet.vehicleHistory('v1', { ...q, sortOrder: 'desc' })],
      ['at', 'desc', (q) => fleet.vehicleLocations('v1', q)],
      ['startedAt', 'desc', (q) => vehicles.maintenanceHistory('v1', q)],
      ['loading', 'asc', (q) => security.loadingTrips('CTL', q)],
    ];
    const values: (string | number)[] = ['not a date', '', 17, JSON.stringify(['2026-02-31']), '2026-13-01T00:00:00.000Z', JSON.stringify(['not a date']), JSON.stringify(['x', 'y']), JSON.stringify([0, '2026-02-31', 'x']), JSON.stringify([1, 2, 3, 4]), JSON.stringify({}), '[', JSON.stringify([null])];
    for (const [sort, order, run] of lists) {
      for (const value of values) await refuses(() => run({ page: 1, limit: 25, skip: 0, cursor: encodeCursor({ value, id: 'TRIP:x' }, sort, order) }), 400, 'INVALID_CURSOR');
      await refuses(() => run({ page: 1, limit: 25, skip: 0, cursor: encodeCursor({ value: '2026-11-24T00:00:00.000Z', id: 'TRIP:x' }, 'another', order) }), 400, 'INVALID_CURSOR');
      await refuses(() => run({ page: 1, limit: 25, skip: 0, cursor: 'bm90IGpzb24' }), 400, 'INVALID_CURSOR');
      await refuses(() => run({ page: 42, limit: 25, skip: 1025 }), 400, 'USE_CURSOR');
    }
    await refuses(() => dispatch.overrideOptions('CTL', { page: 1, limit: 25, skip: 0, addableCursor: encodeCursor({ value: 'x', id: 'o' }, 'createdAt', 'asc') } as any), 400, 'INVALID_CURSOR');
  });

  await check('the assign dialog and the load check read bounded: capped lists and two counts', () => {
    const dispatch = readFileSync(join(process.cwd(), 'src', 'modules', 'dispatch', 'dispatch.service.ts'), 'utf8');
    assert.match(dispatch, /openTripsSql\(FLEET_LIMIT \+ 1\)/);
    assert.match(dispatch, /transfersInTransitSql\(FLEET_LIMIT \+ 1\)/);
    // The predicates of the partial indexes are written out: they must be the open statuses, and the bay's
    const open = readFileSync(join(process.cwd(), 'src', 'modules', 'trips', 'open-trips.ts'), 'utf8');
    const init = readFileSync(join(process.cwd(), 'prisma', 'migrations', '20261105000000_init', 'migration.sql'), 'utf8');
    const views = readFileSync(join(process.cwd(), 'prisma', 'sql', 'contract-views.sql'), 'utf8');
    const literals = (statuses: string[]) => `status IN (${statuses.map((s) => `'${s}'`).join(', ')})`;
    for (const text of [open, init, views]) assert.ok(text.includes(literals(ACTIVE_TRIP_STATUSES)));
    for (const text of [open, init]) assert.ok(text.includes(literals(PRE_RELEASE_STATUSES)));
    const security = readFileSync(join(process.cwd(), 'src', 'modules', 'security', 'security.service.ts'), 'utf8');
    assert.match(security, /tripStopLine\.count\(\{ where: \{ stopId: stop\.id, loaded: true \} \}\)/);
  });

  await check('the reader role is granted every contract view, and nothing else', () => {
    const sql = readFileSync(join(process.cwd(), 'prisma', 'sql', 'contract-views.sql'), 'utf8').replace(/--.*$/gm, '');
    const views = [...sql.matchAll(/CREATE (?:OR REPLACE )?(?:MATERIALIZED )?VIEW\s+(\w+)/gi)].map((m) => m[1]);
    const granted = [...sql.matchAll(/GRANT\s+SELECT\s+ON\s+([^;]+?)\s+TO\s+choice_logistics_reader\s*;/gi)].flatMap((m) => m[1].split(',').map((v) => v.trim()));
    assert.ok(views.length >= 10, 'the views are found');
    assert.deepStrictEqual([...new Set(views)].filter((v) => !granted.includes(v)), [], 'a view with no GRANT: its consumers would be refused');
    assert.deepStrictEqual([...new Set(granted)].filter((v) => !views.includes(v)), [], 'a grant on something that is not a contract view');
    assert.ok(!/GRANT\s+(?:ALL|INSERT|UPDATE|DELETE|TRUNCATE)/i.test(sql), 'it only reads');
    // Every role the file grants to is the reader
    assert.deepStrictEqual([...new Set([...sql.matchAll(/GRANT[^;]+?\bTO\s+(\w+)\s*;/gi)].map((m) => m[1]))], ['choice_logistics_reader']);
    // An open trip has every column of any trip, so a reader joins the two with UNION ALL
    const columns = (view: string) => [...new RegExp(`VIEW ${view} AS([\\s\\S]*?)FROM`).exec(sql)![1].matchAll(/AS (\w+)/g)].map((m) => m[1]).sort();
    assert.deepStrictEqual(columns('v_open_trips'), columns('v_crew_trips'));
  });

  await check('one migration, init, with the trip keyset, driver, vehicle and activity feed indexes and the vehicle master tables', () => {
    const folders = readdirSync(join(process.cwd(), 'prisma', 'migrations')).filter((name) => name !== 'migration_lock.toml');
    assert.deepStrictEqual(folders, ['20261105000000_init']);
    const sql = readFileSync(join(process.cwd(), 'prisma', 'migrations', '20261105000000_init', 'migration.sql'), 'utf8');
    for (const index of ['delivery_trips_companyId_createdAt_id_idx', 'delivery_trips_companyId_status_createdAt_id_idx', 'delivery_trips_companyId_driverId_createdAt_id_idx', 'delivery_trips_companyId_vehicleId_createdAt_id_idx', 'delivery_trips_driverId_createdAt_id_idx', 'delivery_trips_vehicleId_startedAt_id_idx', 'delivery_trips_open_idx', 'delivery_trips_loading_idx', 'vehicle_transfers_vehicleId_dispatchedAt_id_idx', 'vehicle_transfers_open_idx', 'vehicle_history_vehicleId_at_id_idx', 'vehicle_history_vehicleId_eventType_at_id_idx', 'vehicle_maintenance_vehicleId_startedAt_id_idx', 'trip_audit_logs_at_id_idx', 'vehicles_active_regNumber_idx', 'vehicle_documents_vehicleId_kind_validUntil_id_idx']) {
      assert.match(sql, new RegExp(`CREATE INDEX "${index}"`));
    }
    assert.match(sql, /CREATE TABLE "vehicle_documents"/);
    assert.match(sql, /CREATE TABLE "vehicle_maintenance"/);
  });

  // --- Dispatch answers: remove-stop, the override dialogs, the documents on a trip's stops

  await check('remove-stop answers the order number and the invoice number of the stop it took off the trip (null if never invoiced)', async () => {
    const stop: any = {
      id: 's1',
      tripId: 't1',
      orderId: 'o1',
      orderNo: 'ORD-2026-0042',
      invoiceNo: 'CW-10171/26-27',
      priority: 2,
      status: 'PENDING',
      einvoice: { irn: 'a'.repeat(64) },
      ewayBill: { ewbNo: '391000000001' },
      trip: { tripNumber: 'TRIP-2026-0007', companyId: 'CTL', status: 'OUT_FOR_DELIVERY', vehicle: { regNumber: 'KL-01-AB-1234' } },
    };
    const svc = Object.create(DispatchService.prototype) as any;
    svc.core = {
      requireReason: (r: string) => r.trim(),
      findLiveStop: async () => stop,
      assertStopInCompany: () => undefined,
      moveStopFrom: async () => undefined,
      audit: async () => undefined,
      publish: async () => undefined,
    };
    svc.staff = { namesOf: async () => new Map([[ARUN.id, 'Arun']]) };
    svc.prisma = { $transaction: async (run: any) => run({ tripStop: { update: async () => undefined }, tripOverrideLog: { create: async () => undefined } }) };
    const remove = () => (svc as DispatchService).removeStop({ id: ARUN.id, role: 'ADMIN' }, 'o1', 'CTL', { reason: ' Shop closed ' });
    assert.deepStrictEqual(await remove(), {
      orderId: 'o1',
      orderNo: 'ORD-2026-0042',
      invoiceNo: 'CW-10171/26-27',
      tripId: 't1',
      status: 'RETURNED_TO_DEPOT',
      message: 'ORD-2026-0042 removed from TRIP-2026-0007; goods return to depot with their invoice.',
    });
    stop.invoiceNo = null;
    assert.strictEqual((await remove()).invoiceNo, null);
  });

  await check('override-options trips carry the driver\'s and collector\'s names, count only the stops still on the trip, and both lists page with the usual meta', async () => {
    const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true });
    const query = (value: object) => pipe.transform(value, { type: 'query', metatype: OverrideOptionsQueryDto }) as Promise<OverrideOptionsQueryDto>;
    const trip = (id: string, status: string, driverId: string, collectorId: string | null, live: number) => ({
      id,
      tripNumber: `TRIP-2026-00${id.slice(1)}`,
      companyId: 'CTL',
      status,
      vehicleId: 'v1',
      vehicle: { regNumber: 'KL-01-AB-1234' },
      driverId,
      routeName: 'Pettah',
      collectorId,
      live,
      loadCheckedAt: null,
      releasedAt: null,
      startedAt: null,
      closedAt: null,
      createdAt: new Date('2026-11-19T04:30:00.000Z'),
    });
    const trips = [trip('t11', 'OUT_FOR_DELIVERY', 'usr-suresh', 'usr-meera', 3), trip('t12', 'LOADING', 'usr-gone', null, 1)];
    const asked: { text: string; values: unknown[] }[] = [];
    let counted: any;
    const paged: unknown[][] = [];
    const svc = Object.create(DispatchService.prototype) as any;
    svc.prisma = {
      // The page's keys, or its count (open-trips.ts)
      $queryRaw: async (sql: Prisma.Sql) => (asked.push({ text: sql.sql, values: sql.values }), sql.sql.includes('COUNT(*)') ? [{ n: 27 }] : trips.map((t) => ({ id: t.id, createdAt: t.createdAt }))),
      deliveryTrip: { findMany: async () => trips },
      tripStop: { findMany: async () => [], groupBy: async (args: any) => ((counted = args), trips.map((t) => ({ tripId: t.id, _count: { _all: t.live } }))) },
    };
    svc.core = new TripCoreService(svc.prisma, {} as any);
    const order = {
      orderId: 'o9', orderNo: 'ORD-2026-0099', invoiceNo: null, customerId: 'cust-002', customerName: 'Lulu Hypermarket', status: 'VERIFIED', priority: 'STANDARD',
      paymentMode: 'CASH', grandTotal: new Prisma.Decimal(1500), amountReceived: new Prisma.Decimal(0), wantedBy: null, lineCount: 2, createdAt: new Date('2026-11-18T05:00:00.000Z'),
    };
    svc.orders = { pageOrders: async (...args: unknown[]) => { paged.push(args); return [order]; }, countOrders: async () => 41 };
    let named: unknown[] = [];
    svc.staff = { namesOf: async (ids: unknown[]) => { named = ids; return new Map([['usr-suresh', 'Suresh Kumar'], ['usr-meera', 'Meera']]); } };

    const out = await (svc as DispatchService).overrideOptions('CTL', await query({ page: '2', limit: '10', addablePage: '3', addableLimit: '5' }));
    assert.deepStrictEqual(counted.where, { tripId: { in: ['t11', 't12'] }, status: { in: LIVE_STOP_STATUSES } });
    assert.deepStrictEqual(LIVE_STOP_STATUSES, ['PENDING', 'RECHECK', 'DELIVERED'], 'removed, moved and returned stops are not counted');
    // Page 2 of 10: 10 skipped, one more than the page read
    assert.deepStrictEqual(asked[0].values.slice(-2), [11, 10]);
    assert.deepStrictEqual(paged[0].slice(4), [null, 6, 10], 'the addable orders page on their own');
    assert.deepStrictEqual(named, ['usr-suresh', 'usr-meera', 'usr-gone', null]);
    assert.deepStrictEqual(
      out.items.map((t) => [t.tripNumber, t.driverId, t.driverName, t.collectorName, t.stopCount, t.onRoad, t.goesThroughGate]),
      [
        ['TRIP-2026-0011', 'usr-suresh', 'Suresh Kumar', 'Meera', 3, true, false],
        ['TRIP-2026-0012', 'usr-gone', null, null, 1, false, true],
      ],
    );
    // A page that shows the end needs no count: the rows before it and its own
    assert.deepStrictEqual(out.pagination, { totalItems: 12, totalPages: 2, totalCapped: false, currentPage: 2, limit: 10, hasNextPage: false, hasPrevPage: true });
    assert.deepStrictEqual(out.addablePagination, { totalItems: 11, totalPages: 3, totalCapped: false, currentPage: 3, limit: 5, hasNextPage: false, hasPrevPage: true });
    assert.strictEqual(out.addableTotal, 11);
    assert.deepStrictEqual(out.addable.map((o) => [o.orderNo, o.collectable]), [['ORD-2026-0099', 1500]]);

    // Without the addable keys the orders read as before: page 1, as many as the trips' limit
    const plain = await (svc as DispatchService).overrideOptions('CTL', await query({ page: '1', limit: '100' }));
    assert.deepStrictEqual(paged[1].slice(4), [null, 101, 0]);
    assert.deepStrictEqual(plain.pagination, { totalItems: 2, totalPages: 1, totalCapped: false, currentPage: 1, limit: 100, hasNextPage: false, hasPrevPage: false });
    assert.deepStrictEqual(plain.addablePagination, { totalItems: 1, totalPages: 1, totalCapped: false, currentPage: 1, limit: 100, hasNextPage: false, hasPrevPage: false });
    assert.strictEqual(plain.addableTotal, 1);
    // A first page with more after it counts, no further than 1,000
    const one = await (svc as DispatchService).overrideOptions('CTL', await query({ page: '1', limit: '1' }));
    assert.deepStrictEqual([one.pagination.totalItems, one.addableTotal], [27, 1]);
    // Each list has its own cursor
    await assert.rejects(() => query({ addablePage: '2', addableCursor: 'abc' }), (err: any) => err.getResponse().error === 'CURSOR_WITH_PAGE');
    await assert.rejects(() => query({ page: '2', cursor: 'abc' }), (err: any) => err.getResponse().error === 'CURSOR_WITH_PAGE');
    for (const bad of [{ addableLimit: '101' }, { addablePage: '0' }, { addableLimit: 'all' }, { limit: '101' }, { status: 'LOADING' }]) {
      await assert.rejects(() => query(bad), HttpException, JSON.stringify(bad));
    }
  });

  await check('every stopCount on screen counts only the stops still on the trip, by one rule: trip list, override-options, the driver\'s trips, the fleet board; nothing else reads that count', async () => {
    const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true });
    const asked: any[] = [];
    const svc = Object.create(DispatchService.prototype) as any;
    // The stops of the trips shown, and nothing else, by one rule (TripCoreService.liveStopCounts)
    const LIVE: Record<string, number> = { t21: 2, t23: 3, t24: 4 };
    const counting = { tripStop: { groupBy: async (args: any) => (asked.push(args), (args.where.tripId.in as string[]).filter((id) => LIVE[id]).map((id) => ({ tripId: id, _count: { _all: LIVE[id] } }))) } };
    svc.core = new TripCoreService(counting as any, {} as any);
    const row = (id: string) => ({
      id, tripNumber: `TRIP-2026-00${id.slice(1)}`, companyId: 'CTL', status: 'OUT_FOR_DELIVERY', vehicleId: 'v1', vehicle: { regNumber: 'KL-01-AB-1234' }, driverId: 'usr-suresh', routeName: 'Pettah',
      collectorId: null, loadCheckedAt: null, releasedAt: null, startedAt: null, closedAt: null, createdAt: new Date('2026-11-19T04:30:00.000Z'),
    });
    svc.prisma = {
      deliveryTrip: { findMany: async () => [row('t21'), row('t22')], count: async () => 2 },
      $queryRaw: async (sql: Prisma.Sql) => (sql.sql.includes('COUNT(*)') ? [{ n: 1 }] : [{ id: 't21', createdAt: new Date() }]),
      tripStop: { findMany: async () => [] },
    };
    svc.staff = { namesOf: async () => new Map([['usr-suresh', 'Suresh Kumar']]) };
    svc.orders = { pageOrders: async () => [], countOrders: async () => 0 };
    const list = await (svc as DispatchService).listTrips('CTL', (await pipe.transform({ status: 'OUT_FOR_DELIVERY' }, { type: 'query', metatype: ListTripsQueryDto })) as ListTripsQueryDto);
    const rule = (ids: string[]) => ({ tripId: { in: ids }, status: { in: ['PENDING', 'RECHECK', 'DELIVERED'] } });
    assert.deepStrictEqual(asked[0].where, rule(['t21', 't22']));
    assert.deepStrictEqual(list.items.map((t) => [t.tripNumber, t.stopCount, t.driverName]), [['TRIP-2026-0021', 2, 'Suresh Kumar'], ['TRIP-2026-0022', 0, 'Suresh Kumar']]);
    await (svc as DispatchService).overrideOptions('CTL', (await pipe.transform({}, { type: 'query', metatype: OverrideOptionsQueryDto })) as OverrideOptionsQueryDto);
    assert.deepStrictEqual(asked[1].where, rule(['t21']), 'one rule, one definition');

    // GET /driver/trips: the driver's own trips
    const driver = Object.create(DriverService.prototype) as any;
    driver.core = svc.core;
    driver.prisma = { deliveryTrip: { findMany: async () => [{ ...row('t23'), status: 'STAGED' }], count: async () => 1 } };
    const mine = await (driver as DriverService).myTrips({ ...SURESH, companies: ['CTL'] } as RequestUser, (await pipe.transform({}, { type: 'query', metatype: MyTripsQueryDto })) as MyTripsQueryDto);
    assert.deepStrictEqual(asked[2].where, rule(['t23']), 'GET /driver/trips');
    assert.deepStrictEqual(mine.items.map((t) => [t.tripNumber, t.stopCount, t.canStart]), [['TRIP-2026-0023', 3, true]]);

    // GET /fleet/board (and the vehicle in GET /fleet/vehicles/:id/locations, through the same include): each vehicle's activeTrip
    const fleetAsked: any[] = [];
    const fleet = Object.create(FleetService.prototype) as any;
    const vehicle = {
      id: 'v1', regNumber: 'KL-01-AB-1234', model: 'Tata Ace', status: 'ON_TRIP', currentOdometer: new Prisma.Decimal(100), currentYardId: 'y1', currentYard: { id: 'y1', name: 'Chackai Yard' },
      trips: [{ id: 't24', tripNumber: 'TRIP-2026-0024', status: 'OUT_FOR_DELIVERY', driverId: 'usr-suresh', routeName: 'Pettah', takenFromYard: { name: 'Chackai Yard' }, yardMismatch: false }],
      transfers: [],
    };
    fleet.prisma = {
      vehicle: { findMany: async (args: any) => { fleetAsked.push(args); return [vehicle]; }, count: async () => 1 },
      yard: { findMany: async () => [{ id: 'y1', name: 'Chackai Yard' }] },
      // The journeys from another yard, counted in SQL on their partial indexes (0.2.0 step 5-15)
      $queryRaw: async () => [{ n: 0 }],
    };
    fleet.core = svc.core;
    fleet.staff = { namesOf: async () => new Map([['usr-suresh', 'Suresh Kumar']]) };
    const board = await (fleet as FleetService).board((await pipe.transform({}, { type: 'query', metatype: ListVehiclesQueryDto })) as ListVehiclesQueryDto);
    assert.strictEqual(fleetAsked.length, 2, 'the whole board and its page');
    assert.deepStrictEqual(asked[3].where, rule(['t24']), 'GET /fleet/board, each trip once');
    assert.match(readFileSync(join(process.cwd(), 'src', 'modules', 'fleet', 'fleet.service.ts'), 'utf8'), /this\.core\.liveStopCounts\(vehicle\.trips\.map\(\(t\) => t\.id\)\)/, 'GET /fleet/vehicles/:id/locations');
    assert.deepStrictEqual([board.items[0].activeTrip?.stopCount, board.onRoad[0].activeTrip?.stopCount], [4, 4]);
    assert.doesNotMatch(readFileSync(join(process.cwd(), 'src', 'modules', 'fleet', 'fleet.service.ts'), 'utf8'), /select: \{ stops: true \}/);
    assert.doesNotMatch(readFileSync(join(process.cwd(), 'src', 'modules', 'driver', 'driver.service.ts'), 'utf8'), /select: \{ stops: true \}/);

    // The stopCount figures are only shown: no close, release, cancel or progress rule reads a stop count from Prisma's _count
    for (const file of ['dispatch/dispatch.service.ts', 'driver/driver.service.ts', 'fleet/fleet.service.ts', 'security/security.service.ts', 'trips/trip-core.service.ts']) {
      const source = readFileSync(join(process.cwd(), 'src', 'modules', ...file.split('/')), 'utf8');
      assert.doesNotMatch(source, /_count\.stops\s*(?:[<>=!]=?|===?)/, file);
      assert.doesNotMatch(source, /stopCount\s*(?:[<>=!]=?|===?)/, file);
    }
  });

  await check('trip detail stops carry the IRN and e-Way Bill number: the stop\'s own, else the order\'s for the same invoice; never another invoice\'s; null when neither has one', async () => {
    const stops = [
      { orderId: 'o1', invoiceNo: 'CW-1', invoicedAt: '2026-11-20T05:00:00.000Z', irn: 'IRN-STOP', ewbNo: 'EWB-STOP', papersMissing: [] as Paper[] },
      { orderId: 'o2', invoiceNo: 'CW-2', invoicedAt: '2026-11-20T05:00:00.000Z', irn: null, ewbNo: null, papersMissing: ['IRN', 'EWAY_BILL'] as Paper[] },
      { orderId: 'o3', invoiceNo: 'CW-3', invoicedAt: '2026-11-20T05:00:00.000Z', irn: null, ewbNo: null, papersMissing: ['IRN'] as Paper[] },
      { orderId: 'o4', invoiceNo: null, invoicedAt: null, irn: null, ewbNo: null, papersMissing: ['INVOICE'] as Paper[] },
      { orderId: 'o5', invoiceNo: 'CW-5', invoicedAt: '2026-11-20T05:00:00.000Z', irn: 'IRN-5', ewbNo: null, papersMissing: [] as Paper[] },
    ];
    let asked: string[] = [];
    const svc = Object.create(DispatchService.prototype) as any;
    svc.orders = {
      documentsOf: async (ids: string[]) => {
        asked = ids;
        return new Map([
          ['o2', { invoiceNo: 'CW-2', irn: 'IRN-LATE', ewbNo: 'EWB-LATE' }],
          ['o3', { invoiceNo: 'CW-9', irn: 'IRN-OTHER', ewbNo: 'EWB-OTHER' }],
          ['o5', { invoiceNo: 'CW-5', irn: 'IRN-5', ewbNo: null }],
        ]);
      },
    };
    const out = await (svc as DispatchService).withDocuments(stops);
    assert.deepStrictEqual(asked, ['o2', 'o3', 'o5'], 'only invoiced stops missing a number are looked up');
    assert.deepStrictEqual(out.map((s) => [s.orderId, s.irn, s.ewbNo]), [
      ['o1', 'IRN-STOP', 'EWB-STOP'],
      ['o2', 'IRN-LATE', 'EWB-LATE'],
      ['o3', null, null],
      ['o4', null, null],
      ['o5', 'IRN-5', null],
    ]);
    assert.deepStrictEqual(out.map((s) => s.papersMissing), [[], [], ['IRN'], ['INVOICE'], []]);
    asked = [];
    await (svc as DispatchService).withDocuments([stops[0], stops[3]]);
    assert.deepStrictEqual(asked, [], 'nothing missing, nothing read');

    // GET /dispatch/trips/:id: the stops with their documents, and the names as before
    svc.core = { findCompanyTripOrThrow: async () => ({}), toTripView: () => ({ tripId: 't1', driverId: 'usr-suresh', collectorId: null, securityId: null, loadCheckedBy: null, releasedBy: null, stops }) };
    svc.staff = { namesOf: async () => new Map([['usr-suresh', 'Suresh Kumar']]) };
    // The compliance reader off (COMPLIANCE_READ_DATABASE_URL unset): the e-Way Bill need reads null and nothing else changes
    svc.complianceView = { enabled: false };
    const view = await (svc as DispatchService).getTrip('t1', 'CTL');
    assert.strictEqual(view.driverName, 'Suresh Kumar');
    assert.deepStrictEqual(view.stops.map((s) => s.irn), ['IRN-STOP', 'IRN-LATE', null, null, 'IRN-5']);
    assert.ok(view.stops.every((s) => s.ewayBillNeeded === null && s.ewayStatus === null));

    // The reader: v_dispatch_orders by id, an empty number reads as null, and an outage reads as nothing known
    const reader = Object.create(OrderReaderService.prototype) as any;
    reader.pool = {
      query: async (sql: string, params: unknown[]) => {
        assert.match(sql, /einvoice->>'irn' AS irn, eway_bill->>'ewbNo' AS ewb_no\s+FROM v_dispatch_orders WHERE order_id = ANY\(\$1::uuid\[\]\) LIMIT \$2/);
        assert.deepStrictEqual(params, [['o1', 'o2'], 2]);
        return { rows: [{ order_id: 'o1', invoice_no: 'CW-1', irn: 'IRN', ewb_no: '' }] };
      },
    };
    const documents = await (reader as OrderReaderService).documentsOf(['o1', 'o2', 'o1']);
    assert.deepStrictEqual([...documents], [['o1', { invoiceNo: 'CW-1', irn: 'IRN', ewbNo: null }]]);
    reader.pool = { query: async () => { throw new Error('connection refused'); } };
    assert.strictEqual((await withLogs(() => (reader as OrderReaderService).documentsOf(['o1']))).size, 0);
  });

  await check('the load check: a trip\'s lines keep one order, and before the release each says its godown; an outage says none', async () => {
    assert.deepStrictEqual(TRIP_DETAIL_INCLUDE.stops.include.lines.orderBy, [{ sku: 'asc' }, { orderLineId: 'asc' }], 'two lines of one item never swap places');
    const reader = Object.create(OrderReaderService.prototype) as any;
    let reads = 0;
    reader.pool = {
      query: async (sql: string, params: unknown[]) => {
        reads += 1;
        assert.match(sql, /SELECT line_id, godown_id FROM v_dispatch_order_lines WHERE order_id = ANY\(\$1::uuid\[\]\) LIMIT \d+/);
        assert.deepStrictEqual(params, [['o1']]);
        return { rows: [{ line_id: 'l1', godown_id: 'main' }, { line_id: 'l2', godown_id: 'wm' }] };
      },
    };
    reader.documentsOf = async () => new Map();
    const svc = Object.create(DispatchService.prototype) as any;
    svc.orders = reader;
    svc.staff = { namesOf: async () => new Map() };
    svc.complianceView = { enabled: false };
    const godownsAt = async (status: string) => {
      const lines = ['l1', 'l2', 'l3'].map((lineId) => ({ lineId, sku: 'S1' }));
      const stops = [{ orderId: 'o1', invoiceNo: null, invoicedAt: null, irn: null, ewbNo: null, papersMissing: [], lines }];
      svc.core = { findCompanyTripOrThrow: async () => ({}), toTripView: () => ({ tripId: 't1', status, driverId: 'd', collectorId: null, securityId: null, loadCheckedBy: null, releasedBy: null, stops }) };
      return (await (svc as DispatchService).getTrip('t1', 'CTL')).stops[0].lines.map((l: any) => l.godownId);
    };
    assert.deepStrictEqual(await godownsAt('LOADING'), ['main', 'wm', null]);
    assert.deepStrictEqual(await godownsAt('LOAD_CHECKED'), ['main', 'wm', null]);
    reads = 0;
    assert.deepStrictEqual(await godownsAt('STAGED'), [undefined, undefined, undefined]);
    assert.strictEqual(reads, 0, 'after the release nothing is read');
    reader.pool = { query: async () => { throw new Error('connection refused'); } };
    assert.deepStrictEqual(await withLogs(() => godownsAt('LOADING')), [null, null, null], 'the load check opens all the same');
  });

  await check('trip papers (D-N6): start and delivery wait for the invoice, the IRN and the e-Way Bill, read what came since from the order, and a cancelled or refused one is not there', async () => {
    const D = (v: number) => new Prisma.Decimal(v);
    const held = new Map<string, any>();
    let down = false;
    const papers = new StopPapersService({
      papersOf: async () => {
        if (down) throw new ServiceUnavailableException({ error: 'DOWNSTREAM_UNAVAILABLE', message: 'down' });
        return held;
      },
    } as any);
    const stop = (over: Record<string, unknown> = {}) => ({ id: 's1', tripId: 't1', orderId: 'o1', orderNo: 'ORD-1', status: 'PENDING', invoiceNo: 'CW-1', einvoice: { status: 'PENDING_RETRY' }, ewayBill: { id: 'ewb-1', status: 'PENDING_RETRY', vehicleNo: 'KL01AB1234' }, collectable: D(0), ...over });
    const missing = async (over?: Record<string, unknown>) => (await papers.check([stop(over) as any]))[0].missing;
    // No number yet (0.2.0 step 4-2: Tally gives it after the release): the IRN and e-Way Bill wait with it; the order's number counts
    assert.deepStrictEqual(await missing({ invoiceNo: null }), ['INVOICE', 'IRN', 'EWAY_BILL']);
    held.set('o1', { invoiceNo: 'CW-1', einvoice: null, ewayBill: null });
    assert.deepStrictEqual(await missing({ invoiceNo: null }), ['IRN', 'EWAY_BILL'], 'the number came to the order');
    held.clear();
    assert.deepStrictEqual(await missing(), ['IRN', 'EWAY_BILL']);
    assert.deepStrictEqual(await missing({ einvoice: null, ewayBill: null }), [], 'an unregistered buyer, within the limit');
    held.set('o1', { invoiceNo: 'CW-9', einvoice: { irn: 'I' }, ewayBill: { ewbNo: 'E' } });
    assert.deepStrictEqual(await missing(), ['IRN', 'EWAY_BILL'], 'another invoice of the order');
    held.set('o1', { invoiceNo: 'CW-1', einvoice: { irn: 'I', cancelledAt: '2026-11-25T04:00:00.000Z' }, ewayBill: { ewbNo: 'E' } });
    assert.deepStrictEqual(await missing({ einvoice: { irn: 'I' } }), ['IRN'], 'cancelled since the release');
    const late = { invoiceNo: 'CW-1', einvoice: { irn: 'I', ackNo: '1' }, ewayBill: { ewbNo: 'E', status: 'ACTIVE' } };
    held.set('o1', late);
    assert.deepStrictEqual(await missing({ einvoice: { status: 'CANCELLED' } }), ['IRN'], 'cancelled before this release');
    assert.deepStrictEqual(await missing(), []);
    // The order book down: a stop that holds its own papers goes, one that waits is 503, never a guess
    down = true;
    assert.deepStrictEqual(await missing({ einvoice: { irn: 'I' }, ewayBill: null }), []);
    await assert.rejects(missing(), (e: any) => e.getStatus() === 503);
    down = false;

    // Start: refused with the stops named and nothing written; then it goes, and the late numbers are kept on the stop
    const updates: any[] = [];
    const vehicle = { id: 'v1', regNumber: 'KL-01-AB-1234', currentOdometer: D(100), currentYardId: 'y1' };
    const trip: any = { id: 't1', tripNumber: 'TRIP-1', companyId: 'CTL', driverId: SURESH.id, status: 'STAGED', vehicle, stops: [stop()] };
    const tx = { vehicle: { update: async () => undefined }, tripStop: { updateMany: async (a: any) => void updates.push(a) } };
    const svc = Object.assign(Object.create(DriverService.prototype), {
      papers,
      core: {
        findTripOrThrow: async () => trip, moveStatus: async () => undefined, recordVehicleEvent: async () => undefined, audit: async () => undefined, publish: async () => undefined,
        findLiveStop: async () => ({ ...stop(), trip: { ...trip, status: 'OUT_FOR_DELIVERY' } }), assertTripStatus: () => undefined,
      },
      prisma: { yard: { findFirst: async () => ({ id: 'y1', name: 'Yard' }), findUnique: async () => ({ name: 'Yard' }) }, proofOfDelivery: { findUnique: async () => null }, $transaction: async (run: any) => run(tx) },
      media: { isImageReference: () => true },
    }) as DriverService;
    const suresh = { ...SURESH, companies: ['CTL'] } as RequestUser;
    const start = () => svc.startTrip(suresh, 't1', { startOdometer: 100, takenFromYardId: 'y1' } as any);
    held.clear();
    await assert.rejects(start(), (e: any) => {
      assert.deepStrictEqual([e.getStatus(), e.getResponse().error, e.getResponse().details], [409, 'PAPERS_PENDING', { stops: [{ orderId: 'o1', orderNo: 'ORD-1', invoiceNo: 'CW-1', missing: ['IRN', 'EWAY_BILL'] }] }]);
      return true;
    });
    await assert.rejects(svc.deliver(suresh, 'o1', body()), (e: any) => e.getResponse().error === 'PAPERS_PENDING');
    assert.strictEqual(updates.length, 0);
    held.set('o1', late);
    assert.strictEqual((await start()).status, 'OUT_FOR_DELIVERY');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(updates[0].data)), { einvoice: { irn: 'I', ackNo: '1' }, ewayBill: { id: 'ewb-1', vehicleNo: 'KL01AB1234', ewbNo: 'E', status: 'ACTIVE' } });
    trip.status = 'OUT_FOR_DELIVERY';
    held.clear();
    await assert.rejects(start(), (e: any) => e.getResponse().error === 'TRIP_INVALID_STATE', 'a replayed start reads as before');

    // A released trip whose one stop can never get its paper: that stop may go back to the depot; a stop with its papers may not
    let current: any = stop({ einvoice: { status: 'DEAD_LETTER' }, ewayBill: null });
    const dispatch = Object.assign(Object.create(DispatchService.prototype), { papers, core: { findLiveStop: async () => ({ ...current, trip: { status: 'STAGED' } }), assertStopInCompany: () => undefined } }) as any;
    assert.strictEqual((await dispatch.undeliveredStop('o1', 'CTL', true)).orderNo, 'ORD-1');
    await assert.rejects(dispatch.undeliveredStop('o1', 'CTL'), (e: any) => e.getResponse().error === 'NOT_ON_ROAD');
    current = stop({ einvoice: { irn: 'I' }, ewayBill: null });
    await assert.rejects(dispatch.undeliveredStop('o1', 'CTL', true), (e: any) => e.getResponse().error === 'NOT_ON_ROAD');
  });

  await check('a stop holds its invoice\'s money: freight inside the rounding, COD collects it, a returned order keeps its freight once, and the release takes compliance\'s figures', async () => {
    const D = (v: number | string) => new Prisma.Decimal(v);
    const order = (over: Record<string, unknown> = {}) => ({ orderId: 'o1', orderNo: 'ORD-1', companyId: 'CTL', customerId: 'c1', status: 'VERIFIED', deliveryRequired: true, invoiceNo: null, paymentMode: 'CASH', grandTotal: D(1860), roundOff: D('0.30'), extraCharges: D(0), amountReceived: D(0), placeOfSupply: '32', isInterState: false, ...over });
    let current: any = order();
    const assembler = new StopAssemblerService({ findOrders: async () => new Map([['o1', current]]), findLines: async () => [] } as any, { findContacts: async () => new Map() } as any, { findLiveStop: async () => null } as any);
    const money = async (extraCharges?: number) => {
      const [{ data }] = await assembler.assemble('CTL', [{ orderId: 'o1', priority: 1, extraCharges }]);
      return [data.grandTotal, data.extraCharges, data.collectable].map(Number);
    };
    assert.deepStrictEqual(await money(), [1860, 0, 1860]);
    // 1859.70 + 100.40 with its GST at 18% (9.04 + 9.04, D2-52) = 1978.18: the invoice is 1978, and grandTotal keeps the freight's GST
    assert.deepStrictEqual(await money(100.4), [1877.6, 100.4, 1978]);
    current = order({ paymentMode: 'CREDIT' });
    assert.deepStrictEqual(await money(100.4), [1877.6, 100.4, 0]);
    // Returned to the depot: its total has the freight already, whatever the new trip's form says
    current = order({ status: 'RETURNED_TO_DEPOT', invoiceNo: 'CW-1', invoicedAt: new Date('2026-11-20T05:00:00.000Z'), grandTotal: D(1978), extraCharges: D('100.40'), roundOff: D('-0.18') });
    assert.deepStrictEqual(await money(50), [1877.6, 100.4, 1978]);
    // A Ship to (0.2.0 D2-52, D8): the run sheet's address is the Ship to's, and the customer's own distance does not apply (null)
    const contacts = new Map([['c1', { address: '1 Ledger Street', distanceKm: 18, phone: null, gstin: null, stateCode: '32' }]]);
    const withShip = new StopAssemblerService({ findOrders: async () => new Map([['o1', order({ shipTo: 'Lake View Kitchen, 4 Lake Road, Kollam 691001' })]]), findLines: async () => [] } as any, { findContacts: async () => contacts } as any, { findLiveStop: async () => null } as any);
    const [{ data: shipped }] = await withShip.assemble('CTL', [{ orderId: 'o1', priority: 1 }]);
    assert.deepStrictEqual([shipped.customerAddress, shipped.distanceKm], ['Lake View Kitchen, 4 Lake Road, Kollam 691001', null]);
    const plain = new StopAssemblerService({ findOrders: async () => new Map([['o1', order()]]), findLines: async () => [] } as any, { findContacts: async () => contacts } as any, { findLiveStop: async () => null } as any);
    const [{ data: own }] = await plain.assemble('CTL', [{ orderId: 'o1', priority: 1 }]);
    assert.deepStrictEqual([own.customerAddress, own.distanceKm], ['1 Ledger Street', 18]);
    // Inter-state: 1859.70 + 100.40 with IGST 18.07 = 1978.17, so 1978 too
    current = order({ isInterState: true });
    assert.deepStrictEqual(await money(100.4), [1877.6, 100.4, 1978]);

    // The release: checked whole first, then minted with the order's total as it stands; compliance's answer is what the stop keeps
    const calls: any[] = [];
    let expired = false;
    const docs = { invoiceNo: 'CW-1', einvoice: null, ewayBill: null, einvoiceStatus: 'PENDING_RETRY', ewayBillStatus: 'NOT_APPLICABLE', ewayBillId: null, ewayBillVehicleNo: null, freight: 100.4, otherCharges: 0, roundOff: -0.18, invoiceValue: 1978 };
    const minting = new InvoiceMintingService({
      generateDocuments: async (_t: string, b: any) => (calls.push(b), docs),
      releaseCheck: async (_t: string, _c: string, ids: string[]) => {
        if (expired) throw new ConflictException({ error: 'BATCH_EXPIRED', message: 'x' });
        calls.push(ids);
        return { ready: true };
      },
    } as any);
    const row = { id: 's1', orderId: 'o1', orderNo: 'ORD-1', status: 'PENDING', invoiceNo: null, customerId: 'c1', customerGstin: '32AAJFO9812K1ZZ', priority: 1, paymentMode: 'CASH', grandTotal: D(1700), extraCharges: D('100.40'), collectable: D('1800.40'), isInterState: false, einvoice: null, ewayBill: null };
    const trip = { id: 't1', tripNumber: 'TRIP-1', companyId: 'CTL', driverId: 'd', status: 'LOAD_CHECKED', vehicle: { regNumber: 'KL-01-AB-1234' }, stops: [row] };
    const saved: any[] = [];
    const events: any[] = [];
    current = order();
    const svc = Object.assign(Object.create(DispatchService.prototype), {
      assembler,
      minting,
      staff: { namesOf: async () => new Map() },
      core: { findCompanyTripOrThrow: async () => trip, findTripOrThrow: async () => ({ ...trip, stops: [{ ...row, ...saved[0] }] }), moveStatus: async () => undefined, audit: async () => undefined, publish: async (_x: any, _t: string, _k: string, p: any) => void events.push(p) },
      prisma: { deliveryTrip: { updateMany: async () => ({ count: 1 }) }, $transaction: async (run: any) => run({ tripStop: { update: async ({ data }: any) => void saved.push(data) } }) },
    }) as DispatchService;
    const release = () => withLogs(() => svc.releaseTrip({ id: 'u', role: 'B' }, 'tok', 't1', 'CTL'));
    await release();
    assert.deepStrictEqual(calls[0], ['o1'], 'checked before the first number');
    assert.deepStrictEqual([calls[1].otherCharges, calls[1].totalValue], [100.4, 1978], 'the order as it stands, not as it was assigned');
    // A stop with no distance sends null, never 0 as if it were real (0.2.0 D2-52, D6); a known one as it is
    assert.strictEqual(calls[1].distanceKm, null);
    await minting.mintForStop('tok', 'CTL', { ...row, distanceKm: D('42.50') } as any, { regNumber: 'KL-01-AB-1234' } as any);
    assert.strictEqual(calls[calls.length - 1].distanceKm, 42.5);
    // Part B follows the goods (move-stop, add-stop): compliance's tallyAlter of the bill comes back with it (0.2.0 piece 13a)
    const partB = new InvoiceMintingService({ updateEwayVehicle: async () => ({ vehicleNo: 'KL01CD5678', tallyAlter: 'REQUESTED' }) } as any);
    const kept = await partB.keepDocuments('tok', 'CTL', { ...row, invoiceNo: 'CW-1', ewayBill: { id: 'e1', ewbNo: 'EWB-1', vehicleNo: 'KL01AB1234', status: 'ACTIVE' } } as any, { regNumber: 'KL-01-CD-5678' } as any);
    assert.deepStrictEqual(kept.partB, { from: 'KL01AB1234', to: 'KL01CD5678', tallyAlter: 'REQUESTED' });
    const same = await partB.keepDocuments('tok', 'CTL', { ...row, invoiceNo: 'CW-1', ewayBill: { id: 'e1', vehicleNo: 'KL01CD5678', status: 'ACTIVE' } } as any, { regNumber: 'KL-01-CD-5678' } as any);
    assert.strictEqual(same.partB, null, 'the same vehicle asks compliance nothing');
    assert.deepStrictEqual([saved[0].grandTotal, saved[0].extraCharges, saved[0].collectable].map(Number), [1877.6, 100.4, 1978]);
    assert.deepStrictEqual(saved[0].einvoice, { status: 'PENDING_RETRY' });
    assert.deepStrictEqual([events[0].orders[0].grandTotal, events[0].orders[0].extraCharges, events[0].orders[0].einvoice], [1978, 100.4, null], 'a document still waited for is not sent as one');
    // Refused whole: expired stock on one order, and nothing is minted
    calls.length = 0;
    expired = true;
    await assert.rejects(release(), (e: any) => e.getResponse().error === 'BATCH_EXPIRED');
    assert.strictEqual(calls.length, 0);
  });

  await check('5-11b: an expired e-Way Bill on an invoiced stop is refused in plain words (409 EWAY_BILL_EXPIRED_ON_STOP): Extend inside the window, Revoke past it; each stop named with its bill; never "the trip has started"', async () => {
    const bill = (orderId: string, canExtend: boolean) => ({ orderId, docNo: `CW-000${orderId.slice(-1)}/26-27`, ewayBillId: `ewb-${orderId}`, ewbNo: `36100000000${orderId.slice(-1)}`, status: 'EXPIRED', validUpto: '2026-12-07T18:29:00.000Z', extendableUntil: '2026-12-08T02:29:00.000Z', canExtend });
    const stops = [{ id: 's1', orderId: 'o1', orderNo: 'ORD-1' }, { id: 's2', orderId: 'o2', orderNo: 'ORD-2' }, { id: 's3', orderId: 'o3', orderNo: 'ORD-3' }];
    assert.strictEqual(expiredEwayRefusal(stops, []), null, 'nothing expired, nothing refused');
    const r = expiredEwayRefusal(stops, [bill('o1', true), bill('o3', false)])!;
    assert.strictEqual(r.error, 'EWAY_BILL_EXPIRED_ON_STOP');
    assert.deepStrictEqual(r.details.stops.map((s) => [s.stopId, s.orderId, s.ewayBillId, s.canExtend]), [['s1', 'o1', 'ewb-o1', true], ['s3', 'o3', 'ewb-o3', false]]);
    assert.strictEqual(r.details.stops[0].validUpto, '2026-12-07T18:29:00.000Z');
    assert.strictEqual(r.details.stops[0].extendableUntil, '2026-12-08T02:29:00.000Z');
    assert.ok(r.message.startsWith('Release held, no new invoice was made.'), r.message);
    assert.ok(r.message.includes('ORD-1: its e-Way Bill 361000000001 (invoice CW-0001/26-27) expired on 07 Dec 2026, 11:59 pm; it can be extended until 08 Dec 2026, 7:59 am. Extend it, or take the order off this trip.'), r.message);
    assert.ok(r.message.includes('ORD-3: its e-Way Bill 361000000003 (invoice CW-0003/26-27) expired on 07 Dec 2026, 11:59 pm and can no longer be extended (the window closed on 08 Dec 2026, 7:59 am). Revoke the order from this trip'), r.message);
    assert.ok(!r.message.includes('ORD-2'));
    for (const by of ['release', 'add', 'move'] as const) {
      const said = expiredEwayRefusal(stops, [bill('o1', true), bill('o3', false)], by)!.message;
      assert.ok(!/started|on the road/i.test(said), said);
    }
    assert.ok(expiredEwayRefusal(stops, [bill('o1', true)], 'move')!.message.startsWith('Not moved, Part B unchanged.'));
    assert.ok(expiredEwayRefusal(stops, [bill('o3', false)], 'add')!.message.includes('a new e-Way Bill cannot be made for the same invoice'));

    // assertReleasable: one call for every stop, invoiced or not; an older compliance without ewayBillsExpired passes
    const asked: string[][] = [];
    let answer: any = { ready: true, ewayBillsExpired: [bill('o3', false)] };
    const minting = new InvoiceMintingService({ releaseCheck: async (_t: string, _c: string, ids: string[]) => (asked.push(ids), answer) } as any);
    await assert.rejects(minting.assertReleasable('tok', 'CTL', stops), (e: any) => e.getStatus() === 409 && e.getResponse().details.stops[0].stopId === 's3');
    assert.deepStrictEqual(asked, [['o1', 'o2', 'o3']]);
    answer = { ready: true };
    await minting.assertReleasable('tok', 'CTL', stops);
    await minting.assertReleasable('tok', 'CTL', []);
    assert.strictEqual(asked.length, 2, 'no stops, no call');

    // An order event meeting a trip that is releasing, or one released under it, is tried again (an outage to parking), never parked as
    // a refusal: a revoke during a release reaches its stop once the release has settled
    for (const code of ['TRIP_RELEASING', 'TRIP_INVALID_STATE']) {
      const settled = settlingAsOutage(new ConflictException({ error: code, message: 'x' }));
      assert.ok(isTransient(settled) && !isRefusal(settled), code);
    }
    const other = new ConflictException({ error: 'ORDER_ALREADY_ON_TRIP', message: 'x' });
    assert.strictEqual(settlingAsOutage(other), other, 'a real refusal stays one');
    assert.ok(isRefusal(settlingAsOutage(other)));

    // Invoiced by a release of this trip that did not finish: younger than its stop, and the trip still at the gate
    const made = new Date('2026-12-08T04:00:00.000Z');
    assert.strictEqual(invoicedByEarlierAttempt({ invoicedAt: new Date('2026-12-08T05:00:00.000Z'), createdAt: made }, 'LOAD_CHECKED'), true);
    assert.strictEqual(invoicedByEarlierAttempt({ invoicedAt: new Date('2026-12-08T05:00:00.000Z'), createdAt: made }, 'LOADING'), true);
    assert.strictEqual(invoicedByEarlierAttempt({ invoicedAt: new Date('2026-12-01T05:00:00.000Z'), createdAt: made }, 'LOAD_CHECKED'), false, 'returned to the depot with its invoice');
    assert.strictEqual(invoicedByEarlierAttempt({ invoicedAt: new Date('2026-12-08T05:00:00.000Z'), createdAt: made }, 'STAGED'), false, 'released');
    assert.strictEqual(invoicedByEarlierAttempt({ invoicedAt: null, createdAt: made }, 'LOAD_CHECKED'), false);
  });

  await check('the e-Way Bill need on trip stops: by the book\'s threshold before the invoice, by compliance\'s standing invoice after; null with the reader off, unreachable or holding nothing', async () => {
    // Off: COMPLIANCE_READ_DATABASE_URL unset (or blank) starts the service with one line saying so, and the flag reads null
    for (const unset of [undefined, '  ']) {
      const lines: string[] = [];
      const off = await withLogs(() => new ComplianceReaderService({ get: (key: string, fallback?: string) => (key === 'COMPLIANCE_READ_DATABASE_URL' ? unset : fallback) } as any, {} as any), lines);
      assert.strictEqual(off.enabled, false);
      assert.deepStrictEqual(lines, ['COMPLIANCE_READ_DATABASE_URL is not set: the e-Way Bill need on trip stops is off (ewayBillNeeded and ewayStatus read null)']);
      assert.strictEqual(await off.ewayThreshold('CTL'), null);
      assert.strictEqual((await off.liveDocuments('CTL', ['o1'])).size, 0);
      await off.onModuleDestroy();
    }
    const on = await withLogs(() => new ComplianceReaderService({ get: (key: string, fallback?: string) => (key === 'COMPLIANCE_READ_DATABASE_URL' ? 'postgresql://choice_compliance_reader:x@localhost:5432/choice_compliance_db' : fallback) } as any, {} as any));
    assert.strictEqual(on.enabled, true, 'a pool is made, and connects only when read');
    await on.onModuleDestroy();

    // On: the threshold from the settings snapshot (0.2.0 D2-47), the standing invoices from v_live_order_documents
    const queries: Array<[string, unknown[]]> = [];
    let threshold: Array<{ eway_threshold: string }> = [{ eway_threshold: '50000.00' }];
    const reader = Object.create(ComplianceReaderService.prototype) as any;
    reader.snapshot = {
      current: async () => {
        if (threshold.length === 0) throw new Error('503 SETTINGS_UNAVAILABLE');
        return { version: 1, settings: { ewayThreshold: threshold[0].eway_threshold } };
      },
    };
    reader.pool = {
      query: async (sql: string, params: unknown[]) => {
        queries.push([sql.replace(/\s+/g, ' ').trim(), params]);
        if (sql.includes('v_system_settings')) return { rows: threshold };
        return {
          rows: [
            { order_id: 'o3', doc_no: 'CW-3', einvoice_status: 'GENERATED', eway_status: 'ACTIVE' },
            { order_id: 'o4', doc_no: 'CW-4', einvoice_status: 'NOT_APPLICABLE', eway_status: null },
            { order_id: 'o5', doc_no: 'CW-9', einvoice_status: 'GENERATED', eway_status: 'ACTIVE' },
          ],
        };
      },
    };
    const svc = Object.create(DispatchService.prototype) as any;
    svc.complianceView = reader;
    const stops = [
      { orderId: 'o1', invoiceNo: null, invoicedAt: null, grandTotal: 49900, extraCharges: 100.5 },
      { orderId: 'o2', invoiceNo: null, invoicedAt: null, grandTotal: 49900, extraCharges: 100 },
      { orderId: 'o3', invoiceNo: 'CW-3', invoicedAt: '2026-11-20T05:00:00.000Z', grandTotal: 70000, extraCharges: 0 },
      { orderId: 'o4', invoiceNo: 'CW-4', invoicedAt: '2026-11-20T05:00:00.000Z', grandTotal: 1200, extraCharges: 0 },
      { orderId: 'o5', invoiceNo: 'CW-5', invoicedAt: '2026-11-20T05:00:00.000Z', grandTotal: 80000, extraCharges: 0 },
      { orderId: 'o6', invoiceNo: 'CW-6', invoicedAt: '2026-11-20T05:00:00.000Z', grandTotal: 90000, extraCharges: 0 },
    ];
    const need = async () => (await (svc as DispatchService).withEwayBill('CTL', stops)).map((s) => [s.orderId, s.ewayBillNeeded, s.ewayStatus]);
    assert.deepStrictEqual(await need(), [
      ['o1', true, null], // above the threshold with its freight, not yet invoiced
      ['o2', false, null], // at the threshold is not above it
      ['o3', true, 'ACTIVE'],
      ['o4', false, null], // invoiced, no e-Way Bill row
      ['o5', null, null], // the order's standing invoice is another number
      ['o6', null, null], // no standing invoice (cancelled) or not known to compliance
    ]);
    assert.deepStrictEqual(queries, [
      ['SELECT order_id, doc_no, einvoice_status, eway_status, eway_bill_id, eway_valid_upto, eway_extendable_until FROM v_live_order_documents WHERE company_id = $1 AND order_id = ANY($2::uuid[]) LIMIT $3', ['CTL', ['o3', 'o4', 'o5', 'o6'], 4]],
    ]);
    // The snapshot refused (none, or past 12 hours): not yet invoiced reads null; a stop already invoiced still reads its invoice
    threshold = [];
    assert.deepStrictEqual((await need()).slice(0, 3), [['o1', null, null], ['o2', null, null], ['o3', true, 'ACTIVE']]);
    // Only invoiced stops: the threshold is not read
    queries.length = 0;
    await (svc as DispatchService).withEwayBill('CTL', stops.slice(2, 4));
    assert.deepStrictEqual(queries.map(([sql]) => sql.includes('v_live_order_documents')), [true]);
    // 5-11b: an issued bill carries its id, validity and extend window; EXPIRED, or ACTIVE past validUpto, reads expired
    const hour = 3_600_000;
    const past = new Date(Date.now() - 2 * hour);
    const ahead = new Date(Date.now() + 2 * hour);
    const bill = (order_id: string, eway_status: string, valid: Date) => ({ order_id, doc_no: `CW-${order_id}`, einvoice_status: 'GENERATED', eway_status, eway_bill_id: `ewb-${order_id}`, eway_valid_upto: valid, eway_extendable_until: new Date(valid.getTime() + 8 * hour) });
    reader.pool = { query: async () => ({ rows: [bill('x1', 'EXPIRED', past), bill('x2', 'ACTIVE', past), bill('x3', 'ACTIVE', ahead), bill('x4', 'CANCELLED', past)] }) };
    const invoiced = (orderId: string) => ({ orderId, invoiceNo: `CW-${orderId}`, invoicedAt: '2026-12-08T05:00:00.000Z', grandTotal: 70000, extraCharges: 0 });
    const states = await (svc as DispatchService).withEwayBill('CTL', ['x1', 'x2', 'x3', 'x4'].map(invoiced));
    assert.deepStrictEqual(states.map((s) => [s.orderId, s.ewayStatus, s.ewayExpired, s.ewayBillId]), [
      ['x1', 'EXPIRED', true, 'ewb-x1'],
      ['x2', 'ACTIVE', true, 'ewb-x2'], // the sweep has not run yet
      ['x3', 'ACTIVE', false, 'ewb-x3'],
      ['x4', 'CANCELLED', false, 'ewb-x4'], // cancelled is not expired: it never moves
    ]);
    assert.strictEqual(states[0].ewayValidUpto, past.toISOString());
    assert.strictEqual(states[0].ewayExtendableUntil, new Date(past.getTime() + 8 * hour).toISOString());

    // Unreachable, and the snapshot refused: every stop reads null, and the trip still answers
    threshold = [];
    reader.pool = { query: async () => { throw new Error('connection refused'); } };
    assert.ok((await withLogs(need)).every(([, needed, status]) => needed === null && status === null));

    // GET /dispatch/trips/:id carries both on each stop, beside the IRN and e-Way Bill number
    threshold = [{ eway_threshold: '0' }];
    reader.pool = { query: async () => ({ rows: [{ order_id: 'o3', doc_no: 'CW-3', einvoice_status: 'GENERATED', eway_status: 'PART_A' }] }) };
    svc.orders = { documentsOf: async () => new Map() };
    svc.staff = { namesOf: async () => new Map() };
    const tripStops = [
      { orderId: 'o1', invoiceNo: null, invoicedAt: null, grandTotal: 10, extraCharges: 0, irn: null, ewbNo: null, papersMissing: [] },
      { orderId: 'o3', invoiceNo: 'CW-3', invoicedAt: '2026-11-20T05:00:00.000Z', grandTotal: 70000, extraCharges: 0, irn: 'IRN-3', ewbNo: 'EWB-3', papersMissing: [] },
    ];
    svc.core = { findCompanyTripOrThrow: async () => ({}), toTripView: () => ({ tripId: 't1', companyId: 'CTL', driverId: 'usr-suresh', collectorId: null, securityId: null, loadCheckedBy: null, releasedBy: null, stops: tripStops }) };
    const view = await (svc as DispatchService).getTrip('t1', 'CTL');
    assert.deepStrictEqual(view.stops.map((s) => [s.orderId, s.irn, s.ewbNo, s.ewayBillNeeded, s.ewayStatus]), [
      ['o1', null, null, true, null],
      ['o3', 'IRN-3', 'EWB-3', true, 'PART_A'],
    ]);

    // The variable is a reader URL like the others: production refuses its sample password, and .env.example names it
    const env = readFileSync(join(process.cwd(), '.env.example'), 'utf8');
    assert.match(env, /^COMPLIANCE_READ_DATABASE_URL="postgresql:\/\/choice_compliance_reader:change-me-compliance-reader@localhost:5432\/choice_compliance_db"\r?$/m);
    assert.match(readFileSync(join(process.cwd(), 'src', 'common', 'utils', 'required-secrets.util.ts'), 'utf8'), /name\.endsWith\('_READ_DATABASE_URL'\) && SAMPLE_VALUE\.test/);
  });

  await check('trip events carry the trip\'s driver: assigned, released, started, stop added and stop moved; a driver handover publishes trip_driver_changed with the live stops\' orders', async () => {
    assert.strictEqual(KAFKA_EVENTS.TRIP_DRIVER_CHANGED, 'choice.logistics.trip_driver_changed');
    const events: Array<{ type: string; key: string; payload: any }> = [];
    const publish = async (_tx: unknown, type: string, key: string, payload: any) => void events.push({ type, key, payload });
    const audit = async () => undefined;
    const vehicle = { id: 'v1', regNumber: 'KL-01-AB-1234' };
    const svc = Object.create(DispatchService.prototype) as any;
    svc.staff = { namesOf: async () => new Map() };

    // Assigned and released: the trip's driver at that moment
    svc.core = { publish };
    const stopRow = { orderId: 'o1', orderNo: 'ORD-1', customerId: 'c1', invoiceNo: 'CW-1', grandTotal: new Prisma.Decimal(100), extraCharges: new Prisma.Decimal(0), isInterState: false, priority: 1, paymentMode: 'CASH', einvoice: null, ewayBill: null };
    await svc.publishAssigned({}, { id: 't1', tripNumber: 'TRIP-2026-0001', driverId: 'usr-suresh', vehicle, stops: [stopRow] }, ['o1'], ANJALI.id);
    await svc.publishReleased({}, { id: 't1', tripNumber: 'TRIP-2026-0001', driverId: 'usr-suresh', vehicle }, [stopRow], ANJALI.id, new Date(), new Set());
    assert.deepStrictEqual(events.map((e) => [e.type, e.payload.driverId]), [[KAFKA_EVENTS.TRIP_ASSIGNED, 'usr-suresh'], [KAFKA_EVENTS.TRIP_RELEASED, 'usr-suresh']]);

    // Stop moved: the driver of the trip it moved to; the payload otherwise as before
    events.length = 0;
    const onRoad = { id: 's1', tripId: 't1', orderId: 'o1', orderNo: 'ORD-1', status: 'PENDING', priority: 1, lines: [], einvoice: null, ewayBill: null, extraCharges: new Prisma.Decimal(0), trip: { tripNumber: 'TRIP-2026-0001', companyId: 'CTL', status: 'OUT_FOR_DELIVERY', vehicle } };
    const target = { id: 't2', tripNumber: 'TRIP-2026-0002', companyId: 'CTL', status: 'LOADING', driverId: 'usr-rajesh', stops: [], vehicle: { id: 'v2', regNumber: 'KL-01-CD-5678' } };
    svc.core = { publish, audit, requireReason: (r: string) => r, findLiveStop: async () => onRoad, assertStopInCompany: () => undefined, findCompanyTripOrThrow: async () => target, moveStopFrom: async () => undefined, holdNotReleasing: async () => undefined, assertRoomForStop: async () => undefined };
    const tx = { tripStop: { update: async () => undefined, findUnique: async () => null, create: async () => undefined }, tripOverrideLog: { create: async () => undefined } };
    svc.prisma = { $transaction: async (run: any) => run(tx) };
    const moved = await (svc as DispatchService).moveStop({ id: ARUN.id, role: 'ADMIN' }, 'token', 'o1', 'CTL', { toTripId: 't2', reason: 'Closer route' });
    assert.strictEqual(moved.ewayBillTallyAlter, null, 'a trip at the gate moves Part B at its release');
    assert.deepStrictEqual(events.map((e) => [e.type, e.key]), [[KAFKA_EVENTS.STOP_MOVED, 't1']]);
    assert.deepStrictEqual(Object.keys(events[0].payload), ['orderId', 'fromTripId', 'toTripId', 'toTripNumber', 'toTripStatus', 'priority', 'reason', 'by', 'driverId']);
    assert.strictEqual(events[0].payload.driverId, 'usr-rajesh');

    // Stop added on the road: released on that trip (trip_released) and stop_added, both with its driver
    events.length = 0;
    const trip = { id: 't3', tripNumber: 'TRIP-2026-0003', companyId: 'CTL', status: 'OUT_FOR_DELIVERY', driverId: 'usr-biju', stops: [], vehicle };
    svc.core = { publish, audit, requireReason: (r: string) => r, findCompanyTripOrThrow: async () => trip, assertRoomForStop: async () => undefined };
    const data = { orderId: 'o7', orderNo: 'ORD-7', customerId: 'c7', customerName: 'Lulu', invoiceNo: null, extraCharges: new Prisma.Decimal(0), grandTotal: new Prisma.Decimal(500), lines: { create: [] } };
    svc.assembler = { assemble: async () => [{ data, order: { grandTotal: new Prisma.Decimal(500) } }] };
    svc.minting = { mintForStop: async () => ({ stopId: '', orderId: 'o7', invoiceNo: 'CW-7', irn: null, ewbNo: null, einvoice: null, ewayBill: null, invoice: null, reused: false, partB: null }) };
    const created = { ...stopRow, id: 's7', orderId: 'o7', orderNo: 'ORD-7', customerName: 'Lulu', invoiceNo: 'CW-7', status: 'PENDING' };
    svc.prisma = { $transaction: async (run: any) => run({ tripStop: { deleteMany: async () => undefined, create: async () => created }, tripOverrideLog: { create: async () => undefined } }) };
    const added = await (svc as DispatchService).addStop({ id: ARUN.id, role: 'ADMIN' }, 'token', 't3', 'CTL', { orderId: 'o7', reason: 'Urgent' });
    assert.strictEqual(added.ewayBillTallyAlter, null, 'no Part B moved: nothing waits for Tally');
    assert.deepStrictEqual(events.map((e) => [e.type, e.payload.driverId]), [[KAFKA_EVENTS.TRIP_RELEASED, 'usr-biju'], [KAFKA_EVENTS.STOP_ADDED, 'usr-biju']]);
    assert.deepStrictEqual(Object.keys(events[1].payload), ['tripId', 'tripNumber', 'tripStatus', 'orderId', 'priority', 'reason', 'by', 'driverId']);

    // Started: the trip's driver (assertDriver has made sure the caller is that driver)
    const driverSource = readFileSync(join(process.cwd(), 'src', 'modules', 'driver', 'driver.service.ts'), 'utf8');
    assert.match(driverSource, /KAFKA_EVENTS\.TRIP_STARTED, trip\.id, \{[^}]*driverId: trip\.driverId,/);

    // The driver handover, the one path that changes a trip's driver: trip_duty_moved as before, then trip_driver_changed
    events.length = 0;
    let stopQuery: any;
    let current: any = { id: 't4', tripNumber: 'TRIP-2026-0004', companyId: 'CTL', status: 'STAGED', driverId: 'usr-suresh', stops: [] };
    svc.core = { publish, findCompanyTripOrThrow: async () => current, assertTripStatus: () => undefined, assertFree: async () => undefined };
    svc.dutyMoves = { assertBackedByHandover: async () => undefined };
    svc.prisma = {
      $transaction: async (run: any) =>
        run({
          deliveryTrip: { updateMany: async () => ({ count: 1 }) },
          tripStop: { findMany: async (args: any) => { stopQuery = args; return [{ orderId: 'o1' }, { orderId: 'o2' }]; } },
        }),
    };
    const move = { fromUserId: 'usr-suresh', toUserId: 'usr-rajesh', handoverId: 'h1' };
    assert.deepStrictEqual(await (svc as DispatchService).moveDriver(person('usr-rajesh', [PERMISSIONS.STAFF_HANDOVER]), 't4', 'CTL', move), { tripId: 't4', tripNumber: 'TRIP-2026-0004', driverId: 'usr-rajesh' });
    assert.deepStrictEqual(events.map((e) => [e.type, e.key]), [[KAFKA_EVENTS.TRIP_DUTY_MOVED, 't4'], [KAFKA_EVENTS.TRIP_DRIVER_CHANGED, 't4']]);
    assert.deepStrictEqual(events[0].payload, { tripId: 't4', duty: 'TRIP', fromUserId: 'usr-suresh', toUserId: 'usr-rajesh', handoverId: 'h1', by: 'usr-rajesh' });
    assert.deepStrictEqual(events[1].payload, { tripId: 't4', driverId: 'usr-rajesh', orderIds: ['o1', 'o2'] });
    assert.deepStrictEqual(stopQuery.where, { tripId: 't4', status: { in: LIVE_STOP_STATUSES } });
    // A retry after the move changes nothing and announces nothing
    events.length = 0;
    current = { ...current, driverId: 'usr-rajesh' };
    await (svc as DispatchService).moveDriver(person('usr-rajesh', [PERMISSIONS.STAFF_HANDOVER]), 't4', 'CTL', move);
    assert.strictEqual(events.length, 0);
    // No other code writes a trip's driver: creating the trip sets it, and moveDriver's update is the only change after
    const writers: string[] = [];
    for (const dir of ['dispatch', 'driver', 'fleet', 'security', 'trips', 'documents']) {
      for (const file of readdirSync(join(process.cwd(), 'src', 'modules', dir)).filter((f) => f.endsWith('.ts'))) {
        const source = readFileSync(join(process.cwd(), 'src', 'modules', dir, file), 'utf8');
        for (const call of source.match(/deliveryTrip\.(?:update|updateMany|upsert)\(\{[\s\S]*?\}\)/g) ?? []) {
          if (/data: \{[^}]*driverId/.test(call)) writers.push(`${dir}/${file}`);
        }
        assert.doesNotMatch(source, /moveStatus\([^;]*driverId/, `${dir}/${file}`);
        assert.doesNotMatch(source, /UPDATE\s+"?delivery_trips"?/i, `${dir}/${file}`);
      }
    }
    assert.deepStrictEqual(writers, ['dispatch/dispatch.service.ts']);
  });

  // --- Release identity and deployment scripts

  await check('the version is APP_VERSION, which the image build sets from the tag; dev without it; Swagger shows the same and the health routes none', () => {
    const file = require.resolve('../src/common/constants/service.constant');
    const versionWith = (value: string | undefined): string => {
      const before = process.env.APP_VERSION;
      if (value === undefined) delete process.env.APP_VERSION;
      else process.env.APP_VERSION = value;
      delete require.cache[file];
      try {
        return require(file).SERVICE_METADATA.version;
      } finally {
        if (before === undefined) delete process.env.APP_VERSION;
        else process.env.APP_VERSION = before;
        delete require.cache[file];
      }
    };
    assert.strictEqual(versionWith(' 0.0.4 '), '0.0.4');
    assert.strictEqual(versionWith(undefined), 'dev');
    assert.strictEqual(versionWith('  '), 'dev');
    const read = (...parts: string[]) => readFileSync(join(process.cwd(), ...parts), 'utf8').replace(/\r\n/g, '\n');
    const main = read('src', 'main.ts');
    assert.match(main, /\.setVersion\(SERVICE_METADATA\.version\)/);
    assert.doesNotMatch(main, /0\.0\.1/);
    assert.match(read('Dockerfile'), /\nFROM node:26-alpine AS runner\n[\s\S]*\nUSER node\nARG APP_VERSION=dev\nENV APP_VERSION=\$\{APP_VERSION\}\n/);
    assert.match(read('.github', 'workflows', 'publish-image.yml'), /- name: Build and push\n[\s\S]*build-args: \|\n\s+APP_VERSION=\$\{\{ steps\.meta\.outputs\.version \}\}\n/);
    assert.doesNotMatch(read('src', 'modules', 'health', 'health.controller.ts'), /SERVICE_METADATA\.version/);
  });

  // --- The vehicle master (vehicles.service.ts)

  await check('a registration is written one way: KL-01-AB-1234, the Bharat series, padded numbers; anything else is refused', () => {
    assert.strictEqual(normaliseRegNumber('kl 01 ab 1234'), 'KL-01-AB-1234');
    assert.strictEqual(normaliseRegNumber('KL-1-A-23'), 'KL-01-A-0023');
    assert.strictEqual(normaliseRegNumber('kl07 1234'), 'KL-07-1234');
    assert.strictEqual(normaliseRegNumber('22 bh 1234 ab'), '22-BH-1234-AB');
    for (const seeded of ['KL-01-BR-7567', 'KL-01-CD-2231', 'KL-22-AF-9087', 'KL-01-AZ-4410']) assert.strictEqual(normaliseRegNumber(seeded), seeded);
    for (const bad of ['', 'TRUCK', 'K1-01-AB-1234', 'KL-01-ABCD-1234', 'KL-001-AB-1234', 'KL-01-AB-12345']) assert.strictEqual(normaliseRegNumber(bad), null, bad);
  });

  await check('logistics:vehicle_manage guards every vehicle write; the reads keep the fleet\'s own; the MD (fleet_manage) cannot write', () => {
    const writes = ['createVehicle', 'updateVehicle', 'retireVehicle', 'reinstateVehicle', 'startMaintenance', 'endMaintenance', 'correctMaintenance', 'cancelMaintenance', 'addVehicleDocument', 'updateVehicleDocument', 'removeVehicleDocument'];
    for (const method of writes) {
      assert.deepStrictEqual(Reflect.getMetadata(PERMISSIONS_KEY, (FleetController.prototype as any)[method]), [PERMISSIONS.VEHICLE_MANAGE], method);
    }
    for (const method of ['vehicle', 'maintenanceHistory', 'vehicleDocuments', 'expiringDocuments']) {
      assert.deepStrictEqual(Reflect.getMetadata(PERMISSIONS_KEY, (FleetController.prototype as any)[method]), [PERMISSIONS.MANIFEST_ASSIGN, PERMISSIONS.FLEET_MANAGE], method);
    }
    const guard = new PermissionsGuard(new Reflector());
    const as = (user: RequestUser, method: string) =>
      guard.canActivate({ getHandler: () => (FleetController.prototype as any)[method], getClass: () => FleetController, switchToHttp: () => ({ getRequest: () => ({ user }) }) } as unknown as ExecutionContext);
    const MOHAN = person('usr-mohan', [PERMISSIONS.FLEET_MANAGE]);
    assert.strictEqual(as(MOHAN, 'vehicle'), true);
    assert.throws(() => as(MOHAN, 'createVehicle'), ForbiddenException);
    assert.strictEqual(as(ARUN, 'retireVehicle'), true);
  });

  await check('papers in force: grouped per vehicle in the order PostgreSQL read them (first to run out first), run-out ones are marked', () => {
    const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
    // As readPapersInForce reads them: the latest of each kind only, by vehicle, then valid-until, then kind
    const rows = [
      { id: 'c', vehicleId: 'v1', kind: 'PUC' as const, number: 'P1', validUntil: d('2026-11-10') },
      { id: 'b', vehicleId: 'v1', kind: 'INSURANCE' as const, number: 'NEW', validUntil: d('2027-01-31') },
      { id: 'e', vehicleId: 'v2', kind: 'FITNESS' as const, number: 'F1', validUntil: d('2026-12-01') },
    ];
    const papers = papersInForce(rows, '2026-11-18');
    assert.deepStrictEqual(papers.get('v1')!.map((p) => [p.kind, p.number, p.expired]), [['PUC', 'P1', true], ['INSURANCE', 'NEW', false]]);
    assert.strictEqual(nextPaperDue(papers.get('v2'))!.validUntil, '2026-12-01');
    assert.strictEqual(nextPaperDue(undefined), null);
  });

  await check('retiring or servicing a vehicle on a trip is refused behind its row lock; a hired vehicle needs its owner', async () => {
    const vehicle = { id: 'v1', regNumber: 'KL-01-AB-1234', active: true, status: 'AVAILABLE', currentOdometer: new Prisma.Decimal(100) };
    const svc = Object.create(VehicleService.prototype) as any;
    svc.prisma = { vehicle: { findUnique: async () => vehicle }, $transaction: async (run: any) => run({}) };
    svc.core = { assertFree: async () => { throw new ConflictException({ error: 'VEHICLE_BUSY', message: 'KL-01-AB-1234 is already on an open trip (TRIP-2026-0001).' }); } };
    await refuses(() => svc.retire({ id: ARUN.id, role: 'ADMIN' }, 'v1', { reason: 'Sold' }), 409, 'VEHICLE_BUSY');
    await refuses(() => svc.startMaintenance({ id: ARUN.id, role: 'ADMIN' }, 'v1', { reason: 'Brakes' }), 409, 'VEHICLE_BUSY');
    await refuses(() => svc.retire({ id: ARUN.id, role: 'ADMIN' }, 'v1', { reason: '  ' }), 422, 'REASON_REQUIRED');
    assert.throws(() => svc.fields({ regNumber: 'KL01AB1234', model: 'Tata Ace', payloadCapacity: 750, ownership: 'HIRED', ownerName: ' ' }), (err: HttpException) => codeOf(err) === 'OWNER_NAME_REQUIRED');
    assert.throws(() => svc.fields({ regNumber: 'not a plate', model: 'Tata Ace', payloadCapacity: 750, ownership: 'OWN' }), (err: HttpException) => codeOf(err) === 'REG_NUMBER_INVALID');
    assert.deepStrictEqual(svc.fields({ regNumber: 'kl01ab1234', model: ' Tata Ace ', payloadCapacity: 750, ownership: 'OWN', ownerName: 'ignored' }), {
      regNumber: 'KL-01-AB-1234', model: 'Tata Ace', payloadCapacity: 750, ownership: 'OWN', ownerName: null, fuelType: null,
    });
  });

  await check('an open workshop stay: corrected (work, workshop, return date) with an audit of what changed; cancelled with a reason frees the vehicle; an ended one is refused', async () => {
    const today = businessToday();
    const vehicle = { id: 'v1', regNumber: 'KL-01-AB-1234', active: true, status: 'MAINTENANCE', currentOdometer: new Prisma.Decimal(100) };
    const open = { id: 's1', vehicleId: 'v1', reason: 'Brakes', workshop: null, expectedBackOn: null, endedAt: null, cancelledAt: null };
    const writes: any[] = [];
    const audits: any[] = [];
    const events: any[] = [];
    let stay: any = { ...open };
    const tx = {
      $queryRaw: async () => [],
      vehicleMaintenance: { updateMany: async (args: any) => (writes.push(args), { count: stay.endedAt ? 0 : 1 }) },
      vehicle: { findUniqueOrThrow: async () => vehicle, update: async (args: any) => (writes.push(args), vehicle) },
    };
    const svc = Object.create(VehicleService.prototype) as any;
    svc.prisma = { vehicle: { findUnique: async () => vehicle }, vehicleMaintenance: { findFirst: async ({ where }: any) => (where.id === stay.id && where.vehicleId === 'v1' ? stay : null) }, $transaction: async (run: any) => run(tx) };
    svc.core = { audit: async (_tx: any, a: any) => audits.push(a), recordVehicleEvent: async (_tx: any, e: any) => events.push(e) };
    svc.detail = async () => ({ id: 'v1' });

    await svc.correctMaintenance(ARUN, 'v1', 's1', { reason: ' Brakes and clutch ', workshop: ' City Motors ', expectedBackOn: addDays(today, 3) });
    assert.deepStrictEqual(writes[0].where, { id: 's1', vehicleId: 'v1', endedAt: null }, 'only while open');
    assert.strictEqual(writes[0].data.reason, 'Brakes and clutch');
    assert.strictEqual(writes[0].data.workshop, 'City Motors');
    assert.strictEqual(audits[0].action, 'VEHICLE_MAINTENANCE_CORRECTED');
    assert.match(audits[0].detail, /work "Brakes" to "Brakes and clutch"; workshop none to City Motors; expected back not set to/);
    // Nothing changed writes nothing; a past return date is refused; a blank work is refused
    writes.length = 0;
    audits.length = 0;
    await svc.correctMaintenance(ARUN, 'v1', 's1', { reason: 'Brakes' });
    assert.strictEqual(writes.length + audits.length, 0);
    await refuses(() => svc.correctMaintenance(ARUN, 'v1', 's1', { reason: 'Brakes', expectedBackOn: addDays(today, -1) }), 422, 'DATE_INVALID');
    await refuses(() => svc.correctMaintenance(ARUN, 'v1', 's1', { reason: '  ' }), 422, 'REASON_REQUIRED');
    await refuses(() => svc.correctMaintenance(ARUN, 'v1', 'other', { reason: 'Brakes' }), 404, 'MAINTENANCE_NOT_FOUND');

    await svc.cancelMaintenance(ARUN, 'v1', 's1', { reason: 'Sent by mistake' });
    const cancel = writes.find((w) => w.data?.cancelledAt);
    assert.deepStrictEqual(cancel.where, { id: 's1', vehicleId: 'v1', endedAt: null });
    assert.strictEqual(cancel.data.cancelReason, 'Sent by mistake');
    assert.strictEqual(cancel.data.endedBy, ARUN.id);
    assert.ok(!('endOdometer' in cancel.data) && !('cost' in cancel.data), 'no end reading or cost');
    assert.deepStrictEqual(writes.find((w) => w.data?.status)?.data, { status: 'AVAILABLE' }, 'the vehicle is free again');
    assert.strictEqual(events[0].eventType, 'MAINTENANCE_CANCELLED');
    assert.strictEqual(audits[0].action, 'VEHICLE_MAINTENANCE_CANCELLED');
    await refuses(() => svc.cancelMaintenance(ARUN, 'v1', 's1', { reason: ' ' }), 422, 'REASON_REQUIRED');

    stay = { ...open, endedAt: new Date(), cancelledAt: new Date() };
    await refuses(() => svc.cancelMaintenance(ARUN, 'v1', 's1', { reason: 'Again' }), 409, 'NOT_IN_MAINTENANCE', /already cancelled/);
    await refuses(() => svc.correctMaintenance(ARUN, 'v1', 's1', { reason: 'Brakes' }), 409, 'NOT_IN_MAINTENANCE');
  });

  await check('retired vehicles leave the board, dispatch and transfers; a retired vehicle cannot take a trip', () => {
    const fleet = readFileSync(join(process.cwd(), 'src', 'modules', 'fleet', 'fleet.service.ts'), 'utf8');
    assert.match(fleet, /where: \{ active: true \},\s*select:/, 'transfer list');
    assert.match(fleet, /findMany\(\{ where: \{ active: true \}, include: this\.vehicleInclude\(\)/, 'board');
    const dispatch = readFileSync(join(process.cwd(), 'src', 'modules', 'dispatch', 'dispatch.service.ts'), 'utf8');
    assert.match(dispatch, /vehicle\.findMany\(\{ where: \{ active: true \}, include: \{ currentYard: true \}/, 'assign dialog');
    assert.match(dispatch, /if \(!vehicle\.active\) \{\s*throw new ConflictException\(\{ error: ERROR_CODES\.VEHICLE_RETIRED/);
  });

  await check('a workshop return date and a paper\'s dates must be real days: 30 February, day 32 and month 13 are a 400, not stored as another day or a 500', async () => {
    const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
    const body = (metatype: any, value: object) => pipe.transform(value, { type: 'body', metatype });
    const refused = async (metatype: any, value: object, field: string) => {
      try {
        await body(metatype, value);
      } catch (err: any) {
        assert.strictEqual(err.getStatus(), 400);
        assert.ok((err.getResponse().message as string[]).some((m) => m.startsWith(`${field} must be a real date`)), JSON.stringify(err.getResponse()));
        return;
      }
      assert.fail(`${JSON.stringify(value)} was accepted`);
    };
    for (const bad of ['2026-02-30', '2026-01-32', '2026-13-01', '2026-00-10', '2026-2-3', '30-02-2026']) {
      await refused(StartMaintenanceDto, { reason: 'Brakes', expectedBackOn: bad }, 'expectedBackOn');
      await refused(VehicleDocumentDto, { kind: 'INSURANCE', number: 'P-1', validUntil: bad }, 'validUntil');
      await refused(VehicleDocumentDto, { kind: 'INSURANCE', number: 'P-1', validFrom: bad, validUntil: '2027-01-31' }, 'validFrom');
      await refused(UpdateVehicleDocumentDto, { number: 'P-1', validUntil: bad }, 'validUntil');
      await refused(UpdateVehicleDocumentDto, { number: 'P-1', validFrom: bad, validUntil: '2027-01-31' }, 'validFrom');
    }
    // Real days pass, a leap day included; the optional dates may be left out
    assert.strictEqual((await body(StartMaintenanceDto, { reason: 'Brakes', expectedBackOn: '2028-02-29' })).expectedBackOn, '2028-02-29');
    assert.strictEqual((await body(StartMaintenanceDto, { reason: 'Brakes' })).expectedBackOn, undefined);
    assert.strictEqual((await body(VehicleDocumentDto, { kind: 'INSURANCE', number: 'P-1', validFrom: '2026-02-28', validUntil: '2026-12-31' })).validUntil, '2026-12-31');
    assert.strictEqual((await body(UpdateVehicleDocumentDto, { number: 'P-1', validUntil: '2027-01-31' })).validUntil, '2027-01-31');
    await refused(UpdateVehicleDocumentDto, { number: 'P-1' }, 'validUntil');
  });

  // --- The yard master (P6 M15)

  await check('yards: one name in any case or spacing, a removed yard\'s too; kind in create and edit; removed and reinstated with a reason, audited', async () => {
    const rows: any[] = [{ id: 'y1', name: 'Chackai Yard', nameKey: 'chackai yard', kind: 'PARKING', active: true, deactivatedAt: null, deactivatedBy: null, deactivateReason: null }];
    const audits: string[] = [];
    let parked: { regNumber: string }[] = [];
    let staged = 0;
    let locks = 0;
    const tx = {
      $queryRaw: async () => void locks++,
      yard: {
        findUnique: async ({ where }: any) => rows.find((y) => (where.id ? y.id === where.id : y.nameKey === where.nameKey)) ?? null,
        create: async ({ data }: any) => (rows.push({ id: `y${rows.length + 1}`, active: true, deactivatedAt: null, deactivateReason: null, ...data }), rows[rows.length - 1]),
        update: async ({ where, data }: any) => Object.assign(rows[rows.findIndex((y) => y.id === where.id)], data),
        count: async () => rows.filter((y) => y.active && y.kind === 'PARKING').length,
      },
      vehicle: { findMany: async () => parked },
      deliveryTrip: { count: async () => staged },
    };
    // A row read before a write keeps what it was, as from the database
    const read = tx.yard.findUnique;
    tx.yard.findUnique = async (args: any) => { const y = await read(args); return y && { ...y }; };
    const svc = Object.create(FleetService.prototype) as any;
    svc.prisma = { $transaction: async (run: any) => run(tx) };
    svc.core = { audit: async (on: unknown, e: any) => { assert.strictEqual(on, tx, 'in the transaction of the change'); audits.push(`${e.action}: ${e.detail}`); } };
    const actor = { id: ARUN.id, role: 'ADMIN' };
    const reason = { reason: 'Lease ended' };

    await refuses(() => svc.createYard(actor, { name: '  chackai   YARD ' }), 409, 'NAME_TAKEN', /already a yard called Chackai Yard\.$/);
    await refuses(() => svc.deactivateYard(actor, 'y1', reason), 409, 'LAST_YARD');
    await refuses(() => svc.updateYard(actor, 'y1', { name: 'Chackai Yard', kind: 'STAGING_BAY' }), 409, 'LAST_YARD');
    const pettah = await svc.createYard(actor, { name: ' Pettah  Depot ', kind: 'STAGING_BAY' });
    assert.deepStrictEqual([pettah.name, pettah.kind, pettah.active, rows[1].nameKey], ['Pettah Depot', 'STAGING_BAY', true, 'pettah depot']);
    staged = 1;
    await refuses(() => svc.updateYard(actor, 'y2', { name: 'Pettah Depot', kind: 'PARKING' }), 409, 'YARD_IN_USE', /1 active trip staged/);
    staged = 0;
    // Its own name spelled otherwise is free; the same again writes nothing
    assert.deepStrictEqual(await svc.updateYard(actor, 'y2', { name: 'PETTAH Depot', kind: 'PARKING' }), { id: 'y2', name: 'PETTAH Depot', kind: 'PARKING', active: true, deactivatedAt: null, deactivateReason: null });
    const lines = audits.length;
    await svc.updateYard(actor, 'y2', { name: 'PETTAH Depot' });
    assert.strictEqual(audits.length, lines);
    parked = [{ regNumber: 'KL-01-AB-1234' }];
    await refuses(() => svc.deactivateYard(actor, 'y2', reason), 409, 'YARD_IN_USE', /KL-01-AB-1234; move it first/);
    parked = [];
    await refuses(() => svc.reinstateYard(actor, 'y2', reason), 409, 'YARD_ACTIVE');
    const removed = await svc.deactivateYard(actor, 'y2', reason);
    assert.deepStrictEqual([removed.active, removed.deactivateReason, rows[1].deactivatedBy], [false, 'Lease ended', ARUN.id]);
    await refuses(() => svc.deactivateYard(actor, 'y2', reason), 409, 'YARD_INACTIVE');
    await refuses(() => svc.updateYard(actor, 'y2', { name: 'Other' }), 409, 'YARD_INACTIVE');
    await refuses(() => svc.createYard(actor, { name: 'pettah depot' }), 409, 'NAME_TAKEN', /removed\. Reinstate it instead\.$/);
    const back = await svc.reinstateYard(actor, 'y2', { reason: 'Lease renewed' });
    assert.deepStrictEqual([back.active, back.deactivatedAt, back.deactivateReason, rows[1].deactivatedBy], [true, null, null, null]);
    await refuses(() => svc.reinstateYard(actor, 'nope', reason), 404, 'YARD_NOT_FOUND');
    assert.deepStrictEqual(audits, [
      'YARD_ADDED: Pettah Depot added: staging bay',
      'YARD_RENAMED: Pettah Depot renamed PETTAH Depot',
      'YARD_KIND_CHANGED: PETTAH Depot: staging bay → parking yard',
      'YARD_REMOVED: PETTAH Depot removed: Lease ended',
      'YARD_REINSTATED: PETTAH Depot back in use: Lease renewed',
    ]);
    assert.ok(locks > 0);
    for (const method of ['createYard', 'updateYard', 'deactivateYard', 'reinstateYard']) {
      assert.deepStrictEqual(Reflect.getMetadata(PERMISSIONS_KEY, (FleetController.prototype as any)[method]), [PERMISSIONS.YARD_MANAGE], method);
    }
    const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
    await refuses(() => pipe.transform({ reason: '  no ' }, { type: 'body', metatype: YardReasonDto }), 400, 'Bad Request');
    assert.strictEqual((await pipe.transform({ kind: 'PARKING' }, { type: 'query', metatype: ListYardsQueryDto })).active, 'true', 'a picker leaves removed yards out');
  });

  await check('a photo store that refuses (12 Dec 2026, staging\'s Silo had no login): 503 STORAGE_UNAVAILABLE and nothing recorded; photos of a delivery not recorded are removed again', async () => {
    const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    const s3Refusal = Object.assign(new Error('The Access Key Id you provided does not exist in our records.'), { name: 'InvalidAccessKeyId', Code: 'InvalidAccessKeyId' });
    let putFails: Error | null = null;
    let putFailsOnCall = 0;
    let getFails: Error | null = null;
    const puts: string[] = [];
    const deletes: string[] = [];
    let deleteFails = false;
    const provider = {
      name: 'fake',
      put: async (key: string, body: any) => {
        for await (const _ of body) void _;
        puts.push(key);
        if (putFails && (!putFailsOnCall || puts.length === putFailsOnCall)) throw putFails;
      },
      get: async (key: string) => {
        if (getFails) throw getFails;
        throw new StorageObjectMissing(key);
      },
      delete: async (key: string) => {
        deletes.push(key);
        if (deleteFails) throw new Error('gone away');
      },
    };
    const media = new MediaStorageService({ get: (_k: string, d?: string) => d } as any, provider as any);
    const logs: string[] = [];

    // store(): the store's refusal is 503 with the house's code, the log names the store's error code only (never a key or the bytes)
    putFails = s3Refusal;
    await withLogs(() => refuses(() => media.store(PNG, 't1', 'pod-ORD-1', 'POD_PHOTO_MANDATORY'), 503, 'STORAGE_UNAVAILABLE', /nothing was recorded/), logs);
    assert.ok(logs.some((l) => l.includes('InvalidAccessKeyId') && l.includes('t1')), logs.join(' | '));
    assert.ok(!logs.some((l) => l.includes('iVBOR')), 'no photo bytes in the log');
    // An HTTP refusal of its own (not the store's) passes through unchanged; a photo that is not one stays a 422, never reaches the store
    putFails = new ServiceUnavailableException({ error: 'SOMETHING_ELSE' });
    await refuses(() => media.store(PNG, 't1', 'pod-ORD-1', 'POD_PHOTO_MANDATORY'), 503, 'SOMETHING_ELSE');
    putFails = null;
    puts.length = 0;
    await refuses(() => media.store('data:image/png;base64,AAAA', 't1', 'pod-ORD-1', 'POD_PHOTO_MANDATORY'), 422, 'POD_PHOTO_MANDATORY');
    await refuses(() => media.store('not a photo', 't1', 'pod-ORD-1', 'POD_PHOTO_MANDATORY'), 422, 'POD_PHOTO_MANDATORY');
    assert.strictEqual(puts.length, 0, 'nothing written for a refused photo');
    const url = await media.store(PNG, 't1', 'pod-ORD-1', 'POD_PHOTO_MANDATORY');
    assert.match(url, /^\/logistics\/photos\/t1\/pod-ORD-1-[0-9a-f-]{36}\.png$/);

    // read(): a missing photo is 404, a store that refuses is 503, never a bare 500
    await refuses(() => media.read('t1', 'pod-ORD-1-x.png'), 404, 'PHOTO_NOT_FOUND');
    getFails = s3Refusal;
    await withLogs(() => refuses(() => media.read('t1', 'pod-ORD-1-x.png'), 503, 'STORAGE_UNAVAILABLE'));
    getFails = null;
    await refuses(() => media.read('t1', '../secret.png'), 404, 'PHOTO_NOT_FOUND');

    // discard(): only our own photo paths, each once; a delete that fails is logged and the others still go; never throws
    await media.discard([url, 'https://elsewhere.example/x.png', '/logistics/photos/t1/../../x.png', '/logistics/photos/t1/a/b.png']);
    assert.deepStrictEqual(deletes, [`photos/${url.slice('/logistics/photos/'.length)}`]);
    deletes.length = 0;
    deleteFails = true;
    const warned: string[] = [];
    await withLogs(() => media.discard([url, url.replace('pod-ORD-1', 'pod-ORD-2')]), warned);
    assert.strictEqual(deletes.length, 2, 'the second is tried after the first failed');
    assert.ok(warned.some((l) => l.includes('kept, not removed')), warned.join(' | '));
    deleteFails = false;

    // The delivery: atomic. A refused store writes nothing (no transaction at all), and the stop stays PENDING for a retry
    const D = (v: number) => new Prisma.Decimal(v);
    let txCalls = 0;
    let txFails: Error | null = null;
    const stopRow = (collectable: number) => ({ id: 's1', tripId: 't1', orderId: 'o1', orderNo: 'ORD-1', status: 'PENDING', collectable: D(collectable), trip: { id: 't1', status: 'OUT_FOR_DELIVERY', driverId: SURESH.id, companyId: 'CTL' } });
    let current = stopRow(0);
    const svc = Object.assign(Object.create(DriverService.prototype), {
      media,
      papers: { assertPapers: async () => [], stamp: async () => undefined },
      core: { findLiveStop: async () => current, assertTripStatus: () => undefined, audit: async () => undefined, publish: async () => undefined },
      prisma: {
        proofOfDelivery: { findUnique: async () => null },
        tripStop: { findFirst: async () => null },
        $transaction: async (run: any) => {
          txCalls += 1;
          if (txFails) throw txFails;
          return run({ tripStop: { updateMany: async () => ({ count: 1 }) }, proofOfDelivery: { create: async () => undefined } });
        },
      },
      assertDriver: () => undefined,
      assertCollectionPermissions: () => undefined,
      assertCheques: () => undefined,
    }) as DriverService;
    const deliver = (over: Partial<DeliverOrderDto> = {}) => svc.deliver(SURESH, 'o1', body({ podPhotoUrl: PNG, sourceRequestId: undefined, ...over }));
    putFails = s3Refusal;
    puts.length = 0;
    await withLogs(() => refuses(() => deliver(), 503, 'STORAGE_UNAVAILABLE'));
    assert.strictEqual(txCalls, 0, 'no transaction: the stop, the POD, the audit and the event are untouched');
    putFails = null;

    // The transaction refuses after the photo was kept (the stop delivered meanwhile on another phone): the photo is removed, the 409 stands
    deletes.length = 0;
    txFails = new ConflictException({ error: 'TRIP_INVALID_STATE' });
    await refuses(() => deliver(), 409, 'TRIP_INVALID_STATE');
    assert.strictEqual(txCalls, 1);
    assert.strictEqual(deletes.length, 1, 'the POD photo kept for it is removed');
    assert.match(deletes[0], /^photos\/t1\/pod-ORD-1-/);
    txFails = null;

    // COD with two cheques: the second cheque's photo is refused, so the POD and the first cheque photo go, nothing is recorded
    current = stopRow(300);
    const cheque = (n: number) => ({ mode: 'CHEQUE', amount: 150, reference: `00012${n}`, bankName: 'SBI', chequeDate: '2026-12-12', photoUrl: PNG });
    deletes.length = 0;
    puts.length = 0;
    putFails = s3Refusal;
    putFailsOnCall = 3;
    await withLogs(() => refuses(() => deliver({ collection: [cheque(1), cheque(2)] as any }), 503, 'STORAGE_UNAVAILABLE'));
    assert.strictEqual(puts.length, 3, 'one at a time: the POD, cheque 1, then cheque 2 refused');
    assert.deepStrictEqual(deletes.map((k) => k.split('/')[2].replace(/-[0-9a-f-]{36}\.png$/, '')), ['pod-ORD-1', 'cheque-ORD-1-1']);
    assert.strictEqual(txCalls, 1, 'still only the one refused transaction above');
    putFails = null;
    putFailsOnCall = 0;

    // And the same delivery goes once the store answers: one transaction, nothing removed
    deletes.length = 0;
    const done = await deliver({ collection: [cheque(1), cheque(2)] as any });
    assert.deepStrictEqual([done.status, done.collected, txCalls, deletes.length], ['DELIVERED', 300, 2, 0]);
  });

  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.error ? `\n     ${r.error}` : ''}`);
  console.log(`\n${results.length - failed.length} of ${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}

void main();
