/**
 * The index plans of the lists, on a few rows (owner, 1 Dec 2026: the volume suites go and the proof stays small). It replaces
 * the paging audit's suite of 24 Nov 2026 (test/paging-exercise.ts, 500,000 rows a table, removed):
 *  - Index checks. Each list runs through the real service method on a Prisma client that logs what it sends (the order
 *    reader through its own pool), and every statement is EXPLAINed again with the same values, inside a transaction with
 *    SET LOCAL enable_seqscan = off: the plan must name the index the list is built on, and no table that grows may be read
 *    whole. Where the index gives the list its order, enable_sort is off too and the plan must have no Sort. A query that
 *    no longer fits its index (a cast on the column, a column order, a missing tie-breaker) fails here on 10 rows. What the
 *    other services read of this one runs as the reader role, in their own words (copied from their src: this service cannot
 *    run their code; each names its source).
 *  - The checks that are not about size, kept on a few rows with a small page: cursors that neither repeat nor skip a row
 *    among ties and while rows arrive, 400 USE_CURSOR past MAX_SKIP, INVALID_CURSOR, the count on page 1 only, the reader
 *    role's views and grants, order-sales' priorities in their declared order.
 *  Dropped with the volume: counts capped at COUNT_CAP (it takes more than 1,000 rows) and every bound on rows, pages and ms.
 *
 * Throwaway databases only: it deletes every row. The migration and the contract views applied first; order-sales' database
 * is made here, beside this one (<this database>_orders), from order-sales' own init migration and contract views, read from
 * ORDER_SALES_PRISMA_DIR (default ../choice-order-sales-service/prisma, the sibling folder), and dropped at the end:
 *
 *   INDEX_PLANS_TEST_DATABASE_URL=<url> npx ts-node test/index-plans-db.ts      (or DATABASE_URL; PLANS_SHOW=1 prints every plan)
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { Logger, ValidationPipe } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { Client } from 'pg';
import { encodeCursor } from '../src/common/dto/cursor';
import { BoundedMeta, MAX_SKIP } from '../src/common/dto/bounded-list';
import { RequestUser } from '../src/common/decorators/current-user.decorator';
import { businessToday } from '../src/common/utils/date.util';
import { OrderReaderService } from '../src/infrastructure/readers/order-reader.service';
import { ListStagingQueryDto, ListTripsQueryDto, OverrideOptionsQueryDto, TripBoardQueryDto } from '../src/modules/dispatch/dto/dispatch.dto';
import { DispatchService } from '../src/modules/dispatch/dispatch.service';
import { DispatchHistoryQueryDto, TripHistoryQueryDto } from '../src/modules/dispatch/dto/history.dto';
import { TripHistoryService } from '../src/modules/dispatch/trip-history.service';
import { MyTripsQueryDto } from '../src/modules/driver/dto/driver.dto';
import { DriverService } from '../src/modules/driver/driver.service';
import { ExpiringDocumentsQueryDto, ListVehiclesQueryDto, VehicleDatesQueryDto, VehicleHistoryQueryDto } from '../src/modules/fleet/dto/fleet.dto';
import { FleetService } from '../src/modules/fleet/fleet.service';
import { VehicleService } from '../src/modules/fleet/vehicles.service';
import { LoadingTripsQueryDto } from '../src/modules/security/dto/security.dto';
import { SecurityService } from '../src/modules/security/security.service';
import { TripCoreService } from '../src/modules/trips/trip-core.service';
import { boardTrips } from '../src/modules/trips/trip-board';
import { seedId } from '../prisma/seed-ids';
import { Checks, refused, throwawayUrl } from './db-kit';
import { COUNT_CAP, DB_GAUGES, gaugeStatement } from '../src/modules/health/metric-gauges';

Logger.overrideLogger(false);

/** An id no row has, by a readable name (D2-22b: ids are uuid columns). */
const tid = (name: string): string => seedId(`test:${name}`);
/** The id of a row made in SQL as md5(key)::uuid. */
const md5Id = (key: string): string => {
  const h = createHash('md5').update(key).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};
const V = (n: number) => md5Id(`veh-${n}`);
const USR = (n: number) => md5Id(`usr-${n}`);

const url = throwawayUrl(process.env.INDEX_PLANS_TEST_DATABASE_URL ? 'INDEX_PLANS_TEST_DATABASE_URL' : 'DATABASE_URL');
const SHOW = !!process.env.PLANS_SHOW;
const today = businessToday();
const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
const q = async <T>(metatype: new () => T, value: Record<string, unknown> = {}): Promise<T> => pipe.transform(value, { type: 'query', metatype });
/** The tables that grow without limit: no statement may read one whole. */
const GROWING = ['delivery_trips', 'trip_stops', 'trip_stop_lines', 'trip_override_logs', 'trip_audit_logs', 'vehicle_history', 'vehicle_transfers', 'vehicle_maintenance', 'vehicle_documents', 'sales_orders', 'order_items'];
const OPEN_STATUSES = ['LOADING', 'LOAD_CHECKED', 'STAGED', 'OUT_FOR_DELIVERY'];

// ------------------------------------------------------------------------------------------------- statements and their plans

interface Sent {
  sql: string;
  params: unknown[];
}

interface Plan {
  indexes: string[];
  sorts: number;
  seqScans: string[];
  scans: string;
  nodes: any[];
}

/** Prisma logs a date as "2026-11-24 00:00:00 UTC", which PostgreSQL reads as it is; everything else as text it types itself. */
function asText(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.map(asText);
  return String(value);
}

/**
 * The plan of a statement with sequential scans off (and sorts, when asked), in a transaction rolled back. With `alone`, the
 * table of those indexes has no other index in that transaction (those behind a constraint stay): the plan shows they serve it.
 */
async function planOf(client: Client, sql: string, params: unknown[], noSort = false, alone?: string[]): Promise<Plan> {
  await client.query('BEGIN');
  try {
    await client.query('SET LOCAL enable_seqscan = off');
    if (noSort) await client.query('SET LOCAL enable_sort = off; SET LOCAL enable_incremental_sort = off');
    if (alone) {
      const { rows: others } = await client.query(
        `SELECT i.indexname FROM pg_indexes i WHERE i.schemaname = 'public' AND NOT (i.indexname = ANY($1))
            AND i.tablename = (SELECT tablename FROM pg_indexes WHERE schemaname = 'public' AND indexname = $2)
            AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conname = i.indexname)`,
        [alone, alone[0]],
      );
      for (const o of others) await client.query(`DROP INDEX "${o.indexname}"`);
    }
    const { rows } = await client.query({ text: `EXPLAIN (FORMAT JSON) ${sql}`, values: params.map(asText) });
    const nodes: any[] = [];
    const walk = (n: any) => {
      nodes.push(n);
      for (const child of n.Plans ?? []) walk(child);
    };
    walk(rows[0]['QUERY PLAN'][0].Plan);
    const scans = nodes.filter((n) => /Scan/.test(n['Node Type']) && !/Subquery|Function|CTE|Values|WorkTable/.test(n['Node Type']));
    return {
      nodes,
      indexes: nodes.map((n) => n['Index Name']).filter(Boolean),
      sorts: nodes.filter((n) => /Sort/.test(n['Node Type'])).length,
      seqScans: nodes.filter((n) => n['Node Type'] === 'Seq Scan').map((n) => n['Relation Name']),
      scans: scans.map((n) => `${n['Node Type']} ${n['Index Name'] ?? n['Relation Name']}`).join(' > ') + (nodes.some((n) => /Sort/.test(n['Node Type'])) ? ' (Sort)' : ''),
    };
  } finally {
    await client.query('ROLLBACK');
  }
}

const isRead = (sql: string) => /^\s*\(?\s*(SELECT|WITH)\b/i.test(sql);
const short = (sql: string) => sql.replace(/"public"\./g, '').replace(/\s+/g, ' ').trim().slice(0, 260);

/** What a Prisma statement says from `FROM "public"."<table>"` on (its conditions and order), or null when it reads another table. */
const fromOn = (sql: string, table: string): string | null => {
  const at = sql.indexOf(`FROM "public"."${table}"`);
  return at < 0 ? null : sql.slice(at);
};
const isCount = (sql: string) => /^\s*SELECT COUNT\(\*\) FROM \(/.test(sql);
const fits = (rest: string | null, has: string[], not: string[]) => !!rest && has.every((h) => rest.includes(h)) && !not.some((n) => rest.includes(n));
/** A statement Prisma sent for rows of `table` (findMany, groupBy), whose conditions have every fragment of `has` and none of `not`. */
const rowsOf = (table: string, has: string[] = [], not: string[] = []) => (sql: string) => !isCount(sql) && fits(fromOn(sql, table), has, not);
/** A count Prisma sent over `table`, whose conditions have every fragment of `has` and none of `not`. */
const countOf = (table: string, has: string[] = [], not: string[] = []) => (sql: string) => isCount(sql) && fits(fromOn(sql, table), has, not);
/** A statement of the service's own SQL (raw, or the order reader's). */
const raw = (re: RegExp) => (sql: string) => re.test(sql);

interface Want {
  what: string;
  match: (sql: string) => boolean;
  /** The index the plan must name; several when any of them serves the read equally (with `alone`: all of them, together). */
  index: string | string[];
  /** The index gives the order: with sorts off too, the plan has no Sort. */
  noSort?: boolean;
  /**
   * More than one index fits and on 10 rows the planner may take another: the plan is made with the table's other indexes
   * dropped (rolled back), on the owner's connection, and must use these. It shows the statement fits them; it does not
   * choose for the planner.
   */
  alone?: boolean;
}

// ----------------------------------------------------------------------------------------------------------------- the seed

async function seed(pg: Client) {
  await pg.query('TRUNCATE trip_stop_lines, trip_stops, vehicle_history, vehicle_transfers, vehicle_maintenance, vehicle_documents, trip_override_logs, trip_audit_logs, delivery_trips, vehicles, yards CASCADE');
  await pg.query(`
    INSERT INTO yards (id, name, "nameKey", kind, "createdAt")
    SELECT md5('yard-' || i)::uuid, 'Yard ' || i, 'yard ' || i, CASE WHEN i = 3 THEN 'STAGING_BAY' ELSE 'PARKING' END::"YardKind", '2026-11-01T00:00:00Z'::timestamptz + make_interval(hours => i)
      FROM generate_series(1, 3) i`);
  // Six vehicles in service and a retired one
  await pg.query(`
    INSERT INTO vehicles (id, "regNumber", model, "payloadCapacity", "currentOdometer", "currentYardId", active)
    SELECT md5('veh-' || i)::uuid, 'KL-01-AB-' || lpad(i::text, 4, '0'), 'Tata Ace', 750, 1000, md5('yard-' || (1 + i % 2))::uuid, i <> 7 FROM generate_series(1, 7) i`);
  // 14 trips. 1-6 are open, one on each vehicle in service (4 is FS's); 8 and 12 cancelled; the rest closed. Three trips share each
  // instant; the odd ones are usr-1's; 7 and 9 were taken from another yard
  await pg.query(`
    INSERT INTO delivery_trips (id, "tripNumber", "companyId", "vehicleId", "driverId", "routeName", status, "assignedBy", "yardMismatch", "startedAt", "closedAt", "createdAt", "updatedAt")
    SELECT md5('trip-' || i)::uuid, 'TRIP-' || lpad(i::text, 4, '0'), CASE WHEN i IN (4, 10) THEN 'FS' ELSE 'CTL' END,
           md5('veh-' || CASE WHEN i <= 6 THEN i ELSE 1 + i % 7 END)::uuid, md5('usr-' || (1 + (i + 1) % 2))::uuid, 'Route ' || (i % 4), s.status::"TripStatus", 'usr', i IN (7, 9),
           CASE WHEN s.status IN ('LOADING', 'LOAD_CHECKED', 'STAGED') THEN NULL ELSE c.at + interval '30 minutes' END,
           CASE WHEN s.status IN ('TRIP_CLOSED', 'CANCELLED') THEN c.at + interval '5 hours' END, c.at, c.at
      FROM generate_series(1, 14) i
      CROSS JOIN LATERAL (SELECT '2026-11-20T06:00:00Z'::timestamptz - make_interval(hours => (i - 1) / 3) AS at) c
      CROSS JOIN LATERAL (SELECT CASE WHEN i <= 6 THEN (ARRAY['LOADING','LOAD_CHECKED','LOADING','STAGED','OUT_FOR_DELIVERY','LOAD_CHECKED'])[i] WHEN i IN (8, 12) THEN 'CANCELLED' ELSE 'TRIP_CLOSED' END AS status) s`);
  // Two stops on each open trip, two lines on each stop, one of them loaded
  await pg.query(`
    INSERT INTO trip_stops (id, "tripId", "orderId", priority, status, "orderNo", "customerId", "customerName", "paymentMode", "grandTotal", collectable)
    SELECT md5('stop-' || i)::uuid, md5('trip-' || (1 + (i - 1) / 2))::uuid, md5('ord-' || i)::uuid, 1 + (i - 1) % 2, 'PENDING', 'ORD-' || i, md5('cust-' || i % 3)::uuid, 'Hotel ' || i % 3, 'CREDIT', 100, 0
      FROM generate_series(1, 12) i`);
  await pg.query(`
    INSERT INTO trip_stop_lines (id, "stopId", "orderLineId", sku, "itemName", uom, qty, loaded)
    SELECT md5('line-' || i)::uuid, md5('stop-' || (1 + (i - 1) / 2))::uuid, md5('oline-' || i)::uuid, 'SKU', 'Item', 'Nos', 1, i % 2 = 0 FROM generate_series(1, 24) i`);
  // Vehicle 1's history, journeys and workshop stays (7 of each), two rows to an instant; transfers start at the half hour, as
  // the trips do, so a journey of each kind can share an instant
  await pg.query(`
    INSERT INTO vehicle_history (id, "vehicleId", "eventType", "tripId", "toYardId", "byUserId", at)
    SELECT md5('hist-' || i)::uuid, md5('veh-' || CASE WHEN i <= 7 THEN 1 ELSE 2 END)::uuid, (ARRAY['TRIP_ASSIGNED','TRIP_STARTED','TRIP_CLOSED','RELOCATED'])[1 + i % 4]::"VehicleEventType",
           md5('trip-' || (1 + i % 3))::uuid, md5('yard-1')::uuid, 'usr', '2026-11-20T06:00:00Z'::timestamptz - make_interval(hours => (i - 1) / 2)
      FROM generate_series(1, 10) i`);
  await pg.query(`
    INSERT INTO vehicle_transfers (id, "companyId", "challanNo", "vehicleId", status, "yardMismatch", "createdBy", "dispatchedAt", "receivedAt")
    SELECT md5('xfer-' || i)::uuid, 'CTL', 'CH-' || i, md5('veh-' || CASE WHEN i <= 7 THEN 1 ELSE 2 END)::uuid, CASE WHEN i = 10 THEN 'IN_TRANSIT' ELSE 'RECEIVED' END, i = 3, 'usr',
           d.at, CASE WHEN i <> 10 THEN d.at + interval '2 hours' END
      FROM generate_series(1, 10) i CROSS JOIN LATERAL (SELECT '2026-11-20T06:30:00Z'::timestamptz - make_interval(hours => (i - 1) / 2) AS at) d`);
  // The dispatch trail (0.2.0 step 5-15, the history routes): 12 entries, two to an instant. 1-7 on trip 1, the rest on trip 2; the
  // odd ones and 10 about order 1; 11 is FS's, 12 a yard's (no company)
  await pg.query(`
    INSERT INTO trip_audit_logs (id, "companyId", action, detail, "actorId", "tripId", "orderId", "yardId", at)
    SELECT md5('audit-' || i)::uuid, CASE WHEN i = 11 THEN 'FS' WHEN i = 12 THEN NULL ELSE 'CTL' END, CASE WHEN i = 12 THEN 'YARD_ADDED' ELSE 'ASSIGNED_TO_VEHICLE' END,
           'Entry ' || i, md5('usr-1')::uuid::text, CASE WHEN i = 12 THEN NULL WHEN i <= 7 THEN md5('trip-1')::uuid ELSE md5('trip-2')::uuid END,
           CASE WHEN i % 2 = 1 OR i = 10 THEN md5('ord-1')::uuid END, CASE WHEN i = 12 THEN md5('yard-1')::uuid END,
           '2026-11-20T06:00:00Z'::timestamptz - make_interval(mins => 30 * ((i - 1) / 2))
      FROM generate_series(1, 12) i`);
  await pg.query(`
    INSERT INTO vehicle_maintenance (id, "vehicleId", reason, "startedAt", "startedBy", "startOdometer", "endedAt")
    SELECT md5('maint-' || i)::uuid, md5('veh-' || CASE WHEN i <= 7 THEN 1 ELSE 2 END)::uuid, 'Service', d.at, 'usr', 100, d.at + interval '5 hours'
      FROM generate_series(1, 10) i CROSS JOIN LATERAL (SELECT '2026-11-20T06:00:00Z'::timestamptz - make_interval(days => (i - 1) / 2) AS at) d`);
  // Papers: renewals (only the latest of a kind counts), one removed, one of the retired vehicle, two running out the same day
  await pg.query(
    `INSERT INTO vehicle_documents (id, "vehicleId", kind, number, "validUntil", "createdBy", "removedAt")
     SELECT md5('doc-' || n)::uuid, md5('veh-' || v)::uuid, k::"VehicleDocumentKind", 'P-' || n, $1::date + d, 'usr', CASE WHEN removed THEN now() END
       FROM (VALUES (1, 1, 'INSURANCE', 10, false), (2, 1, 'INSURANCE', -300, false), (3, 1, 'FITNESS', -5, false), (4, 2, 'INSURANCE', 20, false),
                    (5, 2, 'INSURANCE', 400, false), (6, 2, 'PUC', 29, false), (7, 3, 'RC', 31, false), (8, 3, 'PERMIT', 0, false), (9, 7, 'INSURANCE', 1, false),
                    (10, 1, 'PUC', 3, true), (11, 1, 'PUC', 100, false), (12, 4, 'RC', 10, false)) AS x(n, v, k, d, removed)`,
    [today],
  );
  await pg.query(`
    INSERT INTO trip_override_logs (id, "companyId", "tripId", action, reason, "byUserId", at)
    SELECT md5('ovr-' || i)::uuid, CASE WHEN i % 5 = 0 THEN 'FS' ELSE 'CTL' END, md5('trip-' || i)::uuid, (ARRAY['RESEQUENCE','ADD_STOP','REMOVE_STOP','MOVE_STOP'])[1 + i % 4]::"OverrideAction", 'Reason', 'usr',
           now() - make_interval(mins => i)
      FROM generate_series(1, 10) i`);
  await pg.query('ANALYZE');
}

// --------------------------------------------------------------------------------------------------------------------- main

async function main() {
  const pg = new Client({ connectionString: url });
  await pg.connect();
  await seed(pg);
  const checks = new Checks();

  let sent: Sent[] = [];
  const p: any = new PrismaClient({ datasources: { db: { url } }, log: [{ emit: 'event', level: 'query' }] });
  p.$on('query', (e: { query: string; params: string }) => {
    let params: unknown[] = [];
    try {
      params = JSON.parse(e.params);
    } catch {
      params = [`unparsed: ${e.params}`]; // Its plan then fails, and shows the text
    }
    sent.push({ sql: e.query, params });
  });

  /**
   * Runs `run` once, then one check for each wanted index (every statement it matches names the index, and with sorts off has
   * no Sort when asked), and one that no statement reads a table that grows whole.
   */
  const plans = async (name: string, run: () => Promise<unknown>, wants: Want[], client: Client = pg, captured?: () => Sent[], owner: Client = pg) => {
    let ran: Sent[] = [];
    let failure: unknown = null;
    try {
      sent = [];
      await run();
      // Prisma reports a query just after answering it: without this pause the last statement (a page's stops) was missed now and then
      await new Promise((r) => setTimeout(r, 30));
      ran = (captured ? captured() : sent).filter((s) => isRead(s.sql));
    } catch (err) {
      failure = err;
    }
    const planned: { s: Sent; plan: Plan }[] = [];
    if (!failure) {
      for (const s of ran) {
        const plan = await planOf(client, s.sql, s.params);
        planned.push({ s, plan });
        if (SHOW) console.log(`      [${name}] ${plan.scans}\n        ${short(s.sql)}  ${JSON.stringify(s.params).slice(0, 160)}`);
      }
    }
    for (const want of wants) {
      const names = Array.isArray(want.index) ? want.index : [want.index];
      await checks.run(`index: ${name}, ${want.what}: ${names.join(want.alone ? ' and ' : ' or ')}${want.alone ? ' (alone on its table)' : ''}${want.noSort ? ', no Sort' : ''}`, async () => {
        if (failure) throw failure;
        const hits = planned.filter(({ s }) => want.match(s.sql));
        assert.ok(hits.length > 0, `no statement of ${want.what} among ${ran.length}: ${ran.map((s) => short(s.sql).slice(0, 120)).join(' | ')}`);
        for (const { s, plan } of hits) {
          const checked = want.alone ? await planOf(owner, s.sql, s.params, !!want.noSort, names) : want.noSort ? await planOf(client, s.sql, s.params, true) : plan;
          const used = want.alone ? names.every((i) => checked.indexes.includes(i)) : checked.indexes.some((i) => names.includes(i));
          assert.ok(used, `plan ${checked.scans} for ${short(s.sql)} ${JSON.stringify(s.params)}`);
          if (want.noSort) assert.strictEqual(checked.sorts, 0, `a Sort: ${checked.scans} for ${short(s.sql)}`);
        }
      });
    }
    await checks.run(`index: ${name}, no table that grows is read whole`, async () => {
      if (failure) throw failure;
      for (const { s, plan } of planned) {
        const whole = plan.seqScans.filter((t) => GROWING.includes(t));
        assert.deepStrictEqual(whole, [], `Seq Scan with sequential scans off: ${plan.scans} for ${short(s.sql)}`);
      }
    });
  };

  const staff: any = { namesOf: async () => new Map(), activeHolding: async () => [] };
  const core = new TripCoreService(p, {} as any);
  const dispatch = Object.assign(Object.create(DispatchService.prototype), {
    prisma: p,
    staff,
    core,
    orders: { pageOrders: async () => [], countOrders: async () => 0 },
    complianceView: { enabled: false },
  }) as DispatchService;
  const driver = Object.assign(Object.create(DriverService.prototype), { prisma: p, core }) as DriverService;
  const fleet = new FleetService(p, core, staff);
  const vehicles = new VehicleService(p, core, staff);
  const security = new SecurityService(p, core, {} as any, staff);
  const trail = new TripHistoryService(p, staff, core);
  const suresh = { id: USR(1), companies: ['CTL', 'FS'], permissions: [] } as unknown as RequestUser;

  // ------------------------------------------------------------------------------------- the five lists of tables that grow
  interface List {
    name: string;
    run: (v: Record<string, unknown>) => Promise<any>;
    sort: string;
    order: 'asc' | 'desc';
    id: (row: any) => string;
    /** Every row of the list, in its order, as SQL: what pages and cursors must give. */
    all: string;
    /** A row in the middle, for a cursor made there. */
    position: () => Promise<{ value: string; id: string }>;
    /** The statements of a page (page 1 with its count, and a cursor's ranges) and the index they read. */
    page: Want[];
    filters: [string, Record<string, unknown>, Want[]][];
  }
  const at = async (sql: string): Promise<{ value: string; id: string }> => {
    const [row] = (await pg.query(sql)).rows;
    return { value: row.v instanceof Date ? row.v.toISOString() : String(row.v), id: row.id };
  };
  const middle = (table: string, column: string, where: string) => () =>
    at(`SELECT "${column}" AS v, id FROM ${table} WHERE ${where} ORDER BY "${column}" DESC, id DESC OFFSET 3 LIMIT 1`);
  const trips = (has: string[], not: string[] = []) => rowsOf('delivery_trips', has, not);

  const lists: List[] = [
    {
      name: 'trips',
      sort: 'createdAt',
      order: 'desc',
      id: (r) => r.tripId,
      run: async (v) => dispatch.listTrips('CTL', await q(ListTripsQueryDto, v)),
      all: `SELECT id FROM delivery_trips WHERE "companyId" = 'CTL' ORDER BY "createdAt" DESC, id DESC`,
      position: middle('delivery_trips', 'createdAt', `"companyId" = 'CTL'`),
      page: [
        { what: 'a page', match: trips(['"companyId" = '], ['"status"', '"driverId" =', '"vehicleId" =', '."id" IN']), index: 'delivery_trips_companyId_createdAt_id_idx', noSort: true },
        { what: 'its count', match: countOf('delivery_trips', ['"companyId" = ']), index: 'delivery_trips_companyId_createdAt_id_idx', noSort: true },
        { what: 'their stops', match: rowsOf('trip_stops', ['"tripId" IN']), index: 'trip_stops_tripId_orderId_key' },
      ],
      filters: [
        ['oldest first', { sortOrder: 'asc' }, [{ what: 'a page', match: trips(['"companyId" = '], ['."id" IN']), index: 'delivery_trips_companyId_createdAt_id_idx', noSort: true }]],
        ['on the road', { status: 'OUT_FOR_DELIVERY' }, [{ what: 'a page', match: trips(['"status" ']), index: 'delivery_trips_companyId_status_createdAt_id_idx', noSort: true }]],
        ['on the bay', { status: 'LOADING,LOAD_CHECKED' }, [{ what: 'the keys of each status', match: trips(['"status" '], ['."id" IN']), index: 'delivery_trips_companyId_status_createdAt_id_idx', noSort: true }]],
        ['cancelled', { status: 'CANCELLED' }, [{ what: 'a page', match: trips(['"status" ']), index: 'delivery_trips_companyId_status_createdAt_id_idx', noSort: true }]],
        ['a driver', { driverId: USR(1) }, [{ what: 'a page', match: trips(['"driverId" = ']), index: 'delivery_trips_companyId_driverId_createdAt_id_idx', noSort: true }]],
        ['a vehicle', { vehicleId: V(1) }, [{ what: 'a page', match: trips(['"vehicleId" = ']), index: 'delivery_trips_companyId_vehicleId_createdAt_id_idx', noSort: true }]],
        ['a trip number', { search: 'TRIP-0007' }, [{ what: 'a page', match: trips(['ILIKE']), index: ['delivery_trips_trip_number_trgm', 'delivery_trips_route_name_trgm'], alone: true }]],
        ['a route', { search: 'Route 3' }, [{ what: 'a page', match: trips(['ILIKE']), index: ['delivery_trips_trip_number_trgm', 'delivery_trips_route_name_trgm'], alone: true }]],
      ],
    },
    {
      name: "the driver's own trips",
      sort: 'createdAt',
      order: 'desc',
      id: (r) => r.tripId,
      run: async (v) => driver.myTrips(suresh, await q(MyTripsQueryDto, v)),
      all: `SELECT id FROM delivery_trips WHERE "driverId" = '${USR(1)}' AND status <> 'CANCELLED' ORDER BY "createdAt" DESC, id DESC`,
      position: middle('delivery_trips', 'createdAt', `"driverId" = '${USR(1)}'`),
      page: [
        { what: 'a page', match: trips(['"driverId" = ']), index: 'delivery_trips_driverId_createdAt_id_idx', noSort: true },
        { what: 'its count', match: countOf('delivery_trips', ['"driverId" = ']), index: 'delivery_trips_driverId_createdAt_id_idx', noSort: true },
      ],
      filters: [['closed', { status: 'TRIP_CLOSED' }, [{ what: 'a page', match: trips(['"driverId" = ']), index: 'delivery_trips_driverId_createdAt_id_idx', noSort: true }]]],
    },
    {
      name: "a vehicle's history",
      sort: 'at',
      order: 'desc',
      id: (r) => r.id,
      run: async (v) => fleet.vehicleHistory(V(1), await q(VehicleHistoryQueryDto, v)),
      all: `SELECT id FROM vehicle_history WHERE "vehicleId" = '${V(1)}' ORDER BY at DESC, id DESC`,
      position: middle('vehicle_history', 'at', `"vehicleId" = '${V(1)}'`),
      page: [
        { what: 'a page', match: rowsOf('vehicle_history', ['"vehicleId" = '], ['"eventType" ', '"tripId" =']), index: 'vehicle_history_vehicleId_at_id_idx', noSort: true },
        { what: 'its count', match: countOf('vehicle_history', ['"vehicleId" = ']), index: 'vehicle_history_vehicleId_at_id_idx', noSort: true },
      ],
      filters: [
        ['oldest first', { sortOrder: 'asc' }, [{ what: 'a page', match: rowsOf('vehicle_history', ['"vehicleId" = ']), index: 'vehicle_history_vehicleId_at_id_idx', noSort: true }]],
        ['corrections', { eventType: 'RELOCATED' }, [{ what: 'a page', match: rowsOf('vehicle_history', ['"eventType" ']), index: 'vehicle_history_vehicleId_eventType_at_id_idx', noSort: true }]],
        ['one trip', { tripId: md5Id('trip-2') }, [{ what: 'a page', match: rowsOf('vehicle_history', ['"tripId" = ']), index: ['vehicle_history_vehicleId_at_id_idx', 'vehicle_history_tripId_idx'] }]],
      ],
    },
    {
      name: "a vehicle's journeys and corrections",
      sort: 'at',
      order: 'desc',
      id: (r) => `${r.kind}:${r.id}`,
      run: async (v) => fleet.vehicleLocations(V(1), await q(VehicleDatesQueryDto, v)),
      all: `
        SELECT source || ':' || id AS id FROM (SELECT 'TRIP' AS source, id, "startedAt" AS at FROM delivery_trips WHERE "vehicleId" = '${V(1)}' AND "startedAt" IS NOT NULL
          UNION ALL SELECT 'TRANSFER', id, "dispatchedAt" FROM vehicle_transfers WHERE "vehicleId" = '${V(1)}'
          UNION ALL SELECT 'CORRECTION', id, at FROM vehicle_history WHERE "vehicleId" = '${V(1)}' AND "eventType" = 'RELOCATED') u ORDER BY at DESC, source DESC, id DESC`,
      position: async () => {
        const row = await middle('vehicle_transfers', 'dispatchedAt', `"vehicleId" = '${V(1)}'`)();
        return { value: row.value, id: `TRANSFER:${row.id}` };
      },
      page: [
        { what: 'the trips of a page', match: raw(/UNION ALL/), index: 'delivery_trips_vehicleId_startedAt_id_idx' },
        { what: 'the transfers of a page', match: raw(/UNION ALL/), index: 'vehicle_transfers_vehicleId_dispatchedAt_id_idx' },
        { what: 'the corrections of a page', match: raw(/UNION ALL/), index: 'vehicle_history_vehicleId_eventType_at_id_idx' },
        { what: 'the count of its trips', match: countOf('delivery_trips', ['"vehicleId" = ']), index: 'delivery_trips_vehicleId_startedAt_id_idx', noSort: true },
        { what: 'the count of its transfers', match: countOf('vehicle_transfers', ['"vehicleId" = ']), index: 'vehicle_transfers_vehicleId_dispatchedAt_id_idx', noSort: true },
        { what: 'the count of its corrections', match: countOf('vehicle_history', ['"vehicleId" = ']), index: 'vehicle_history_vehicleId_eventType_at_id_idx', noSort: true },
        { what: 'its open trip', match: trips(['"vehicleId" IN', '"status" IN']), index: 'delivery_trips_vehicleId_status_idx' },
        { what: 'its transfer on the road', match: rowsOf('vehicle_transfers', ['"vehicleId" IN', '"status" =']), index: ['vehicle_transfers_open_idx', 'vehicle_transfers_vehicleId_status_idx'] },
      ],
      filters: [],
    },
    // The history routes (0.2.0 step 5-15): one trip's trail, the book's, one order's, each on its own index of trip_audit_logs
    {
      name: "a trip's trail",
      sort: 'at',
      order: 'desc',
      id: (r) => r.id,
      run: async (v) => trail.ofTrip('CTL', md5Id('trip-1'), await q(TripHistoryQueryDto, v)),
      all: `SELECT id FROM trip_audit_logs WHERE "tripId" = '${md5Id('trip-1')}' ORDER BY at DESC, id DESC`,
      position: middle('trip_audit_logs', 'at', `"tripId" = '${md5Id('trip-1')}'`),
      page: [
        { what: 'a page', match: rowsOf('trip_audit_logs', ['"tripId" = ']), index: 'trip_audit_logs_tripId_at_id_idx', noSort: true },
        { what: 'its count', match: countOf('trip_audit_logs', ['"tripId" = ']), index: 'trip_audit_logs_tripId_at_id_idx', noSort: true },
      ],
      filters: [['one day', { from: '2026-11-20', to: '2026-11-20' }, [{ what: 'a page', match: rowsOf('trip_audit_logs', ['"tripId" = ', '"at" >= ']), index: 'trip_audit_logs_tripId_at_id_idx', noSort: true }]]],
    },
    {
      name: "the book's dispatch trail",
      sort: 'at',
      order: 'desc',
      id: (r) => r.id,
      run: async (v) => trail.ofBook('CTL', await q(DispatchHistoryQueryDto, v)),
      all: `SELECT id FROM trip_audit_logs WHERE "companyId" = 'CTL' ORDER BY at DESC, id DESC`,
      position: middle('trip_audit_logs', 'at', `"companyId" = 'CTL'`),
      page: [
        { what: 'a page', match: rowsOf('trip_audit_logs', ['"companyId" = '], ['"orderId" = ']), index: 'trip_audit_logs_companyId_at_id_idx', noSort: true, alone: true },
        { what: 'its count', match: countOf('trip_audit_logs', ['"companyId" = '], ['"orderId" = ']), index: 'trip_audit_logs_companyId_at_id_idx', noSort: true },
      ],
      filters: [['one day', { from: '2026-11-20', to: '2026-11-20' }, [{ what: 'a page', match: rowsOf('trip_audit_logs', ['"companyId" = ', '"at" >= ']), index: 'trip_audit_logs_companyId_at_id_idx', noSort: true }]]],
    },
    {
      name: "an order's dispatch trail",
      sort: 'at',
      order: 'desc',
      id: (r) => r.id,
      run: async (v) => trail.ofBook('CTL', await q(DispatchHistoryQueryDto, { ...v, orderId: md5Id('ord-1') })),
      all: `SELECT id FROM trip_audit_logs WHERE "companyId" = 'CTL' AND "orderId" = '${md5Id('ord-1')}' ORDER BY at DESC, id DESC`,
      position: middle('trip_audit_logs', 'at', `"companyId" = 'CTL' AND "orderId" = '${md5Id('ord-1')}'`),
      page: [
        { what: 'a page', match: rowsOf('trip_audit_logs', ['"orderId" = ']), index: 'trip_audit_logs_orderId_at_id_idx', noSort: true },
        { what: 'its count', match: countOf('trip_audit_logs', ['"orderId" = ']), index: 'trip_audit_logs_orderId_at_id_idx', noSort: true },
      ],
      filters: [],
    },
    {
      name: "a vehicle's stays in the workshop",
      sort: 'startedAt',
      order: 'desc',
      id: (r) => r.id,
      run: async (v) => vehicles.maintenanceHistory(V(1), await q(VehicleDatesQueryDto, v)),
      all: `SELECT id FROM vehicle_maintenance WHERE "vehicleId" = '${V(1)}' ORDER BY "startedAt" DESC, id DESC`,
      position: middle('vehicle_maintenance', 'startedAt', `"vehicleId" = '${V(1)}'`),
      page: [
        { what: 'a page', match: rowsOf('vehicle_maintenance', ['"vehicleId" = ']), index: 'vehicle_maintenance_vehicleId_startedAt_id_idx', noSort: true },
        { what: 'its count', match: countOf('vehicle_maintenance', ['"vehicleId" = ']), index: 'vehicle_maintenance_vehicleId_startedAt_id_idx', noSort: true },
      ],
      filters: [],
    },
  ];

  for (const list of lists) {
    const want = (await pg.query(list.all)).rows.map((r) => r.id as string);
    await plans(`${list.name}, page 1 of 2 rows`, () => list.run({ limit: '2' }), list.page);
    const cursor = encodeCursor(await list.position(), list.sort, list.order);
    await plans(`${list.name}, a cursor in the middle`, () => list.run({ cursor, limit: '2' }), list.page.filter((w) => !/count/.test(w.what)));
    for (const [what, filter, wants] of list.filters) await plans(`${list.name}, ${what}`, () => list.run(filter), wants);

    await checks.run(`${list.name}: page 1 counts, a later page counts nothing, past ${MAX_SKIP} rows is 400 USE_CURSOR, a cursor in the middle has no total`, async () => {
      assert.ok(want.length >= 5, `only ${want.length} rows`);
      const first = await list.run({ limit: '2' });
      const pagination = first.pagination as BoundedMeta;
      assert.deepStrictEqual([pagination.totalItems, pagination.totalCapped, pagination.currentPage, pagination.hasNextPage, pagination.hasPrevPage], [want.length, false, 1, true, false]);
      assert.ok(first.nextCursor, 'page 1 carries the cursor');
      // Page 2 is not counted: "at least" the rows seen so far, 2 skipped and the 3 read
      const second = await list.run({ limit: '2', page: '2' });
      assert.deepStrictEqual([second.pagination.totalItems, second.pagination.totalCapped, second.pagination.hasPrevPage], [5, true, true]);
      // The deepest page by number starts at row MAX_SKIP + 1; one further is refused
      const deepest = await list.run({ page: String(MAX_SKIP / 25 + 1) });
      assert.deepStrictEqual([deepest.items.length, deepest.pagination.totalItems], [0, want.length]);
      await refused(() => list.run({ page: String(MAX_SKIP / 25 + 2) }), 400, 'USE_CURSOR');
      await refused(() => list.run({ page: '100000', limit: '100' }), 400, 'USE_CURSOR');
      const deep = await list.run({ cursor, limit: '2' });
      assert.strictEqual(deep.items.length, 2);
      assert.deepStrictEqual(deep.pagination, { limit: 2, totalItems: null });
      for (const [what, filter] of list.filters) assert.ok((await list.run(filter)).items.length > 0, `${what}: no rows`);
    });

    await checks.run(`${list.name}: following the cursor gives every row once, in order, over ties, from page 1 or after a numbered page`, async () => {
      for (const start of [1, 2]) {
        const got: string[] = [];
        let page = await list.run({ limit: '2' });
        if (start === 2) {
          got.push(...page.items.map(list.id));
          page = await list.run({ limit: '2', page: '2' });
        }
        got.push(...page.items.map(list.id));
        while (page.nextCursor) {
          page = await list.run({ limit: '2', cursor: page.nextCursor });
          got.push(...page.items.map(list.id));
        }
        assert.strictEqual(new Set(got).size, got.length, 'a row repeated');
        assert.deepStrictEqual(got, want, `from page ${start}`);
      }
    });
  }

  // ------------------------------------------------------------------- the open trips: override options, the bay, the fleet
  const open = (has: string[] = []) => raw(new RegExp(`t\\.status IN \\('LOADING', 'LOAD_CHECKED', 'STAGED', 'OUT_FOR_DELIVERY'\\)${has.map((h) => `.*${h}`).join('')}`, 's'));
  const onBay = raw(/t\.status IN \('LOADING', 'LOAD_CHECKED'\)/);
  await plans('override options, page 1 of 2 trips', async () => dispatch.overrideOptions('CTL', await q(OverrideOptionsQueryDto, { limit: '2' })), [
    { what: 'a page', match: (s) => open()(s) && !/COUNT/.test(s), index: 'delivery_trips_open_idx', noSort: true },
    { what: 'its count', match: (s) => open()(s) && /COUNT/.test(s), index: 'delivery_trips_open_idx', noSort: true },
    { what: 'their stops', match: rowsOf('trip_stops', ['"tripId" IN']), index: 'trip_stops_tripId_orderId_key' },
  ]);
  const firstOptions: any = await dispatch.overrideOptions('CTL', await q(OverrideOptionsQueryDto, { limit: '2' }));
  await plans('override options, a cursor', async () => dispatch.overrideOptions('CTL', await q(OverrideOptionsQueryDto, { limit: '2', cursor: firstOptions.nextCursor })), [
    { what: 'a page', match: (s) => open()(s) && !/COUNT/.test(s), index: 'delivery_trips_open_idx', noSort: true },
  ]);
  await plans('override options, a driver', async () => dispatch.overrideOptions('CTL', await q(OverrideOptionsQueryDto, { driverId: USR(1) })), [
    { what: 'a page', match: (s) => open(['"driverId"'])(s) && !/COUNT/.test(s), index: 'delivery_trips_open_idx', alone: true },
  ]);
  await plans('the bay, page 1 of 2 trips', async () => security.loadingTrips('CTL', await q(LoadingTripsQueryDto, { limit: '2' })), [
    { what: 'a page', match: (s) => onBay(s) && !/COUNT/.test(s), index: 'delivery_trips_loading_idx', noSort: true },
    { what: 'its count', match: (s) => onBay(s) && /COUNT/.test(s), index: 'delivery_trips_loading_idx', noSort: true },
    { what: 'their stops', match: raw(/FROM trip_stops s/), index: 'trip_stops_tripId_orderId_key' },
    { what: 'their lines', match: raw(/LEFT JOIN trip_stop_lines l/), index: 'trip_stop_lines_stopId_orderLineId_key' },
  ]);
  const firstBay: any = await security.loadingTrips('CTL', await q(LoadingTripsQueryDto, { limit: '2' }));
  await plans('the bay, a cursor', async () => security.loadingTrips('CTL', await q(LoadingTripsQueryDto, { limit: '2', cursor: firstBay.nextCursor })), [
    { what: 'a page', match: (s) => onBay(s) && !/COUNT/.test(s), index: 'delivery_trips_loading_idx', noSort: true },
  ]);
  await plans('the bay, a vehicle', async () => security.loadingTrips('CTL', await q(LoadingTripsQueryDto, { vehicleId: V(1) })), [
    { what: 'a page', match: (s) => onBay(s) && !/COUNT/.test(s), index: ['delivery_trips_loading_idx', 'delivery_trips_vehicleId_status_idx'] },
  ]);
  await plans('the assign dialog', () => dispatch.fleet(), [
    { what: 'the open trips', match: (s) => open()(s) && !/"companyId"/.test(s), index: 'delivery_trips_open_idx' },
    { what: 'the transfers on the road', match: raw(/FROM vehicle_transfers x\s+WHERE x\.status = 'IN_TRANSIT'/), index: 'vehicle_transfers_open_idx', noSort: true },
    { what: 'the papers in force', match: raw(/FROM vehicle_documents d/), index: 'vehicle_documents_vehicleId_kind_validUntil_id_idx' },
  ]);
  await plans('the board', async () => fleet.board(await q(ListVehiclesQueryDto)), [
    { what: 'each open trip', match: trips(['"vehicleId" IN', '"status" IN']), index: 'delivery_trips_vehicleId_status_idx' },
    { what: 'each transfer on the road', match: rowsOf('vehicle_transfers', ['"vehicleId" IN']), index: ['vehicle_transfers_open_idx', 'vehicle_transfers_vehicleId_status_idx'] },
    // 0.2.0 step 5-15: each counted on its partial index of the few (WHERE "yardMismatch"), in place of the whole boolean column's
    { what: 'trips from another yard', match: raw(/FROM delivery_trips WHERE "yardMismatch" LIMIT/), index: 'delivery_trips_yard_mismatch_idx', noSort: true },
    { what: 'transfers from another yard', match: raw(/FROM vehicle_transfers WHERE "yardMismatch" LIMIT/), index: 'vehicle_transfers_yard_mismatch_idx', noSort: true },
    { what: 'the yards', match: rowsOf('yards', ['"kind" = ']), index: 'yards_kind_active_createdAt_id_idx', noSort: true },
  ]);
  // 0.2.0 step 5-15, EXPLAIN both (owner's rule: an index growing data needs is replaced only with its query given a better one).
  // Before: Prisma's count bound the flag ("yardMismatch" = $1), which the whole boolean index served (the 9 Dec suite: "trips from
  // another yard: delivery_trips_yardMismatch_idx") but which proves nothing about a partial index's predicate in a generic plan.
  // After: the predicate written as the index's, on a partial index of the few rows it names
  await checks.run('Yard mismatches (5-15): the bound flag of the old count cannot use the partial index in a generic plan; the written predicate does, index only, in any plan', async () => {
    const generic = async (sql: string, types: string, args: string) => {
      await pg.query('BEGIN');
      try {
        await pg.query("SET LOCAL enable_seqscan = off; SET LOCAL plan_cache_mode = force_generic_plan");
        await pg.query(`PREPARE step515 (${types}) AS ${sql}`);
        const { rows } = await pg.query(`EXPLAIN (FORMAT JSON) EXECUTE step515 (${args})`);
        const nodes: any[] = [];
        const walk = (n: any) => { nodes.push(n); (n.Plans ?? []).forEach(walk); };
        walk(rows[0]['QUERY PLAN'][0].Plan);
        return nodes;
      } finally {
        await pg.query('ROLLBACK');
        await pg.query('DEALLOCATE ALL');
      }
    };
    for (const table of ['delivery_trips', 'vehicle_transfers']) {
      const partial = `${table}_yard_mismatch_idx`;
      const before = await generic(`SELECT COUNT(*) FROM (SELECT "${table}"."id" FROM "${table}" WHERE "${table}"."yardMismatch" = $1 ORDER BY "${table}"."yardMismatch" ASC LIMIT $2 OFFSET $3) AS "sub"`, 'boolean, bigint, bigint', 'true, 1001, 0');
      assert.ok(!before.some((n) => n['Index Name'] === partial), `${table}, before: the bound flag used ${partial}`);
      const after = await generic(`SELECT count(*)::int AS n FROM (SELECT 1 FROM ${table} WHERE "yardMismatch" LIMIT $1) m`, 'bigint', '1001');
      assert.ok(after.some((n) => n['Index Name'] === partial && n['Node Type'] === 'Index Only Scan'), `${table}, after: ${after.map((n) => `${n['Node Type']} ${n['Index Name'] ?? n['Relation Name'] ?? ''}`).join(' > ')}`);
      const { rows } = await pg.query(`SELECT indexdef FROM pg_indexes WHERE indexname = $1`, [partial]);
      assert.match(rows[0].indexdef, /WHERE "yardMismatch"$/);
      assert.strictEqual((await pg.query(`SELECT 1 FROM pg_indexes WHERE indexname = $1`, [`${table}_yardMismatch_idx`])).rowCount, 0, 'the whole boolean index is gone');
    }
  });

  await checks.run('History routes (5-15): another book\'s trip is 404 TRIP_NOT_FOUND, a malformed order id an empty page, reversed dates 400; an entry names its actor and refs', async () => {
    await refused(async () => trail.ofTrip('CTL', md5Id('trip-4'), await q(TripHistoryQueryDto)), 404, 'TRIP_NOT_FOUND');
    await refused(async () => trail.ofTrip('CTL', md5Id('trip-none'), await q(TripHistoryQueryDto)), 404, 'TRIP_NOT_FOUND');
    const none: any = await trail.ofBook('CTL', await q(DispatchHistoryQueryDto, { orderId: 'ord-1' }));
    assert.deepStrictEqual([none.items.length, none.pagination.totalItems, none.nextCursor], [0, 0, null]);
    await refused(async () => trail.ofBook('CTL', await q(DispatchHistoryQueryDto, { from: '2026-11-21', to: '2026-11-20' })), 400, 'INVALID_DATE_RANGE');
    const fs: any = await trail.ofBook('FS', await q(DispatchHistoryQueryDto));
    assert.deepStrictEqual(fs.items.map((e: any) => e.detail), ['Entry 11'], "FS's book: its own entry, never the yard's");
    const [newest] = (await trail.ofTrip('CTL', md5Id('trip-1'), await q(TripHistoryQueryDto, { limit: '1' }))).items;
    const [want] = (await pg.query(`SELECT detail, "orderId" FROM trip_audit_logs WHERE "tripId" = $1 ORDER BY at DESC, id DESC LIMIT 1`, [md5Id('trip-1')])).rows;
    assert.deepStrictEqual([newest.detail, newest.tripId, newest.orderId, newest.actorId, newest.at], [want.detail, md5Id('trip-1'), want.orderId, md5Id('usr-1'), '2026-11-20T06:00:00.000Z']);
  });

  await plans('vehicles for a transfer', () => fleet.transferVehicles(), [
    { what: 'each open trip', match: trips(['"vehicleId" IN', '"status" IN']), index: 'delivery_trips_vehicleId_status_idx' },
    { what: 'each transfer on the road', match: rowsOf('vehicle_transfers', ['"vehicleId" IN']), index: ['vehicle_transfers_open_idx', 'vehicle_transfers_vehicleId_status_idx'] },
  ]);
  await plans('the vehicles, with the paper due next', async () => fleet.listVehicles(await q(ListVehiclesQueryDto, { limit: '100' })), [
    { what: 'the papers in force', match: raw(/FROM vehicle_documents d/), index: 'vehicle_documents_vehicleId_kind_validUntil_id_idx' },
  ]);
  await plans('the papers running out', async () => vehicles.expiring(await q(ExpiringDocumentsQueryDto, { limit: '2' })), [
    { what: 'a page', match: (s) => /FROM vehicle_documents d/.test(s) && !/COUNT/.test(s), index: 'vehicle_documents_vehicleId_kind_validUntil_id_idx' },
    { what: 'its count', match: (s) => /FROM vehicle_documents d/.test(s) && /COUNT/.test(s), index: 'vehicle_documents_vehicleId_kind_validUntil_id_idx' },
  ]);
  await plans('one vehicle', () => vehicles.detail(V(1)), [
    { what: 'its open workshop stay', match: rowsOf('vehicle_maintenance', ['"vehicleId" IN']), index: ['vehicle_maintenance_vehicleId_startedAt_id_idx', 'vehicle_maintenance_endedAt_idx'] },
    { what: 'its trips counted', match: countOf('delivery_trips', ['"vehicleId" = ']), index: ['delivery_trips_vehicleId_status_idx', 'delivery_trips_vehicleId_startedAt_id_idx'] },
    { what: 'its transfers counted', match: countOf('vehicle_transfers', ['"vehicleId" = ']), index: ['vehicle_transfers_vehicleId_status_idx', 'vehicle_transfers_vehicleId_dispatchedAt_id_idx'] },
  ]);

  // A6 (5 Dec 2026): the boards, each in one answer; the security phone's badge
  const boardWants = (keys: Want): Want[] => [
    keys,
    { what: 'the trips by their ids', match: trips(['."id" IN']), index: 'delivery_trips_pkey' },
    { what: 'the stops of every trip, with their lines counted', match: raw(/FROM unnest\(.*FROM trip_stops x/s), index: 'trip_stops_tripId_orderId_key' },
    { what: 'their lines counted', match: raw(/FROM unnest\(.*FROM trip_stop_lines y/s), index: 'trip_stop_lines_stopId_orderLineId_key' },
    { what: 'the live stop counts', match: rowsOf('trip_stops', ['"tripId" IN']), index: 'trip_stops_tripId_orderId_key' },
    { what: 'the load check counts', match: raw(/LEFT JOIN trip_stop_lines l/), index: 'trip_stops_tripId_orderId_key' },
  ];
  await plans('the dispatch board, with two closed trips', async () => dispatch.board('CTL', await q(TripBoardQueryDto, { closed: '2' })), [
    ...boardWants({ what: 'the open trips', match: (s) => open(['"companyId"'])(s) && !/COUNT/.test(s), index: 'delivery_trips_open_idx', noSort: true }),
    { what: 'the last closed trips', match: trips(['"status" = '], ['."id" IN']), index: 'delivery_trips_companyId_status_createdAt_id_idx', noSort: true },
  ]);
  await plans("the gate's board", () => security.loadingBoard('CTL'), boardWants({ what: 'the trips on the bay', match: (s) => onBay(s) && !/COUNT/.test(s), index: 'delivery_trips_loading_idx', noSort: true }));
  await plans("the security phone's badge", () => security.loadingCount('CTL'), [
    { what: 'the trips loading, counted', match: raw(/t\.status = 'LOADING'/), index: 'delivery_trips_loading_idx', noSort: true },
  ]);

  await checks.run('A6: the boards answer every open trip (or the bay) with its stops summarised, the closed ones asked for, and a capped badge', async () => {
    const openIds = (await pg.query(`SELECT id FROM delivery_trips WHERE "companyId" = 'CTL' AND status IN ('LOADING','LOAD_CHECKED','STAGED','OUT_FOR_DELIVERY') ORDER BY "createdAt" DESC, id DESC`)).rows.map((r) => r.id);
    const closedIds = (await pg.query(`SELECT id FROM delivery_trips WHERE "companyId" = 'CTL' AND status = 'TRIP_CLOSED' ORDER BY "createdAt" DESC, id DESC LIMIT 2`)).rows.map((r) => r.id);
    const board: any = await dispatch.board('CTL', await q(TripBoardQueryDto, { closed: '2' }));
    assert.deepStrictEqual(board.items.map((t: any) => t.tripId), [...openIds, ...closedIds]);
    assert.strictEqual(board.truncated, false);
    const first = board.items[0];
    assert.deepStrictEqual([first.stopCount, first.stopsTruncated, first.stops.length, first.loadProgress], [2, false, 2, { loaded: 2, total: 4 }]);
    assert.deepStrictEqual(first.stops.map((s: any) => [s.priority, s.loadProgress]), [[1, { loaded: 1, total: 2 }], [2, { loaded: 1, total: 2 }]]);
    assert.deepStrictEqual([first.stops[0].papersMissing, first.stops[0].ewayBillNeeded, first.vehicle.regNumber.startsWith('KL-01-AB-')], [['INVOICE'], null, true]);
    assert.deepStrictEqual((await dispatch.board('CTL', await q(TripBoardQueryDto))).items.length, openIds.length, 'no closed trip unless asked');
    await assert.rejects(q(TripBoardQueryDto, { closed: '21' }), (e: any) => e.getStatus() === 400, 'closed: 20 at most');
    const bay = (await pg.query(`SELECT id FROM delivery_trips WHERE "companyId" = 'CTL' AND status IN ('LOADING','LOAD_CHECKED') ORDER BY status, "createdAt", id`)).rows.map((r) => r.id);
    const gate: any = await security.loadingBoard('CTL');
    assert.deepStrictEqual([gate.items.map((t: any) => t.tripId), gate.truncated], [bay, false]);
    const loading = (await pg.query(`SELECT COUNT(*)::int AS n FROM delivery_trips WHERE "companyId" = 'CTL' AND status = 'LOADING'`)).rows[0].n;
    assert.ok(loading > 0);
    assert.deepStrictEqual(await security.loadingCount('CTL'), { count: loading, capped: false });
    assert.deepStrictEqual(await security.loadingCount('NOBOOK'), { count: 0, capped: false });
    // A trip's stops past the cap: the cap's are shown, stopsTruncated says so, stopCount says how many there are
    const [cut] = await boardTrips(p, core, [openIds[0]], 1);
    assert.deepStrictEqual([cut.stops.length, cut.stopsTruncated, cut.stopCount, cut.stops[0].priority], [1, true, 2, 1]);
  });

  await checks.run('the open trips (override options, the bay, the assign dialog, the board) read the open rows only, followed by cursor', async () => {
    const follow = async (run: (cursor?: string) => Promise<any>) => {
      const got: string[] = [];
      let page = await run();
      got.push(...page.items.map((t: any) => t.tripId));
      while (page.nextCursor) {
        page = await run(page.nextCursor);
        got.push(...page.items.map((t: any) => t.tripId));
      }
      return got;
    };
    const openIds = (await pg.query(`SELECT id FROM delivery_trips WHERE "companyId" = 'CTL' AND status IN ('LOADING','LOAD_CHECKED','STAGED','OUT_FOR_DELIVERY') ORDER BY "createdAt" DESC, id DESC`)).rows.map((r) => r.id);
    const options = await dispatch.overrideOptions('CTL', await q(OverrideOptionsQueryDto));
    assert.deepStrictEqual([options.pagination.totalItems, (options.pagination as BoundedMeta).totalCapped], [openIds.length, false]);
    assert.ok(options.items.length === openIds.length && options.items.every((t: any) => t.stopCount === 2));
    assert.deepStrictEqual(await follow(async (cursor) => dispatch.overrideOptions('CTL', await q(OverrideOptionsQueryDto, { limit: '2', ...(cursor ? { cursor } : {}) }))), openIds);
    await refused(async () => dispatch.overrideOptions('CTL', await q(OverrideOptionsQueryDto, { page: '50' })), 400, 'USE_CURSOR');
    await refused(async () => dispatch.overrideOptions('CTL', await q(OverrideOptionsQueryDto, { addablePage: '50' })), 400, 'USE_CURSOR');

    const bay = (await pg.query(`SELECT id FROM delivery_trips WHERE "companyId" = 'CTL' AND status IN ('LOADING','LOAD_CHECKED') ORDER BY status, "createdAt", id`)).rows.map((r) => r.id);
    const loading = await security.loadingTrips('CTL', await q(LoadingTripsQueryDto));
    assert.deepStrictEqual([loading.items[0].orderCount, loading.items[0].linesTotal, loading.items[0].linesLoaded], [2, 4, 2]);
    assert.deepStrictEqual(await follow(async (cursor) => security.loadingTrips('CTL', await q(LoadingTripsQueryDto, { limit: '1', ...(cursor ? { cursor } : {}) }))), bay);

    const offered = await dispatch.fleet();
    assert.deepStrictEqual([offered.vehicles.length, offered.vehicles.filter((v) => v.activeTrip).length], [6, 6], 'every vehicle in service, each with its open trip');
    assert.strictEqual(offered.truncated, false, 'Q25: the assign dialog says when it is cut');
    const board = await fleet.board(await q(ListVehiclesQueryDto));
    assert.deepStrictEqual([board.mismatches, board.mismatchesCapped, board.truncated], [3, false, false]);
    assert.strictEqual((await fleet.transferVehicles()).truncated, false);
    const detail = await vehicles.detail(V(1));
    assert.deepStrictEqual([detail.journeys, detail.journeysCapped], [3 + 7, false]);
  });

  await checks.run('the papers in force and those running out are the latest of each kind, page by page', async () => {
    const want = (await pg.query(`
      SELECT p.id FROM (SELECT DISTINCT ON (d."vehicleId", d.kind) d.* FROM vehicle_documents d WHERE d."removedAt" IS NULL ORDER BY d."vehicleId", d.kind, d."validUntil" DESC, d.id DESC) p
        JOIN vehicles v ON v.id = p."vehicleId" AND v.active WHERE p."validUntil" <= $1::date + 30 ORDER BY p."validUntil", p.id`, [today])).rows.map((r) => r.id);
    assert.deepStrictEqual(want.length, 5);
    const got: string[] = [];
    for (let page = 1; page <= 4; page++) {
      const answer = await vehicles.expiring(await q(ExpiringDocumentsQueryDto, { page: String(page), limit: '2' }));
      assert.strictEqual(answer.pagination.totalItems, want.length);
      got.push(...answer.items.map((i) => i.id));
    }
    assert.deepStrictEqual(got, want);
  });

  // ------------------------------------------------------------- what the other services read, as the reader role (in their words)
  await pg.query(`ALTER ROLE choice_logistics_reader PASSWORD 'index-plans-reader'`);
  const readerUrl = new URL(url);
  readerUrl.username = 'choice_logistics_reader';
  readerUrl.password = 'index-plans-reader';
  readerUrl.search = '';
  const reader = new Client({ connectionString: readerUrl.toString() });
  await reader.connect();
  const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
  const now = new Date().toISOString();
  const tripsOpenOr = ['delivery_trips_open_idx', 'delivery_trips_companyId_status_createdAt_id_idx'];
  // [what, statement, values, index]: each statement as its service sends it today (source in the name)
  const reads: [string, string, unknown[], string | string[]][] = [
    // inventory-godown src/infrastructure/readers/logistics-reader.service.ts activeTrip (its comment cites this check)
    ['inventory: is the vehicle free?', 'SELECT trip_number FROM v_open_trips WHERE vehicle_id = $1 LIMIT 1', [V(3)], 'delivery_trips_vehicleId_status_idx'],
    // auth-staff src/infrastructure/readers/crew-reader.service.ts BUSY_TRIP_SQL
    ['auth: is the driver free?', 'SELECT trip_number FROM v_open_trips WHERE driver_id = $1 AND ($2::uuid IS NULL OR trip_id <> $2::uuid) LIMIT 1', [USR(1), null], 'delivery_trips_driverId_status_idx'],
    ['auth: the driver has no other trip', 'SELECT trip_number FROM v_open_trips WHERE driver_id = $1 AND ($2::uuid IS NULL OR trip_id <> $2::uuid) LIMIT 1', [tid('usr-nobody'), null], 'delivery_trips_driverId_status_idx'],
    // auth-staff crew-reader.service.ts CREW_TRIPS_SQL: the open trips, and the closed ones of a day
    ['auth: the crew board, open trips', `(SELECT trip_id, trip_number, status, route_name, vehicle_reg, driver_id FROM v_open_trips WHERE company_id = $1
        ORDER BY created_at DESC, trip_id DESC LIMIT $4)
      UNION ALL
      (SELECT trip_id, trip_number, status, route_name, vehicle_reg, driver_id FROM v_crew_trips
        WHERE company_id = $1 AND closed_at >= $2::timestamptz AND closed_at < $3::timestamptz AND status = 'TRIP_CLOSED'
        ORDER BY closed_at DESC, trip_id DESC LIMIT $4)
      ORDER BY trip_number
      LIMIT $4`, ['CTL', dayAgo, now, 501], tripsOpenOr],
    ['auth: the crew board, closed trips of a day', '', [], 'delivery_trips_companyId_closedAt_idx'],
    // order-sales src/infrastructure/readers/logistics-reader.service.ts, analytics dashboard.service.ts
    ['order-sales, analytics: open trips by status', 'SELECT status, trip_count FROM v_trip_status_counts WHERE company_id = $1', ['CTL'], tripsOpenOr],
    ['every book, open trips by status', 'SELECT company_id, status, trip_count FROM v_trip_status_counts', [], tripsOpenOr],
    // analytics-reporting dashboard.service.ts tripExceptions
    ['analytics: the overrides of a day', 'SELECT action, COUNT(*)::int AS total FROM v_analytics_trip_overrides WHERE company_id = $1 AND at >= $2::timestamptz AND at < $3::timestamptz GROUP BY action', ['CTL', dayAgo, now], 'trip_override_logs_companyId_at_id_idx'],
    // inventory-godown logistics-reader.service.ts vehicle() and yard()
    ['inventory: a vehicle of a transfer', 'SELECT vehicle_id, reg_number, current_yard_id FROM v_vehicles WHERE vehicle_id = $1 LIMIT 1', [V(3)], 'vehicles_pkey'],
    ['inventory: a yard of a transfer', 'SELECT yard_id, name, active, kind FROM v_yards WHERE yard_id = $1 LIMIT 1', [md5Id('yard-1')], 'yards_pkey'],
  ];
  // The closed trips of the crew board are its second part
  reads[4][1] = reads[3][1];
  reads[4][2] = reads[3][2];
  for (const [what, sql, values, index] of reads) {
    await plans(`as the reader, ${what}`, async () => {
      sent = [{ sql, params: values }];
      await reader.query(sql, values);
    }, [{ what: 'its read', match: () => true, index }], reader);
  }

  // customer-receivables src/infrastructure/readers/logistics-reader.service.ts countCollectorTrips (Q10), in the capped form a count
  // takes (COMMON.md): the trips naming a collector, by delivery_trips_companyId_collectorId_idx alone (the vehicle's LEFT JOIN is
  // removed, as vehicle_reg is not read)
  const COLLECTOR_TRIPS_SQL = 'SELECT COUNT(*) AS n FROM (SELECT 1 FROM v_crew_trips WHERE company_id = $1 AND collector_id = $2 LIMIT 1001) x';
  await plans('as the reader, receivables: the trips naming a collector, capped', async () => {
    sent = [{ sql: COLLECTOR_TRIPS_SQL, params: ['CTL', USR(2)] }];
    await reader.query(COLLECTOR_TRIPS_SQL, ['CTL', USR(2)]);
  }, [{ what: 'its read', match: () => true, index: 'delivery_trips_companyId_collectorId_idx', alone: true }], reader);

  await checks.run("the reader's views: open trips alone, the same rows and types as v_crew_trips, the counts; the vehicle's open trip on its index condition; no table", async () => {
    // The view's statuses are the index's condition, not a filter on what the vehicle has driven (the read inventory-godown cites)
    const plan = await planOf(reader, 'SELECT trip_number FROM v_open_trips WHERE vehicle_id = $1 LIMIT 1', [V(3)]);
    const scan = plan.nodes.find((n) => n['Index Name'] === 'delivery_trips_vehicleId_status_idx');
    assert.ok(scan, plan.scans);
    assert.match(String(scan['Index Cond']), /"vehicleId" = .*status = ANY \('\{LOADING,LOAD_CHECKED,STAGED,OUT_FOR_DELIVERY\}'/, String(scan['Index Cond']));
    assert.deepStrictEqual((await reader.query('SELECT current_user AS u')).rows, [{ u: 'choice_logistics_reader' }]);
    const openIds = (await pg.query(`SELECT id FROM delivery_trips WHERE status IN ('LOADING','LOAD_CHECKED','STAGED','OUT_FOR_DELIVERY') ORDER BY id`)).rows.map((r) => r.id);
    const columns = 'trip_id, company_id, trip_number, status, route_name, vehicle_reg, driver_id, security_id, closed_at, vehicle_id, collector_id';
    const seen = (await reader.query(`SELECT ${columns} FROM v_open_trips ORDER BY trip_id`)).rows;
    assert.deepStrictEqual(seen.map((r) => r.trip_id), openIds);
    assert.deepStrictEqual(seen, (await reader.query(`SELECT ${columns} FROM v_crew_trips WHERE trip_id = ANY($1::uuid[]) ORDER BY trip_id`, [openIds])).rows);
    const typesOf = async (view: string) => (await pg.query(`SELECT column_name, data_type, udt_name FROM information_schema.columns WHERE table_name = $1 ORDER BY column_name`, [view])).rows;
    assert.deepStrictEqual(await typesOf('v_open_trips'), await typesOf('v_crew_trips'));
    const counts = (await reader.query('SELECT company_id, status, trip_count FROM v_trip_status_counts ORDER BY 1, 2')).rows;
    assert.deepStrictEqual(counts, (await pg.query(`SELECT "companyId" AS company_id, status::text AS status, COUNT(*)::int AS trip_count FROM delivery_trips WHERE status::text = ANY($1) GROUP BY 1, 2 ORDER BY 1, 2`, [OPEN_STATUSES])).rows);
    await assert.rejects(reader.query('SELECT id FROM delivery_trips LIMIT 1'), /permission denied/);
    // Q10: receivables' count of a collector's trips reads delivery_trips alone (the vehicle's join removed), and counts right
    const collector = await planOf(reader, COLLECTOR_TRIPS_SQL, ['CTL', USR(2)]);
    assert.ok(!collector.nodes.some((n) => n['Relation Name'] === 'vehicles'), `the vehicles are not read: ${collector.scans}`);
    await pg.query(`UPDATE delivery_trips SET "collectorId" = $1 WHERE id = ANY($2::uuid[])`, [USR(2), [md5Id('trip-1'), md5Id('trip-4'), md5Id('trip-9')]]);
    const counted = (await reader.query(COLLECTOR_TRIPS_SQL, ['CTL', USR(2)])).rows[0].n;
    await pg.query(`UPDATE delivery_trips SET "collectorId" = NULL WHERE "collectorId" = $1`, [USR(2)]);
    assert.strictEqual(Number(counted), 2, "trip-4 is FS's");
    // The view's columns: v_open_trips has every one of v_crew_trips (created_at too, for the crew board's ordered cut)
    assert.ok(seen.every((r) => r.trip_id) && (await reader.query('SELECT created_at FROM v_crew_trips LIMIT 1')).rows.length === 1);
  });
  await reader.end();
  await pg.query('ALTER ROLE choice_logistics_reader PASSWORD NULL');

  // Last of this database's checks: it adds trips
  await checks.run('trips that arrive while the list is followed: none that was there is repeated or missed', async () => {
    const started = (await pg.query(`SELECT id FROM delivery_trips WHERE "companyId" = 'CTL' AND status = 'TRIP_CLOSED' ORDER BY "createdAt" DESC, id DESC`)).rows.map((r) => r.id as string);
    assert.ok(started.length >= 5, `only ${started.length}`);
    const got: string[] = [];
    let cursor: string | null = null;
    let n = 0;
    do {
      const page: any = await dispatch.listTrips('CTL', await q(ListTripsQueryDto, { status: 'TRIP_CLOSED', limit: '2', ...(cursor ? { cursor } : {}) }));
      got.push(...page.items.map((r: any) => r.tripId));
      cursor = page.nextCursor;
      await pg.query(`
        INSERT INTO delivery_trips (id, "tripNumber", "companyId", "vehicleId", "driverId", "routeName", status, "assignedBy", "createdAt", "updatedAt")
        SELECT md5('new-' || $1 || '-' || i)::uuid, 'NEW-' || $1 || '-' || i, 'CTL', md5('veh-2')::uuid, md5('usr-1')::uuid, 'Route', 'TRIP_CLOSED', 'usr', now(), now() FROM generate_series(1, 2) i`, [n]);
      n++;
    } while (cursor);
    const fresh = new Set((await pg.query(`SELECT id FROM delivery_trips WHERE "tripNumber" LIKE 'NEW-%'`)).rows.map((r) => r.id));
    assert.strictEqual(new Set(got).size, got.length, 'a row repeated');
    assert.deepStrictEqual(got.filter((id) => !fresh.has(id)), started);
    await pg.query(`DELETE FROM delivery_trips WHERE "tripNumber" LIKE 'NEW-%'`);
  });

  // 0.2.0 step 5-19a: each figure GET /metrics reads from this database (src/modules/health/metric-gauges.ts), explained with
  // sequential scans off and alone on its tables (the other indexes that are not unique dropped in the rolled-back transaction, so
  // a tie at ten rows cannot hide a misfit): the plan uses the indexes the figure names, by an index condition or a partial
  // index's predicate, and reads no table whole; then run as the controller sends it
  for (const gauge of DB_GAUGES) {
    const names = gauge.indexes.map((c) => c.split('|').join(' or ')).join(' and ');
    await checks.run(`index: GET /metrics ${gauge.name} reads ${names} (alone), and runs`, async () => {
      await pg.query('BEGIN');
      try {
        await pg.query(`SET LOCAL lock_timeout = '5s'`);
        const tables = [...new Set([...gauge.sql.matchAll(/FROM (\w+) WHERE/g)].map((m) => m[1]))];
        const keep = gauge.indexes.flatMap((c) => c.split('|'));
        const { rows: indexes } = await pg.query(
          `SELECT c.relname AS name, i.indpred IS NOT NULL AS partial FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
            WHERE i.indrelid = ANY($1::regclass[]) AND NOT i.indisunique AND NOT i.indisprimary`,
          [tables],
        );
        for (const { name } of indexes) if (!keep.includes(name)) await pg.query(`DROP INDEX "${name}"`);
        await pg.query('SET LOCAL enable_seqscan = off');
        const { rows } = await pg.query(`EXPLAIN (FORMAT JSON) ${gauge.sql}`, [COUNT_CAP]);
        const plan = JSON.stringify(rows[0]['QUERY PLAN']);
        for (const choice of gauge.indexes) {
          const used = choice.split('|').filter((index) => plan.includes(`"Index Name":"${index}"`));
          assert.ok(used.length > 0, `${choice} not used: ${plan}`);
          const partial = used.every((index) => indexes.find((i) => i.name === index)?.partial);
          assert.ok(partial || plan.includes('"Index Cond"'), `${choice}: no index condition: ${plan}`);
        }
        assert.ok(!plan.includes('"Node Type":"Seq Scan"'), `a table read whole: ${plan}`);
        const statement = gaugeStatement(gauge); // as the controller sends it: the cap bound at each $n
        const { rows: got } = await pg.query(statement.text, statement.values);
        assert.ok(Number.isInteger(got[0]?.n) && got[0].n >= 0, `not a count: ${JSON.stringify(got)}`);
      } finally {
        await pg.query('ROLLBACK');
      }
    });
  }
  await checks.run('GET /metrics: an outbox event not yet published, 100 s old, is counted and aged (rolled back)', async () => {
    const figure = async (suffix: string) => {
      const gauge = DB_GAUGES.find((g) => g.name.endsWith(suffix))!;
      const statement = gaugeStatement(gauge);
      return (await pg.query(statement.text, statement.values)).rows[0].n as number;
    };
    await pg.query('BEGIN');
    try {
      await pg.query(`INSERT INTO outbox_events (id, topic, key, value, "createdAt") VALUES (gen_random_uuid(), 'test.metrics', 'metrics', '{}', now() - interval '100 seconds')`);
      assert.ok((await figure('_outbox_unpublished')) >= 1);
      assert.ok((await figure('_outbox_oldest_seconds')) >= 99);
    } finally {
      await pg.query('ROLLBACK');
    }
  });

  await orderSales(pg, p, staff, core, checks, plans);

  await pg.end();
  await p.$disconnect();
  checks.report('checks passed');
  process.exit(); // A check that failed may have left a connection open
}

// --------------------------------------------------------------------------------------- order-sales: the staging pool and the counter

type Plans = (name: string, run: () => Promise<unknown>, wants: Want[], client?: Client, captured?: () => Sent[], owner?: Client) => Promise<void>;

async function orderSales(pg: Client, p: any, staff: any, core: TripCoreService, checks: Checks, plans: Plans) {
  const dir = process.env.ORDER_SALES_PRISMA_DIR ?? path.resolve(__dirname, '../../choice-order-sales-service/prisma');
  const migrations = fs.existsSync(path.join(dir, 'migrations'))
    ? fs.readdirSync(path.join(dir, 'migrations')).filter((m) => fs.existsSync(path.join(dir, 'migrations', m, 'migration.sql'))).sort()
    : [];
  const views = path.join(dir, 'sql', 'contract-views.sql');
  if (!migrations.length || !fs.existsSync(views)) {
    await checks.run('order-sales: the staging pool and the counter pickups', async () => {
      assert.fail(`order-sales' init migration and contract views are not at ${dir}: set ORDER_SALES_PRISMA_DIR to its prisma folder`);
    });
    return;
  }
  const own = new URL(url);
  const name = `${own.pathname.replace(/^\//, '')}_orders`;
  await pg.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await pg.query(`CREATE DATABASE "${name}"`);
  const orderUrl = new URL(url);
  orderUrl.pathname = `/${name}`;
  orderUrl.search = '';
  process.env.INDEX_PLANS_ORDER_DATABASE_URL = orderUrl.toString();
  const owner = new Client({ connectionString: throwawayUrl('INDEX_PLANS_ORDER_DATABASE_URL') });
  await owner.connect();
  for (const m of migrations) await owner.query(fs.readFileSync(path.join(dir, 'migrations', m, 'migration.sql'), 'utf8').replace(/\r/g, ''));
  await owner.query(fs.readFileSync(views, 'utf8').replace(/\r/g, '').replace(/\bchoice_order_db\b/g, name));

  // 14 orders: 1-10 the pool (delivery, verified or back at the depot, on no truck); 11 and 13 verified for the counter; 12
  // and 14 delivered. Urgent and standard, two dates wanted and none, totals and instants shared
  await owner.query(`
    INSERT INTO sales_orders (id, "companyId", "orderNo", channel, "seriesPrefix", "customerId", "customerName", "billingAgentId", "priceLevel", status, priority, "wantedBy", "deliveryRequired", "placeOfSupply",
           subtotal, "cgstAmount", "sgstAmount", "igstAmount", "grandTotal", "paymentMode", "createdAt", "updatedAt")
    SELECT md5('order-' || i)::uuid, 'CTL', 'ORD-' || lpad((i * 7 % 17)::text, 3, '0'), CASE WHEN i % 5 = 0 THEN 'LULU' ELSE 'RETAIL' END::"SalesChannel", 'CR', md5('cust-' || i % 3)::uuid, 'Hotel ' || i % 3, md5('usr-agent')::uuid, 'INSTITUTIONAL',
           CASE WHEN i > 10 THEN CASE WHEN i % 2 = 0 THEN 'DELIVERED' ELSE 'VERIFIED' END WHEN i % 3 = 0 THEN 'RETURNED_TO_DEPOT' ELSE 'VERIFIED' END::"OrderStatus",
           CASE WHEN i % 4 = 1 THEN 'URGENT' ELSE 'STANDARD' END::"OrderPriority", CASE WHEN i % 4 = 0 THEN NULL ELSE '2026-11-01'::date + i % 2 END, i <= 10, '32',
           0, 0, 0, 0, (i % 3)::numeric(12, 2), CASE WHEN i % 6 = 0 THEN 'UPI' ELSE 'CASH' END, '2026-11-20T06:00:00Z'::timestamptz - make_interval(mins => i % 4), now()
      FROM generate_series(1, 14) i`);
  await owner.query('ANALYZE');
  await owner.query(`ALTER ROLE choice_order_reader PASSWORD 'index-plans-reader'`);
  const asOrderReader = new URL(orderUrl.toString());
  asOrderReader.username = 'choice_order_reader';
  asOrderReader.password = 'index-plans-reader';
  const orders = new OrderReaderService({ get: (k: string, fallback?: string) => (k === 'ORDER_READ_DATABASE_URL' ? asOrderReader.toString() : fallback) } as any);
  // Every statement it runs, to plan as the role that runs it
  const pool = (orders as any).pool;
  let ran: Sent[] = [];
  (orders as any).pool = { query: (sql: string, params: unknown[]) => (ran.push({ sql, params }), pool.query(sql, params)), end: () => pool.end() };
  const reader = new Client({ connectionString: asOrderReader.toString() });
  await reader.connect();
  const staging = Object.assign(Object.create(DispatchService.prototype), { prisma: p, staff, core, orders }) as DispatchService;
  const page = async (v: Record<string, unknown>) => staging.getStaging('CTL', await q(ListStagingQueryDto, v));
  const pool10 = `status IN ('VERIFIED', 'RETURNED_TO_DEPOT') AND company_id = 'CTL' AND delivery_required AND delivery_trip_id IS NULL`;

  try {
    // The order statements, run by the order reader and planned as it (no table read whole). Their conditions are the view's raw
    // enum columns (status_key, and company and delivery), which order-sales' index of (company, delivery, status) serves; the
    // order (priority, date wanted, the sort) is no index's, so a Sort is expected. On 10 rows the planner prefers the index of
    // (company, priority), which gives the first key of that order: so the pool index is shown alone on sales_orders, on the
    // owner's connection. A text cast in place of a key column would leave it unused, and fail here
    const POOL_INDEX = 'sales_orders_companyId_deliveryRequired_status_createdAt_id_idx';
    const pageOf = raw(/FROM v_dispatch_orders WHERE status_key = ANY\(\$1\).*ORDER BY priority_key/s);
    const counted = raw(/SELECT COUNT\(\*\)::int AS total FROM \(SELECT 1 FROM v_dispatch_orders/);
    const asOrders = (name: string, run: () => Promise<unknown>, wants: Want[]) =>
      plans(name, async () => {
        ran = [];
        await run();
      }, wants, reader, () => ran, owner);
    const onPool = (what: string, match: (sql: string) => boolean): Want => ({ what, match, index: POOL_INDEX, alone: true });
    await asOrders('staging, page 1 of 3 orders and its count', () => page({ limit: '3' }), [onPool('a page', pageOf), onPool('its count', counted)]);
    await asOrders('staging, by order number', () => page({ sortBy: 'orderNo' }), [onPool('a page', pageOf)]);
    await asOrders('staging, a channel and a payment mode', () => page({ channel: 'LULU', paymentMode: 'UPI' }), [onPool('a page', pageOf)]);
    const urgent: any = await page({ priority: 'URGENT', limit: '2' });
    await asOrders('staging, the urgent', () => page({ priority: 'URGENT', limit: '2' }), [onPool('a page', pageOf)]);
    await asOrders('staging, by its cursor', () => page({ priority: 'STANDARD', cursor: urgent.nextCursor }), [onPool('a page', pageOf)]);
    await asOrders('counter pickups', async () => staging.getCounterPickups('CTL', await q(ListStagingQueryDto)), [onPool('a page', pageOf)]);
    // What staging asks of this service's own trips: is an order on an open trip here already?
    await plans('staging, the orders already on a trip here', () => page({}), [{ what: 'their stops', match: rowsOf('trip_stops', ['"orderId" IN']), index: 'trip_stops_orderId_status_idx' }]);

    await checks.run('the staging pool by cursor: every sort, both ways, over ties and orders with no date wanted', async () => {
      const columns = { createdAt: 'created_at', grandTotal: 'grand_total', orderNo: 'order_no' } as const;
      for (const sortBy of ['createdAt', 'grandTotal', 'orderNo'] as const) {
        for (const sortOrder of ['asc', 'desc'] as const) {
          const want = (await reader.query(`SELECT order_id FROM v_dispatch_orders WHERE ${pool10} ORDER BY priority_key, wanted_by ASC NULLS LAST, ${columns[sortBy]} ${sortOrder}, order_id`)).rows.map((r) => r.order_id);
          assert.strictEqual(want.length, 10);
          const seen: string[] = [];
          let answer: any = await page({ sortBy, sortOrder, limit: '3' });
          seen.push(...answer.items.map((o: any) => o.orderId));
          while (answer.nextCursor) {
            answer = await page({ sortBy, sortOrder, limit: '3', cursor: answer.nextCursor });
            seen.push(...answer.items.map((o: any) => o.orderId));
          }
          assert.deepStrictEqual(seen, want, `${sortBy} ${sortOrder}`);
        }
      }
      const urgentOnly: any = await page({ priority: 'URGENT', limit: '5' });
      assert.ok(urgentOnly.items.length === 3 && urgentOnly.items.every((o: any) => o.priority === 'URGENT'));
      const counter: any = await staging.getCounterPickups('CTL', await q(ListStagingQueryDto));
      assert.deepStrictEqual(counter.items.map((o: any) => o.orderId).sort(), [md5Id('order-11'), md5Id('order-13')].sort());
    });

    await checks.run('the staging pool: counted on page 1, a later page counts nothing, past 1,000 rows is 400 USE_CURSOR, a cursor of another sort or tampered with is 400 INVALID_CURSOR', async () => {
      const first: any = await page({ limit: '3' });
      assert.deepStrictEqual([first.pagination.totalItems, first.pagination.totalCapped], [10, false]);
      const second: any = await page({ limit: '3', page: '2' });
      assert.deepStrictEqual([second.pagination.totalItems, second.pagination.totalCapped], [3 + 4, true]);
      await refused(() => page({ page: '42' }), 400, 'USE_CURSOR');
      await refused(() => page({ sortBy: 'orderNo', cursor: first.nextCursor }), 400, 'INVALID_CURSOR');
      for (const bad of [['URGENT', '2026-02-31', '2026-11-24T00:00:00.000Z'], ['NOT_A_PRIORITY', 'infinity', '2026-11-24T00:00:00.000Z'], [0, 'infinity', '2026-11-24T00:00:00.000Z'], ['URGENT', 'infinity', 'x']]) {
        await refused(() => page({ cursor: encodeCursor({ value: JSON.stringify(bad), id: tid('order-x') }, 'createdAt', 'asc') }), 400, 'INVALID_CURSOR');
      }
    });

    await checks.run("order-sales' priorities in their declared order: urgent first, and a priority added in the middle pages where it is declared", async () => {
      // The order of priorities is order-sales' declaration, not the alphabet (STANDARD < URGENT): urgent is first
      const declared = async () => (await owner.query(`SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = 'OrderPriority' ORDER BY e.enumsortorder`)).rows.map((r) => r.enumlabel);
      assert.strictEqual((await declared())[0], 'URGENT', "URGENT is the first of order-sales' enum OrderPriority: staging puts urgent orders first by it");
      await owner.query(`ALTER TYPE "OrderPriority" ADD VALUE IF NOT EXISTS 'HIGH' BEFORE 'STANDARD'`);
      assert.deepStrictEqual(await declared(), ['URGENT', 'HIGH', 'STANDARD']);
      await owner.query(`UPDATE sales_orders SET priority = 'HIGH' WHERE id IN (SELECT id FROM sales_orders WHERE status IN ('VERIFIED', 'RETURNED_TO_DEPOT') AND "deliveryRequired" AND priority = 'STANDARD' ORDER BY id LIMIT 3)`);
      const followed: { id: string; priority: string }[] = [];
      let next: any = await page({ limit: '2' });
      followed.push(...next.items.map((o: any) => ({ id: o.orderId, priority: o.priority })));
      while (next.nextCursor) {
        next = await page({ limit: '2', cursor: next.nextCursor });
        followed.push(...next.items.map((o: any) => ({ id: o.orderId, priority: o.priority })));
      }
      assert.strictEqual(new Set(followed.map((o) => o.id)).size, 10);
      const runs = followed.map((o) => o.priority).filter((pr, i, all) => pr !== all[i - 1]);
      assert.deepStrictEqual(runs, ['URGENT', 'HIGH', 'STANDARD'], 'urgent first, each priority together');
      assert.strictEqual(followed.filter((o) => o.priority === 'HIGH').length, 3);
      await refused(() => page({ cursor: encodeCursor({ value: JSON.stringify(['NOT_A_PRIORITY', 'infinity', '2026-11-24T00:00:00.000Z']), id: tid('order-x') }, 'createdAt', 'asc') }), 400, 'INVALID_CURSOR');
    });
  } finally {
    await orders.onModuleDestroy();
    await reader.end();
    await owner.query('ALTER ROLE choice_order_reader PASSWORD NULL');
    await owner.end();
    await pg.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
