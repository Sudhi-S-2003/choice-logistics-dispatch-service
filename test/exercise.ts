/**
 * In-process checks of what runs without PostgreSQL, Redis or Kafka: the driver's delivery retry, who may re-sequence
 * stops, the wildcard in both spellings and who may force a duty move, through the real services on stubs. It does not
 * prove the SQL or the row locks; those run on staging.
 *
 *   npx ts-node test/exercise.ts
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { ConflictException, HttpException, ValidationPipe } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PERMISSIONS } from '../src/common/constants/permissions.constant';
import { RequestUser } from '../src/common/decorators/current-user.decorator';
import { canOverride, DispatchController } from '../src/modules/dispatch/dispatch.controller';
import { SecurityController } from '../src/modules/security/security.controller';
import { DutyMoveGuardService } from '../src/modules/trips/duty-move-guard.service';
import { PERMISSIONS_KEY } from '../src/common/decorators/permissions.decorator';
import { DispatchService } from '../src/modules/dispatch/dispatch.service';
import { DeliverOrderDto } from '../src/modules/driver/dto/driver.dto';
import { DriverService } from '../src/modules/driver/driver.service';
import { ListTripsQueryDto } from '../src/modules/dispatch/dto/dispatch.dto';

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
    const migration = readFileSync(join(process.cwd(), 'prisma', 'migrations', '20261109100000_delivery_request_id', 'migration.sql'), 'utf8');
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

  // --- Data access (AGENT.md §3.3, §3.9)

  await check('vehicle locations is one UNION ALL ordered at, source, id, paged by keyset; no source is read whole', () => {
    const source = readFileSync(join(process.cwd(), 'src', 'modules', 'fleet', 'fleet.service.ts'), 'utf8');
    assert.match(source, /UNION ALL/);
    assert.match(source, /ORDER BY at DESC, source DESC, id DESC/);
    assert.match(source, /\(x\.\$\{atCol\}, \$\{source\}::text, x\.id\) < \(\$\{afterAt\}::timestamp, \$\{after\.source\}::text, \$\{after\.id\}::text\)/);
    assert.match(source, /take: MAX_YARDS/);
    assert.doesNotMatch(source, /rows\.slice\(query\.skip, reach\)/);
  });

  await check('the trip list refuses page with cursor and pages by keyset on createdAt', async () => {
    const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true });
    await refuses(() => pipe.transform({ page: '2', cursor: 'abc' }, { type: 'query', metatype: ListTripsQueryDto }), 400, 'CURSOR_WITH_PAGE');
    const source = readFileSync(join(process.cwd(), 'src', 'modules', 'dispatch', 'dispatch.service.ts'), 'utf8');
    assert.match(source, /keysetList\(query, query\.sortBy, query\.sortOrder, query\.sortBy === 'createdAt' \? 'date' : null\)/);
  });

  await check('the assign dialog and the load check read bounded: capped lists and two counts', () => {
    const dispatch = readFileSync(join(process.cwd(), 'src', 'modules', 'dispatch', 'dispatch.service.ts'), 'utf8');
    assert.match(dispatch, /where: \{ status: \{ in: ACTIVE_TRIP_STATUSES \} \},[\s\S]{0,200}take: FLEET_LIMIT/);
    assert.match(dispatch, /where: \{ status: 'IN_TRANSIT' \},[\s\S]{0,200}take: FLEET_LIMIT/);
    const security = readFileSync(join(process.cwd(), 'src', 'modules', 'security', 'security.service.ts'), 'utf8');
    assert.match(security, /tripStopLine\.count\(\{ where: \{ stopId: stop\.id, loaded: true \} \}\)/);
  });

  await check('the migration adds the trip keyset, driver, vehicle and activity feed indexes', () => {
    const sql = readFileSync(join(process.cwd(), 'prisma', 'migrations', '20261109200000_keyset_indexes', 'migration.sql'), 'utf8');
    for (const index of ['delivery_trips_companyId_createdAt_id_idx', 'delivery_trips_driverId_createdAt_idx', 'delivery_trips_vehicleId_startedAt_idx', 'trip_audit_logs_at_id_idx']) {
      assert.match(sql, new RegExp(`CREATE INDEX "${index}"`));
    }
  });

  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.error ? `\n     ${r.error}` : ''}`);
  console.log(`\n${results.length - failed.length} of ${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}

void main();
