/**
 * Paging at volume (the paging audit, 24 Nov 2026) on a real PostgreSQL 18: 500,000 rows in each table that grows, ANALYZE
 * and never a VACUUM, then every list of such a table:
 *  - page 1, the last page read by number, and a cursor in the middle of the table, under each filter, read a fixed number of
 *    rows, never a table whole (EXPLAIN (ANALYZE, BUFFERS) of the very statements the service ran);
 *  - cursors neither repeat nor skip a row, however many rows share a sort value and while rows arrive;
 *  - a page further in than MAX_SKIP is 400 USE_CURSOR; rows are counted on page 1 only, and no further than COUNT_CAP.
 * The orders of the staging pool are order-sales' (v_dispatch_orders), read here as its reader role through its own migration and
 * contract views, with every tie and every null.
 *
 * Throwaway databases only: this deletes every row. Apply the migration and the contract views first, this service's in one
 * database and order-sales' in another:
 *
 *   PAGING_TEST_DATABASE_URL=<url> ORDER_TEST_DATABASE_URL=<url of order-sales' owner> npx ts-node test/paging-exercise.ts
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { Logger, ValidationPipe } from '@nestjs/common';
import { Client } from 'pg';
import { encodeCursor } from '../src/common/dto/cursor';
import { BoundedMeta, COUNT_CAP, MAX_SKIP } from '../src/common/dto/bounded-list';
import { CursorPaginationQueryDto } from '../src/common/dto/cursor-query.dto';
import { RequestUser } from '../src/common/decorators/current-user.decorator';
import { businessToday } from '../src/common/utils/date.util';
import { OrderReaderService } from '../src/infrastructure/readers/order-reader.service';
import { ListStagingQueryDto, ListTripsQueryDto, OverrideOptionsQueryDto } from '../src/modules/dispatch/dto/dispatch.dto';
import { DispatchService } from '../src/modules/dispatch/dispatch.service';
import { MyTripsQueryDto } from '../src/modules/driver/dto/driver.dto';
import { DriverService } from '../src/modules/driver/driver.service';
import { ExpiringDocumentsQueryDto, ListVehiclesQueryDto, VehicleHistoryQueryDto } from '../src/modules/fleet/dto/fleet.dto';
import { FleetService } from '../src/modules/fleet/fleet.service';
import { VehicleService } from '../src/modules/fleet/vehicles.service';
import { LoadingTripsQueryDto } from '../src/modules/security/dto/security.dto';
import { SecurityService } from '../src/modules/security/security.service';
import { TripCoreService } from '../src/modules/trips/trip-core.service';
import { Checks, refused, throwawayUrl } from './db-kit';
import { Bound, bulk, Measure } from './measure';

Logger.overrideLogger(false);

const url = throwawayUrl('PAGING_TEST_DATABASE_URL');
const orderUrl = throwawayUrl('ORDER_TEST_DATABASE_URL');
const N = Number(process.env.PAGING_ROWS ?? 500_000);
const VEHICLES = 200;
const ORDERS = 300_000; // order-sales' orders
const POOL = 2_500; // Those of them waiting for a truck
const today = businessToday();
const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
const q = async <T>(metatype: new () => T, value: Record<string, unknown> = {}): Promise<T> => pipe.transform(value, { type: 'query', metatype });
const GROWING = ['trip_override_logs', 'delivery_trips', 'trip_stops', 'trip_stop_lines', 'vehicle_history', 'vehicle_transfers', 'vehicle_maintenance', 'vehicle_documents'];
/** A page of 25 and a count of 1,001, or the 1,000 rows before the last page read by number. */
const PAGE: Bound = { rows: 5_000, blocks: 6_000, ms: 250 };
/** A word in a trip number or a route. */
const WORD: Bound = { rows: 30_000, blocks: 30_000, ms: 400 };
/** The board, the assign dialog and the papers: the whole fleet, and what each vehicle has now. */
const FLEET: Bound = { rows: VEHICLES * 20, blocks: VEHICLES * 60, ms: 400 };
/** The last page read by number: its first row is 1,000 rows in. */
const DEEPEST = MAX_SKIP / 25 + 1;

async function seed(pg: Client) {
  await pg.query('TRUNCATE trip_stop_lines, trip_stops, vehicle_history, vehicle_transfers, vehicle_maintenance, vehicle_documents, trip_override_logs, trip_audit_logs, delivery_trips, vehicles, yards CASCADE');
  const insert = async (table: string, sql: string) => {
    const start = Date.now();
    await bulk(pg, table, () => pg.query(sql));
    if (process.env.PAGING_TIMES) console.log(`      ${table}: ${Date.now() - start} ms`);
  };
  await pg.query(`INSERT INTO yards (id, name, "nameKey", kind) SELECT 'y' || i, 'Yard ' || i, 'yard ' || i, 'PARKING' FROM generate_series(1, 10) i`);
  await pg.query(`
    INSERT INTO vehicles (id, "regNumber", model, "payloadCapacity", "currentOdometer", "currentYardId", active)
    SELECT 'v' || i, 'KL-01-AB-' || lpad(i::text, 4, '0'), 'Tata Ace', 750, 1000, 'y' || (1 + i % 10), i % 20 <> 0 FROM generate_series(1, ${VEHICLES}) i`);
  // The newest trip of each vehicle is open; five trips share an instant
  await insert('delivery_trips', `
    INSERT INTO delivery_trips (id, "tripNumber", "companyId", "vehicleId", "driverId", "routeName", status, "assignedBy", "yardMismatch", "startedAt", "closedAt", "createdAt", "updatedAt")
    SELECT 't' || lpad(i::text, 6, '0'), 'TRIP-' || lpad(i::text, 6, '0'), CASE WHEN i % 5 = 0 THEN 'FS' ELSE 'CTL' END, 'v' || (1 + i % ${VEHICLES}), 'usr-' || (i % 150), 'Route ' || (i % 60),
           s.status::"TripStatus", 'usr', i % 100 = 7, CASE WHEN s.status IN ('LOADING', 'LOAD_CHECKED', 'STAGED') THEN NULL ELSE now() - make_interval(secs => ((i - 1) / 5) * 60) END,
           CASE WHEN s.status IN ('TRIP_CLOSED', 'CANCELLED') THEN now() - make_interval(secs => ((i - 1) / 5) * 60 - 1800) END, now() - make_interval(secs => ((i - 1) / 5) * 60), now()
      FROM generate_series(1, ${N}) i
      CROSS JOIN LATERAL (SELECT CASE WHEN i <= ${VEHICLES} THEN (ARRAY['LOADING','LOAD_CHECKED','STAGED','OUT_FOR_DELIVERY'])[1 + i % 4] WHEN i % 50 = 1 THEN 'CANCELLED' ELSE 'TRIP_CLOSED' END AS status) s`);
  await insert('trip_stops', `
    INSERT INTO trip_stops (id, "tripId", "orderId", priority, status, "orderNo", "customerId", "customerName", "paymentMode", "grandTotal", collectable)
    SELECT 's' || lpad(i::text, 7, '0'), 't' || lpad((1 + (i - 1) / 2)::text, 6, '0'), 'o' || i, 1 + i % 2, CASE WHEN i <= ${VEHICLES * 2} THEN 'PENDING' WHEN i % 40 = 0 THEN 'RETURNED_TO_DEPOT' ELSE 'DELIVERED' END::"StopStatus", 'ORD-' || i, 'c' || (i % 2000), 'Hotel ' || (i % 2000), 'CREDIT', 100, 0
      FROM generate_series(1, ${N}) i`);
  await insert('trip_stop_lines', `
    INSERT INTO trip_stop_lines (id, "stopId", "orderLineId", sku, "itemName", uom, qty, loaded)
    SELECT 'l' || i, 's' || lpad((1 + (i - 1) / 2)::text, 7, '0'), 'ol' || i, 'SKU', 'Item', 'Nos', 1, i % 2 = 0 FROM generate_series(1, ${N}) i`);
  await insert('vehicle_history', `
    INSERT INTO vehicle_history (id, "vehicleId", "eventType", "tripId", "toYardId", "byUserId", at)
    SELECT 'h' || lpad(i::text, 6, '0'), CASE WHEN i % 5 < 2 THEN 'v1' ELSE 'v' || (1 + i % ${VEHICLES}) END, (ARRAY['TRIP_ASSIGNED','TRIP_STARTED','TRIP_CLOSED','RELOCATED'])[1 + (i / 5) % 4]::"VehicleEventType", 't' || lpad((1 + i % ${N})::text, 6, '0'), 'y1', 'usr',
           now() - make_interval(secs => (i / 10) * 60)
      FROM generate_series(1, ${N}) i`);
  await insert('vehicle_transfers', `
    INSERT INTO vehicle_transfers (id, "companyId", "challanNo", "vehicleId", status, "yardMismatch", "createdBy", "dispatchedAt", "receivedAt")
    SELECT 'x' || lpad(i::text, 6, '0'), 'CTL', 'CH-' || i, CASE WHEN i % 5 < 2 THEN 'v1' ELSE 'v' || (1 + i % ${VEHICLES}) END, CASE WHEN i <= 20 THEN 'IN_TRANSIT' ELSE 'RECEIVED' END, i % 100 = 3, 'usr', now() - make_interval(secs => (i / 10) * 60), CASE WHEN i > 20 THEN now() END
      FROM generate_series(1, ${N}) i`);
  await insert('vehicle_maintenance', `
    INSERT INTO vehicle_maintenance (id, "vehicleId", reason, "startedAt", "startedBy", "startOdometer", "endedAt")
    SELECT 'm' || lpad(i::text, 6, '0'), CASE WHEN i % 5 < 2 THEN 'v1' ELSE 'v' || (1 + i % ${VEHICLES}) END, 'Service', now() - make_interval(secs => (i / 10) * 60), 'usr', 100, now()
      FROM generate_series(1, ${N}) i`);
  // Every kind of every vehicle's paper, renewed for hundreds of years
  await insert('vehicle_documents', `
    INSERT INTO vehicle_documents (id, "vehicleId", kind, number, "validUntil", "createdBy", "updatedAt")
    SELECT 'd' || lpad(i::text, 6, '0'), 'v' || (1 + i % ${VEHICLES}), (enum_range(NULL::"VehicleDocumentKind"))[1 + (i / ${VEHICLES}) % 6], 'P-' || i, '${today}'::date + 20 - (i / (${VEHICLES} * 6)) * 30 + i % 40, 'usr', now()
      FROM generate_series(1, ${N}) i`);
  // An override on each of the trips, of its book
  await insert('trip_override_logs', `
    INSERT INTO trip_override_logs (id, "companyId", "tripId", action, reason, "byUserId", at)
    SELECT 'ov' || lpad(i::text, 6, '0'), CASE WHEN i % 5 = 0 THEN 'FS' ELSE 'CTL' END, 't' || lpad(i::text, 6, '0'), (ARRAY['RESEQUENCE','ADD_STOP','REMOVE_STOP','MOVE_STOP'])[1 + i % 4]::"OverrideAction", 'Reason', 'usr', now() - make_interval(mins => i)
      FROM generate_series(1, ${N}) i`);
  // Statistics only, never a VACUUM: no plan here rests on the visibility map
  await pg.query('ANALYZE');
}

async function main() {
  const pg = new Client({ connectionString: url });
  await pg.connect();
  const from = Date.now();
  await seed(pg);
  console.log(`Seeded ${GROWING.length} tables of ${N} rows in ${Math.round((Date.now() - from) / 1000)} s`);
  const m = new Measure(url, pg, GROWING);
  const p: any = m.client;
  const staff: any = { namesOf: async () => new Map(), activeStaff: async () => [] };
  const core = new TripCoreService(p, {} as any);
  const dispatch = Object.assign(Object.create(DispatchService.prototype), { prisma: p, staff, core, orders: { pageOrders: async () => [], countOrders: async () => 0 } }) as DispatchService;
  const driver = Object.assign(Object.create(DriverService.prototype), { prisma: p, core }) as DriverService;
  const fleet = new FleetService(p, core, staff);
  const vehicles = new VehicleService(p, core, staff);
  const security = new SecurityService(p, core, {} as any);
  const suresh = { id: 'usr-7', companies: ['CTL', 'FS'], permissions: [] } as unknown as RequestUser;
  const checks = new Checks();

  interface List {
    name: string;
    run: (v: Record<string, unknown>) => Promise<any>;
    sort: string;
    order: 'asc' | 'desc';
    id: (row: any) => string;
    position: () => Promise<{ value: string; id: string }>;
    filters: [string, Record<string, unknown>, Bound?][];
    /** Every row of one filter, in the list's order, as SQL: what following the cursor must give. */
    traverse: [Record<string, unknown>, string];
  }
  const at = async (sql: string): Promise<{ value: string; id: string }> => {
    const [row] = (await pg.query(sql)).rows;
    return { value: row.v instanceof Date ? row.v.toISOString() : String(row.v), id: row.id };
  };
  const deepIn = (table: string, column: string, where: string, skip: number) => () => at(`SELECT "${column}" AS v, id FROM ${table} WHERE ${where} ORDER BY "${column}" DESC, id DESC OFFSET ${Math.floor(skip)} LIMIT 1`);

  const lists: List[] = [
    {
      name: 'trips', sort: 'createdAt', order: 'desc', id: (r) => r.tripId,
      run: async (v) => dispatch.listTrips('CTL', await q(ListTripsQueryDto, v)),
      position: deepIn('delivery_trips', 'createdAt', `"companyId" = 'CTL'`, N / 4),
      filters: [
        ['oldest first', { sortOrder: 'asc' }], ['on the road', { status: 'OUT_FOR_DELIVERY' }], ['on the bay', { status: 'LOADING,LOAD_CHECKED' }], ['cancelled', { status: 'CANCELLED' }],
        ['a driver', { driverId: 'usr-7' }], ['a vehicle', { vehicleId: 'v7' }], ['a trip number', { search: 'TRIP-0047' }, WORD], ['a route', { search: 'Route 7' }, { rows: 60_000, blocks: 60_000, ms: 400 }],
      ],
      traverse: [{ vehicleId: 'v7' }, `SELECT id FROM delivery_trips WHERE "companyId" = 'CTL' AND "vehicleId" = 'v7' ORDER BY "createdAt" DESC, id DESC`],
    },
    {
      name: 'the driver\'s own trips', sort: 'createdAt', order: 'desc', id: (r) => r.tripId,
      run: async (v) => driver.myTrips(suresh, await q(MyTripsQueryDto, v)),
      position: deepIn('delivery_trips', 'createdAt', `"driverId" = 'usr-7'`, N / 400),
      filters: [['closed', { status: 'TRIP_CLOSED' }]],
      traverse: [{}, `SELECT id FROM delivery_trips WHERE "driverId" = 'usr-7' AND status <> 'CANCELLED' ORDER BY "createdAt" DESC, id DESC`],
    },
    {
      name: 'a vehicle\'s history', sort: 'at', order: 'desc', id: (r) => r.id,
      run: async (v) => fleet.vehicleHistory('v1', await q(VehicleHistoryQueryDto, v)),
      position: deepIn('vehicle_history', 'at', `"vehicleId" = 'v1'`, N / 8),
      filters: [['oldest first', { sortOrder: 'asc' }], ['corrections', { eventType: 'RELOCATED' }], ['one trip', { tripId: 't000012' }]],
      traverse: [{ eventType: 'RELOCATED', limit: '100' }, `SELECT id FROM vehicle_history WHERE "vehicleId" = 'v1' AND "eventType" = 'RELOCATED' ORDER BY at DESC, id DESC LIMIT 5000`],
    },
    {
      name: 'a vehicle\'s journeys and corrections', sort: 'at', order: 'desc', id: (r) => r.id,
      run: async (v) => fleet.vehicleLocations('v1', await q(CursorPaginationQueryDto, v)),
      position: async () => {
        const row = await deepIn('vehicle_transfers', 'dispatchedAt', `"vehicleId" = 'v1'`, N / 8)();
        return { value: row.value, id: `TRANSFER:${row.id}` };
      },
      filters: [],
      traverse: [{}, `
        SELECT id FROM (SELECT 'TRIP' AS source, id, "startedAt" AS at FROM delivery_trips WHERE "vehicleId" = 'v1' AND "startedAt" IS NOT NULL
          UNION ALL SELECT 'TRANSFER', id, "dispatchedAt" FROM vehicle_transfers WHERE "vehicleId" = 'v1'
          UNION ALL SELECT 'CORRECTION', id, at FROM vehicle_history WHERE "vehicleId" = 'v1' AND "eventType" = 'RELOCATED') u ORDER BY at DESC, source DESC, id DESC LIMIT 3000`],
    },
    {
      name: 'a vehicle\'s stays in the workshop', sort: 'startedAt', order: 'desc', id: (r) => r.id,
      run: async (v) => vehicles.maintenanceHistory('v1', await q(CursorPaginationQueryDto, v)),
      position: deepIn('vehicle_maintenance', 'startedAt', `"vehicleId" = 'v1'`, N / 8),
      filters: [],
      traverse: [{}, `SELECT id FROM vehicle_maintenance WHERE "vehicleId" = 'v1' ORDER BY "startedAt" DESC, id DESC LIMIT 3000`],
    },
  ];

  for (const list of lists) {
    await checks.run(`${list.name}: page 1, the deepest page, a cursor in the middle and each filter read a fixed number of rows`, async () => {
      const first = await m.within(`${list.name}, page 1`, () => list.run({}), PAGE);
      const pagination = first.pagination as BoundedMeta;
      assert.strictEqual(pagination.totalItems, COUNT_CAP, 'counted no further than the cap');
      assert.deepStrictEqual([pagination.totalCapped, pagination.currentPage, pagination.hasNextPage, pagination.hasPrevPage], [true, 1, true, false]);
      assert.ok(first.nextCursor, 'page 1 carries the cursor');
      const deepest = await m.within(`${list.name}, page ${DEEPEST}`, () => list.run({ page: String(DEEPEST) }), PAGE);
      // A later page counts nothing: at least the rows seen so far
      assert.deepStrictEqual([deepest.pagination.totalItems, deepest.pagination.totalCapped, deepest.pagination.hasPrevPage, deepest.pagination.hasNextPage], [MAX_SKIP + 26, true, true, true]);
      assert.ok(deepest.nextCursor, 'and the cursor goes on from the last of them');
      await refused(() => list.run({ page: String(DEEPEST + 1) }), 400, 'USE_CURSOR');
      await refused(() => list.run({ page: '100000', limit: '100' }), 400, 'USE_CURSOR');
      const cursor = encodeCursor(await list.position(), list.sort, list.order);
      const deep = await m.within(`${list.name}, a cursor in the middle`, () => list.run({ cursor }), PAGE);
      assert.strictEqual(deep.items.length, 25);
      assert.deepStrictEqual(deep.pagination, { limit: 25, totalItems: null });
      for (const [what, filter, bound] of list.filters) {
        const page = await m.within(`${list.name}, ${what}`, () => list.run(filter), bound ?? PAGE);
        assert.ok(page.items.length > 0, `${what}: no rows`);
      }
    });

    await checks.run(`${list.name}: following the cursor gives every row once, in order, from page 1 or after a numbered page`, async () => {
      const [filter, sql] = list.traverse;
      const want = (await pg.query(sql)).rows.map((r) => r.id as string);
      assert.ok(want.length > 100, `only ${want.length} rows to follow`);
      const got: string[] = [];
      let page = await list.run({ limit: '37', ...filter });
      got.push(...page.items.map(list.id));
      page = await list.run({ limit: '37', ...filter, page: '2' });
      got.push(...page.items.map(list.id));
      while (page.nextCursor && got.length < want.length) {
        page = await list.run({ limit: '37', ...filter, cursor: page.nextCursor });
        got.push(...page.items.map(list.id));
      }
      assert.strictEqual(new Set(got).size, got.length, 'a row repeated');
      assert.deepStrictEqual(got.slice(0, want.length), want);
    });
  }

  await checks.run('the open trips (override options, the bay, the assign dialog, the board) read the open rows only, whatever has been driven', async () => {
    const follow = async (run: (cursor?: string) => Promise<any>, ids: (page: any) => string[]) => {
      const got: string[] = [];
      let page = await run();
      got.push(...ids(page));
      while (page.nextCursor) {
        page = await run(page.nextCursor);
        got.push(...ids(page));
      }
      return got;
    };
    const tripIds = (page: any) => page.items.map((t: any) => t.tripId);
    const open = (await pg.query(`SELECT id FROM delivery_trips WHERE "companyId" = 'CTL' AND status IN ('LOADING','LOAD_CHECKED','STAGED','OUT_FOR_DELIVERY') ORDER BY "createdAt" DESC, id DESC`)).rows.map((r) => r.id);
    const options = await m.within('override options, page 1', async () => dispatch.overrideOptions('CTL', await q(OverrideOptionsQueryDto)), PAGE);
    assert.deepStrictEqual([options.pagination.totalItems, (options.pagination as BoundedMeta).totalCapped], [open.length, false]);
    assert.ok(options.items.every((t: any) => t.stopCount === 2));
    assert.deepStrictEqual(await follow(async (cursor) => dispatch.overrideOptions('CTL', await q(OverrideOptionsQueryDto, { limit: '7', ...(cursor ? { cursor } : {}) })), tripIds), open);
    await m.within('override options, a driver', async () => dispatch.overrideOptions('CTL', await q(OverrideOptionsQueryDto, { driverId: 'usr-7' })), PAGE);
    await refused(async () => dispatch.overrideOptions('CTL', await q(OverrideOptionsQueryDto, { page: '50' })), 400, 'USE_CURSOR');
    await refused(async () => dispatch.overrideOptions('CTL', await q(OverrideOptionsQueryDto, { addablePage: '50' })), 400, 'USE_CURSOR');

    const bay = (await pg.query(`SELECT id FROM delivery_trips WHERE "companyId" = 'CTL' AND status IN ('LOADING','LOAD_CHECKED') ORDER BY status, "createdAt", id`)).rows.map((r) => r.id);
    const loading = await m.within('the bay, page 1', async () => security.loadingTrips('CTL', await q(LoadingTripsQueryDto)), PAGE);
    assert.deepStrictEqual([loading.items[0].orderCount, loading.items[0].linesTotal, loading.items[0].linesLoaded], [2, 4, 2]);
    assert.deepStrictEqual(await follow(async (cursor) => security.loadingTrips('CTL', await q(LoadingTripsQueryDto, { limit: '7', ...(cursor ? { cursor } : {}) })), tripIds), bay);
    await m.within('the bay, a vehicle', async () => security.loadingTrips('CTL', await q(LoadingTripsQueryDto, { vehicleId: 'v5' })), PAGE);

    const offered = await m.within('the assign dialog', () => dispatch.fleet(), FLEET);
    assert.strictEqual(offered.vehicles.filter((v) => v.activeTrip).length, VEHICLES - VEHICLES / 20, 'every vehicle in service has its open trip');
    const board = await m.within('the board', async () => fleet.board(await q(ListVehiclesQueryDto)), FLEET);
    assert.deepStrictEqual([board.mismatches, board.mismatchesCapped], [COUNT_CAP, true]);
    await m.within('vehicles for a transfer', () => fleet.transferVehicles(), FLEET);
    await m.within('the vehicles, with the paper due next', async () => fleet.listVehicles(await q(ListVehiclesQueryDto, { limit: '100' })), FLEET);
    await m.within('the papers running out', async () => vehicles.expiring(await q(ExpiringDocumentsQueryDto)), FLEET);
    const detail = await m.within('one vehicle', () => vehicles.detail('v1'), PAGE);
    assert.deepStrictEqual([detail.journeys, detail.journeysCapped], [COUNT_CAP, true]);
  });

  await checks.run('what the other services read of the trips, as the reader role: the open trips alone, by company, vehicle or driver, and their counts', async () => {
    await pg.query(`ALTER ROLE choice_logistics_reader PASSWORD 'paging-reader'`);
    const readerUrl = new URL(url);
    readerUrl.username = 'choice_logistics_reader';
    readerUrl.password = 'paging-reader';
    const reader = new Client({ connectionString: readerUrl.toString() });
    await reader.connect();
    assert.deepStrictEqual((await reader.query('SELECT current_user AS u')).rows, [{ u: 'choice_logistics_reader' }]);
    const asReader = new Measure(url, reader, GROWING);
    // The statements as their services run them
    const reads: [string, string, unknown[], number, number, RegExp][] = [
      ['inventory: is the vehicle free?', 'SELECT trip_number FROM v_open_trips WHERE vehicle_id = $1 LIMIT 1', ['v7'], 1, 12, /delivery_trips/],
      ['auth: is the driver free?', 'SELECT trip_number FROM v_open_trips WHERE driver_id = $1 AND ($2::text IS NULL OR trip_id <> $2) LIMIT 1', ['usr-7', null], 2, 12, /delivery_trips_driverId_status_idx/],
      ['auth: the driver has no other trip', 'SELECT trip_number FROM v_open_trips WHERE driver_id = $1 AND ($2::text IS NULL OR trip_id <> $2) LIMIT 1', ['usr-nobody', null], 0, 20, /delivery_trips_driverId_status_idx/],
      ['auth: the crew board, open trips', '(SELECT trip_id, trip_number, status, route_name, vehicle_reg, driver_id FROM v_open_trips WHERE company_id = $1 LIMIT $2)', ['CTL', 200], VEHICLES, VEHICLES * 6, /delivery_trips_open_idx|delivery_trips_companyId_status/],
      ['order-sales, analytics: open trips by status', 'SELECT status, trip_count FROM v_trip_status_counts WHERE company_id = $1', ['CTL'], VEHICLES, VEHICLES * 3, /delivery_trips_open_idx|delivery_trips_companyId_status/],
      ['every book, open trips by status', 'SELECT company_id, status, trip_count FROM v_trip_status_counts', [], VEHICLES, VEHICLES * 3, /delivery_trips_open_idx|delivery_trips_companyId_status/],
      ['analytics: the overrides of a day', `SELECT action, COUNT(*)::int AS total FROM v_analytics_trip_overrides WHERE company_id = $1 AND at >= now() - interval '1 day' AND at < now() GROUP BY action`, ['CTL'], 1_500, 1_600, /^(Index Scan|Bitmap Heap Scan|Bitmap Index Scan) trip_override_logs\S*( > Bitmap Index Scan trip_override_logs_companyId_at_id_idx)?$/],
      ['inventory: a vehicle of a transfer', 'SELECT vehicle_id, reg_number, current_yard_id FROM v_vehicles WHERE vehicle_id = $1 LIMIT 1', ['v7'], 0, 10, /vehicles/],
      ['inventory: a yard of a transfer', 'SELECT yard_id, name, active FROM v_yards WHERE yard_id = $1 LIMIT 1', ['y7'], 0, 10, /yards/],
    ];
    for (const [what, sql, values, rows, blocks, index] of reads) {
      const s = await asReader.explain(sql, values);
      console.log(`      ${what.padEnd(46)} ${String(s.rows).padStart(6)} rows ${String(s.blocks).padStart(6)} pages ${s.ms.toFixed(1).padStart(7)} ms  ${s.scans}`);
      assert.ok(s.rows <= rows && s.blocks <= blocks, `${what}: ${s.rows} rows of at most ${rows}, ${s.blocks} pages of at most ${blocks} (${s.scans})`);
      assert.match(s.scans, index, what);
      assert.doesNotMatch(s.scans, /Seq Scan delivery_trips/, what);
      await reader.query(sql, values);
    }
    // The view's statuses are the index's condition, not a filter on what the vehicle has driven
    const plan = (await reader.query(`EXPLAIN SELECT trip_number FROM v_open_trips WHERE vehicle_id = 'v7' LIMIT 1`)).rows.map((r) => r['QUERY PLAN']).join('\n');
    assert.match(plan, /Index Scan using "delivery_trips_vehicleId_status_idx"[^\n]*\n\s+Index Cond: \(\("vehicleId" = 'v7'::text\) AND \(status = ANY \('\{LOADING,LOAD_CHECKED,STAGED,OUT_FOR_DELIVERY\}'/);
    // The same rows as the trips themselves, every column, and the types of v_crew_trips
    const open = (await pg.query(`SELECT id FROM delivery_trips WHERE status IN ('LOADING','LOAD_CHECKED','STAGED','OUT_FOR_DELIVERY') ORDER BY id`)).rows.map((r) => r.id);
    const columns = 'trip_id, company_id, trip_number, status, route_name, vehicle_reg, driver_id, security_id, closed_at, vehicle_id, collector_id';
    const seen = (await reader.query(`SELECT ${columns} FROM v_open_trips ORDER BY trip_id`)).rows;
    assert.deepStrictEqual(seen.map((r) => r.trip_id), open);
    assert.deepStrictEqual(seen, (await reader.query(`SELECT ${columns} FROM v_crew_trips WHERE trip_id = ANY($1::text[]) ORDER BY trip_id`, [open])).rows);
    const typesOf = async (view: string) => (await pg.query(`SELECT column_name, data_type, udt_name FROM information_schema.columns WHERE table_name = $1 ORDER BY column_name`, [view])).rows;
    assert.deepStrictEqual(await typesOf('v_open_trips'), await typesOf('v_crew_trips'));
    const counts = (await reader.query('SELECT company_id, status, trip_count FROM v_trip_status_counts ORDER BY 1, 2')).rows;
    assert.deepStrictEqual(counts, (await pg.query(`SELECT "companyId" AS company_id, status::text AS status, COUNT(*)::int AS trip_count FROM delivery_trips WHERE status::text IN ('LOADING','LOAD_CHECKED','STAGED','OUT_FOR_DELIVERY') GROUP BY 1, 2 ORDER BY 1, 2`)).rows);
    await reader.end();
    await asReader.client.$disconnect();
    await pg.query('ALTER ROLE choice_logistics_reader PASSWORD NULL');
  });

  await checks.run('the papers in force and those running out are the latest of each kind, as before', async () => {
    const want = (await pg.query(`
      SELECT p.id FROM (SELECT DISTINCT ON (d."vehicleId", d.kind) d.* FROM vehicle_documents d WHERE d."removedAt" IS NULL ORDER BY d."vehicleId", d.kind, d."validUntil" DESC, d.id DESC) p
        JOIN vehicles v ON v.id = p."vehicleId" AND v.active WHERE p."validUntil" <= $1::date + 30 ORDER BY p."validUntil", p.id`, [today])).rows.map((r) => r.id);
    assert.ok(want.length > 50, `only ${want.length}`);
    const got: string[] = [];
    for (let page = 1; got.length < want.length; page++) {
      const answer = await vehicles.expiring(await q(ExpiringDocumentsQueryDto, { page: String(page), limit: '100' }));
      assert.strictEqual(answer.pagination.totalItems, want.length);
      got.push(...answer.items.map((i) => i.id));
      if (!answer.items.length) break;
    }
    assert.deepStrictEqual(got, want);
  });

  await checks.run('trips that arrive while the list is followed: none that was there is repeated or missed', async () => {
    const started = (await pg.query(`SELECT id FROM delivery_trips WHERE "companyId" = 'CTL' AND status = 'CANCELLED' ORDER BY "createdAt" DESC, id DESC LIMIT 1500`)).rows.map((r) => r.id as string);
    const got: string[] = [];
    let cursor: string | null = null;
    let n = 0;
    do {
      const page: any = await dispatch.listTrips('CTL', await q(ListTripsQueryDto, { status: 'CANCELLED', limit: '90', ...(cursor ? { cursor } : {}) }));
      got.push(...page.items.map((r: any) => r.tripId));
      cursor = page.nextCursor;
      await pg.query(`
        INSERT INTO delivery_trips (id, "tripNumber", "companyId", "vehicleId", "driverId", "routeName", status, "assignedBy", "createdAt", "updatedAt")
        SELECT 'new-' || ${n} || '-' || i, 'NEW-' || ${n} || '-' || i, 'CTL', 'v2', 'usr-1', 'Route', 'CANCELLED', 'usr', now(), now() FROM generate_series(1, 5) i`);
      n++;
    } while (cursor && got.length < started.length);
    assert.strictEqual(new Set(got).size, got.length, 'a row repeated');
    assert.deepStrictEqual(got.filter((id) => !id.startsWith('new-')).slice(0, started.length), started);
    await pg.query(`DELETE FROM delivery_trips WHERE id LIKE 'new-%'`);
  });

  await checks.run('the staging pool and the counter pickups by cursor: every sort, both ways, over ties and orders with no date; refused past 1,000 rows; counted on page 1, capped', async () => {
    const owner = new Client({ connectionString: orderUrl });
    await owner.connect();
    await owner.query('TRUNCATE sales_orders CASCADE');
    // The pool: 2,500 orders with no truck, among the orders delivered over the years, which no page of it may read
    await bulk(owner, 'sales_orders', () => owner.query(`
      INSERT INTO sales_orders (id, "companyId", "orderNo", channel, "seriesPrefix", "customerId", "customerName", "billingAgentId", "priceLevel", status, priority, "wantedBy", "deliveryRequired", "placeOfSupply",
             subtotal, "cgstAmount", "sgstAmount", "igstAmount", "grandTotal", "paymentMode", "createdAt", "updatedAt")
      SELECT 'o' || lpad(i::text, 6, '0'), 'CTL', 'ORD-' || lpad((i * 7 % 2003)::text, 5, '0') || '-' || i, CASE WHEN i % 5 = 0 THEN 'LULU' ELSE 'RETAIL' END::"SalesChannel", 'CR', 'c' || i % 50, 'Hotel ' || i % 50, 'usr', 'INSTITUTIONAL',
             CASE WHEN i > ${POOL} THEN CASE WHEN i % 2 = 0 THEN 'DELIVERED' ELSE 'COMPLETED_COUNTER' END WHEN i % 3 = 0 THEN 'RETURNED_TO_DEPOT' ELSE 'VERIFIED' END::"OrderStatus", CASE WHEN i % 9 = 0 THEN 'URGENT' ELSE 'STANDARD' END::"OrderPriority",
             CASE WHEN i % 4 = 0 THEN NULL ELSE '2026-11-01'::date + i % 5 END, i <= ${POOL} OR i % 2 = 0, '32', 0, 0, 0, 0, (i % 40)::numeric(12, 2), CASE WHEN i % 6 = 0 THEN 'UPI' ELSE 'CASH' END,
             date_trunc('milliseconds', now()) - make_interval(mins => i % 60, days => CASE WHEN i > ${POOL} THEN i / 500 ELSE 0 END), now()
        FROM generate_series(1, ${ORDERS}) i`));
    await owner.query('ANALYZE sales_orders');
    await owner.query(`ALTER ROLE choice_order_reader PASSWORD 'paging-reader'`);
    const asOrderReader = new URL(orderUrl);
    asOrderReader.username = 'choice_order_reader';
    asOrderReader.password = 'paging-reader';
    const orders = new OrderReaderService({ get: (k: string, fallback?: string) => (k === 'ORDER_READ_DATABASE_URL' ? asOrderReader.toString() : fallback) } as any);
    // Every statement it runs, to look at its plan as the role that runs it
    const pool = (orders as any).pool;
    let ran: [string, unknown[]][] = [];
    (orders as any).pool = { query: (sql: string, params: unknown[]) => (ran.push([sql, params]), pool.query(sql, params)), end: () => pool.end() };
    const reader = new Client({ connectionString: asOrderReader.toString() });
    await reader.connect();
    const plans = new Measure(orderUrl, reader, ['sales_orders', 'order_items']);
    const within = async (what: string, run: () => Promise<any>) => {
      ran = [];
      const answer = await run();
      for (const [sql, params] of ran) {
        const s = await plans.explain(sql, params);
        console.log(`      ${what.padEnd(46)} ${String(s.rows).padStart(6)} rows ${String(s.blocks).padStart(6)} pages ${s.ms.toFixed(1).padStart(7)} ms  ${s.scans}`);
        assert.ok(s.rows <= POOL * 2 && s.blocks <= POOL * 4 && s.ms <= 250, `${what}: ${s.rows} rows, ${s.blocks} pages, ${Math.round(s.ms)} ms (${s.scans})`);
        assert.doesNotMatch(s.scans, /Seq Scan sales_orders/, what);
      }
      return answer;
    };
    const staging = Object.assign(Object.create(DispatchService.prototype), { prisma: p, staff, core, orders }) as DispatchService;
    const page = async (v: Record<string, unknown>) => staging.getStaging('CTL', await q(ListStagingQueryDto, v));
    const columns = { createdAt: 'created_at', grandTotal: 'grand_total', orderNo: 'order_no' } as const;
    for (const sortBy of ['createdAt', 'grandTotal', 'orderNo'] as const) {
      for (const sortOrder of ['asc', 'desc'] as const) {
        const want = (await reader.query(`SELECT order_id FROM v_dispatch_orders WHERE status IN ('VERIFIED', 'RETURNED_TO_DEPOT') AND company_id = 'CTL' ORDER BY CASE WHEN priority = 'URGENT' THEN 0 ELSE 1 END, wanted_by ASC NULLS LAST, ${columns[sortBy]} ${sortOrder}, order_id`)).rows.map((r) => r.order_id);
        const got: string[] = [];
        let answer: any = await page({ sortBy, sortOrder, limit: '90' });
        got.push(...answer.items.map((o: any) => o.orderId));
        while (answer.nextCursor) {
          answer = await page({ sortBy, sortOrder, limit: '90', cursor: answer.nextCursor });
          got.push(...answer.items.map((o: any) => o.orderId));
        }
        assert.deepStrictEqual(got, want, `${sortBy} ${sortOrder}`);
      }
    }
    await within('staging, page 1 and its count', () => page({}));
    await within('staging, by order number', () => page({ sortBy: 'orderNo' }));
    await within('staging, a channel and a payment mode', () => page({ channel: 'LULU', paymentMode: 'UPI' }));
    const urgent: any = await within('staging, the urgent', () => page({ priority: 'URGENT', limit: '100' }));
    assert.ok(urgent.items.length === 100 && urgent.items.every((o: any) => o.priority === 'URGENT'));
    await within('staging, by its cursor', () => page({ priority: 'STANDARD', cursor: urgent.nextCursor }));
    await within('counter pickups', async () => staging.getCounterPickups('CTL', await q(ListStagingQueryDto)));
    const first: any = await page({});
    assert.deepStrictEqual([first.pagination.totalItems, first.pagination.totalCapped], [COUNT_CAP, true]);
    assert.deepStrictEqual([((await page({ page: '2' })) as any).pagination.totalItems, ((await page({ page: '2' })) as any).pagination.totalCapped], [51, true]);
    await refused(() => page({ page: '42' }), 400, 'USE_CURSOR');
    // A cursor made for another sort, or tampered with, is not a position in this list
    await refused(() => page({ sortBy: 'orderNo', cursor: first.nextCursor }), 400, 'INVALID_CURSOR');
    for (const bad of [['URGENT', '2026-02-31', '2026-11-24T00:00:00.000Z'], ['NOT_A_PRIORITY', 'infinity', '2026-11-24T00:00:00.000Z'], [0, 'infinity', '2026-11-24T00:00:00.000Z'], ['URGENT', 'infinity', 'x']]) {
      await refused(() => page({ cursor: encodeCursor({ value: JSON.stringify(bad), id: 'o' }, 'createdAt', 'asc') }), 400, 'INVALID_CURSOR');
    }
    // The order of priorities is order-sales' declaration, not the alphabet (STANDARD < URGENT): urgent is first
    const declared = async () => (await owner.query(`SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = 'OrderPriority' ORDER BY e.enumsortorder`)).rows.map((r) => r.enumlabel);
    assert.strictEqual((await declared())[0], 'URGENT', "URGENT is the first of order-sales' enum OrderPriority: staging puts urgent orders first by it");
    // Someone adds a priority in the middle: urgent stays first, the new one comes next, and the pages go on through it
    await owner.query(`ALTER TYPE "OrderPriority" ADD VALUE IF NOT EXISTS 'HIGH' BEFORE 'STANDARD'`);
    assert.deepStrictEqual(await declared(), ['URGENT', 'HIGH', 'STANDARD']);
    await owner.query(`UPDATE sales_orders SET priority = 'HIGH' WHERE id IN (SELECT id FROM sales_orders WHERE status IN ('VERIFIED', 'RETURNED_TO_DEPOT') AND priority = 'STANDARD' ORDER BY id LIMIT 150)`);
    const followed: { id: string; priority: string }[] = [];
    let next: any = await page({ limit: '40' });
    followed.push(...next.items.map((o: any) => ({ id: o.orderId, priority: o.priority })));
    while (next.nextCursor) {
      next = await page({ limit: '40', cursor: next.nextCursor });
      followed.push(...next.items.map((o: any) => ({ id: o.orderId, priority: o.priority })));
    }
    assert.strictEqual(new Set(followed.map((o) => o.id)).size, POOL);
    const runs = followed.map((o) => o.priority).filter((p, i, all) => p !== all[i - 1]);
    assert.deepStrictEqual(runs, ['URGENT', 'HIGH', 'STANDARD'], 'urgent first, each priority together');
    assert.strictEqual(followed.filter((o) => o.priority === 'HIGH').length, 150);
    await refused(() => page({ cursor: encodeCursor({ value: JSON.stringify(['NOT_A_PRIORITY', 'infinity', '2026-11-24T00:00:00.000Z']), id: 'o' }, 'createdAt', 'asc') }), 400, 'INVALID_CURSOR');
    await orders.onModuleDestroy();
    await reader.end();
    await plans.client.$disconnect();
    await owner.query('ALTER ROLE choice_order_reader PASSWORD NULL');
    await owner.end();
  });

  await pg.end();
  await m.client.$disconnect();
  checks.report();
  process.exit(); // A check that failed may have left a connection open
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
