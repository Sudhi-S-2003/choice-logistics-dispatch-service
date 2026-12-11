/**
 * P9, the date and time standard (choice-doc plans/DATES-AND-TIME.md section 12): the date module against every case of the shared
 * case file test/fixtures/dates.golden.json (byte-identical in every service and the web), the start-up check of BUSINESS_TIME_ZONE,
 * the same answers whatever the process zone, the two logistics bugs of section 5 (B1, B4), and a scan of src for the patterns
 * the standard bans (the services have no ESLint). No database, Redis or Kafka. `npm run test:zones` runs it under the five
 * process zones of section 8.
 *
 *   npx ts-node test/dates-exercise.ts
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { createHash } from 'crypto';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';
import { spawnSync } from 'child_process';
import { HttpException } from '@nestjs/common';
import { types } from 'pg';
import { Prisma } from '@prisma/client';
import * as dates from '../src/common/utils/date.util';
import { calendarYear } from '../src/common/utils/business-dates';
import { OrderReaderService } from '../src/infrastructure/readers/order-reader.service';
import { DocumentsService } from '../src/modules/documents/documents.service';
import '../src/infrastructure/readers/pg-reader';

const results: [string, boolean, string?][] = [];
async function check(name: string, run: () => void | Promise<void>) {
  try {
    await run();
    results.push([name, true]);
  } catch (err: any) {
    results.push([name, false, err?.message ?? String(err)]);
  }
}

const ROOT = process.cwd();
const GOLDEN_PATH = join(ROOT, 'test', 'fixtures', 'dates.golden.json');
const goldenBytes = readFileSync(GOLDEN_PATH);
const golden = JSON.parse(goldenBytes.toString('utf8'));
/** The case file's SHA-256: every copy (each service, the web) must hash to this. */
const GOLDEN_SHA256 = 'f97e786d8f210315b5e278b51272ffb29bbd3a26ba537310c6043b4abd30ac25';
const ZONES = ['UTC', 'Asia/Kolkata', 'America/Los_Angeles', 'Pacific/Kiritimati', 'Pacific/Pago_Pago'];
const iso = (d: Date | undefined | null) => (d ? d.toISOString() : null);

/** A 400 with this error code, as the module answers a malformed date or range. */
function refuses400(run: () => unknown, code: string) {
  try {
    run();
  } catch (err: any) {
    assert.ok(err instanceof HttpException, `expected an HTTP refusal, got ${err?.message}`);
    assert.strictEqual(err.getStatus(), 400);
    assert.strictEqual((err.getResponse() as any).error, code);
    return;
  }
  throw new Error(`expected 400 ${code}`);
}

/** Runs `work` with process.env.TZ set to each zone in turn: Node reads TZ again when it changes. */
function inEachProcessZone(work: (zone: string) => void) {
  const start = process.env.TZ;
  try {
    for (const zone of ZONES) {
      process.env.TZ = zone;
      work(zone);
    }
  } finally {
    if (start === undefined) delete process.env.TZ;
    else process.env.TZ = start;
  }
}

// ---------------------------------------------------------------------------------------------------------------------------
// The scan: patterns the standard bans in service code (section 6), with comments taken out first
// ---------------------------------------------------------------------------------------------------------------------------

const BANNED: { name: string; pattern: RegExp }[] = [
  { name: "an instant's UTC date: toISOString().slice(0, 10)", pattern: /\.toISOString\(\)\s*\.(slice|substring|substr)\(\s*0\s*,\s*10\s*\)/ },
  { name: "an instant's UTC date: toISOString().split('T')", pattern: /\.toISOString\(\)\s*\.split\(\s*['"]T['"]\s*\)/ },
  { name: 'new Date() read as today', pattern: /new Date\(\s*\)\s*\.(get[A-Z]\w*|toLocale\w*|toDateString)\(/ },
  { name: "the machine's zone: a local getter", pattern: /\.get(FullYear|Month|Date|Day|Hours|Minutes|Seconds|Milliseconds)\(\)/ },
  { name: "the machine's zone: getTimezoneOffset", pattern: /getTimezoneOffset\(/ },
  // toLocaleString itself is left alone: amounts and counts use it ('en-IN' grouping). A Date's toLocaleString is not told
  // apart from a number's here; the formats live in the module
  { name: 'a date or time locale format outside the date module', pattern: /\.toLocale(Date|Time)String\(/ },
  { name: 'the old offset setting', pattern: /BUSINESS_TIMEZONE_OFFSET_MINUTES|BUSINESS_TZ_OFFSET|\bOFFSET_MS\b/ },
  { name: 'a fixed +05:30 offset', pattern: /[+-]05:?30\b/ },
  { name: '330 used as an offset', pattern: /\b330\b/ },
  { name: 'IST midnight or noon written in UTC (T18:30, T06:30)', pattern: /T(18|06|6):30/ },
  { name: "new Date('YYYY-MM-DD'): a date parsed as UTC midnight", pattern: /new Date\(\s*(['"`])\d{4}-\d{2}-\d{2}\1\s*\)/ },
  { name: 'Date.parse', pattern: /\bDate\.parse\(/ },
  { name: "'Asia/Kolkata' written outside the date module", pattern: /Asia\/Kolkata/ },
];

/** Where a rule does not apply yet, and why. Each entry must still match something, or it is removed. */
const ALLOWED: { file: string; name: string; why: string }[] = [
  { file: 'src/common/utils/date.util.ts', name: "'Asia/Kolkata' written outside the date module", why: 'the default of BUSINESS_TIME_ZONE' },
];

/** The SQL files (the init, the contract views): no zone written in them, and no offset as an interval (section 12.2). */
function sqlFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sqlFiles(path) : name.endsWith('.sql') ? [path] : [];
  });
}
const SQL_BANNED: { name: string; pattern: RegExp }[] = [
  { name: 'a zone name written in SQL', pattern: /'(Asia|America|Europe|Africa|Australia|Pacific|Indian|Atlantic|Etc)\/[A-Za-z_+-]+'/ },
  { name: 'an offset written as an interval', pattern: /interval\s+'\s*\d+\s*(hour|hours|minute|minutes)\b/i },
  { name: 'a fixed +05:30 offset', pattern: /[+-]05:?30\b/ },
];

/** The code of a TypeScript file with its comments blanked (line numbers kept). */
function codeOf(text: string): string {
  const noBlocks = text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  return noBlocks
    .split('\n')
    .map((line) => line.replace(/(^|[^:'"`\\])\/\/.*$/, '$1'))
    .join('\n');
}

function scanText(text: string): { name: string; line: number; text: string }[] {
  const found: { name: string; line: number; text: string }[] = [];
  codeOf(text)
    .split('\n')
    .forEach((line, i) => {
      for (const rule of BANNED) if (rule.pattern.test(line)) found.push({ name: rule.name, line: i + 1, text: line.trim() });
    });
  return found;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sourceFiles(path) : name.endsWith('.ts') ? [path] : [];
  });
}

async function main() {
  console.log(`Process time zone: ${process.env.TZ ?? '(not set)'}; business zone: ${dates.BUSINESS_ZONE}`);

  await check('the case file is plain JSON with LF line endings, its sections in order, and the bytes every copy must have', () => {
    assert.ok(!goldenBytes.includes(13), 'no carriage return');
    assert.strictEqual(goldenBytes[goldenBytes.length - 1], 10, 'ends with a newline');
    assert.deepStrictEqual(Object.keys(golden), [
      'about', 'version', 'businessDateOf', 'businessToday', 'startOfBusinessDay', 'dayRange', 'dayRangeErrors', 'daysBetween', 'addDays', 'addMonths',
      'weekStart', 'monthStart', 'financialYearOf', 'wallClock', 'formatBusinessDate', 'formatInstant', 'isRealDate', 'parseInstant', 'dbDate', 'timeZones',
    ]);
    assert.strictEqual(golden.version, 1);
    assert.strictEqual(createHash('sha256').update(goldenBytes).digest('hex'), GOLDEN_SHA256, 'the file differs from the shared copy');
  });

  await check('BUSINESS_ZONE is BUSINESS_TIME_ZONE, Asia/Kolkata when unset', () => {
    assert.strictEqual(process.env.BUSINESS_TIME_ZONE ?? 'Asia/Kolkata', 'Asia/Kolkata', 'run the cases with the default zone');
    assert.strictEqual(dates.BUSINESS_ZONE, 'Asia/Kolkata');
  });

  await check('businessDateOf: every instant of the file in UTC, Asia/Kolkata and America/New_York, given as a Date, a string or a Temporal.Instant', () => {
    for (const c of golden.businessDateOf) {
      for (const [zone, date] of Object.entries(c.dates)) {
        assert.strictEqual(dates.businessDateOf(c.instant, zone), date, `${c.instant} in ${zone} (${c.note})`);
        const moment = dates.parseInstant(c.instant);
        assert.strictEqual(dates.businessDateOf(moment, zone), date, `${c.instant} as a Date in ${zone}`);
        assert.strictEqual(dates.businessDateOf(Temporal.Instant.fromEpochMilliseconds(moment.getTime()), zone), date, `${c.instant} as a Temporal.Instant in ${zone}`);
      }
      assert.strictEqual(dates.businessDateOf(c.instant), c.dates['Asia/Kolkata'], `${c.instant} in the business zone`);
    }
  });

  await check('businessToday, startOfBusinessDay and wallClock: every case', () => {
    for (const c of golden.businessToday) assert.strictEqual(dates.businessToday(c.zone, c.now), c.date, `${c.now} in ${c.zone}`);
    for (const c of golden.startOfBusinessDay) assert.strictEqual(dates.startOfBusinessDay(c.date, c.zone).toISOString(), c.instant, `${c.date} in ${c.zone}`);
    for (const c of golden.wallClock) assert.deepStrictEqual(dates.wallClock(c.zone, c.now), { date: c.date, minutes: c.minutes }, `${c.now} in ${c.zone}`);
    // Today now, as one moment shared by the caller
    const now = new Date();
    assert.strictEqual(dates.businessToday(undefined, now), dates.businessDateOf(now));
  });

  await check('dayRange: inclusive dates as a half-open range of instants, a 23- and a 25-hour day, open ends; 400 for a backwards or malformed range', () => {
    for (const c of golden.dayRange) {
      const range = dates.dayRange(c.from ?? undefined, c.to ?? undefined, c.zone);
      assert.deepStrictEqual({ gte: iso(range.gte), lt: iso(range.lt) }, { gte: c.gte, lt: c.lt }, c.note);
      assert.deepStrictEqual(Object.keys(range).sort(), [...(c.gte ? ['gte'] : []), ...(c.lt ? ['lt'] : [])].sort(), `${c.note}: only the ends given`);
    }
    for (const c of golden.dayRangeErrors) refuses400(() => dates.dayRange(c.from ?? undefined, c.to ?? undefined), c.error);
  });

  await check('calendar arithmetic and periods: daysBetween, addDays, addMonths (month ends), weekStart (Monday), monthStart, financialYearOf', () => {
    for (const c of golden.daysBetween) assert.strictEqual(dates.daysBetween(c.from, c.to), c.days, `${c.from} to ${c.to}`);
    for (const c of golden.addDays) assert.strictEqual(dates.addDays(c.date, c.days), c.result, `${c.date} + ${c.days} days`);
    for (const c of golden.addMonths) assert.strictEqual(dates.addMonths(c.date, c.months), c.result, `${c.date} + ${c.months} months`);
    for (const c of golden.weekStart) assert.strictEqual(dates.weekStart(c.date), c.result, `${c.date}: ${c.note}`);
    for (const c of golden.monthStart) assert.strictEqual(dates.monthStart(c.date), c.result, c.date);
    for (const c of golden.financialYearOf) assert.deepStrictEqual(dates.financialYearOf(c.date), { label: c.label, start: c.start, end: c.end }, c.date);
  });

  await check('formats: "22 Nov 2026" and "22 Nov 2026, 3:35 pm", month names from a fixed table (Sep, not the locale data\'s Sept)', () => {
    for (const c of golden.formatBusinessDate) assert.strictEqual(dates.formatBusinessDate(c.date), c.text, c.date);
    for (const c of golden.formatInstant) assert.strictEqual(dates.formatInstant(c.instant, c.zone), c.text, `${c.instant} in ${c.zone}`);
    assert.strictEqual(dates.formatInstant('2026-11-22T10:05:00.000Z'), '22 Nov 2026, 3:35 pm', 'the business zone by default');
  });

  await check('strict parsing: YYYY-MM-DD real dates only; RFC 3339 instants with their offset only; anything else 400 INVALID_DATE', () => {
    for (const s of golden.isRealDate.valid) {
      assert.strictEqual(dates.isRealDate(s), true, s);
      assert.strictEqual(dates.parseBusinessDate(s), s);
    }
    for (const s of golden.isRealDate.invalid) {
      assert.strictEqual(dates.isRealDate(s), false, JSON.stringify(s));
      refuses400(() => dates.parseBusinessDate(s), 'INVALID_DATE');
    }
    for (const bad of [null, undefined, 20261122, new Date()]) assert.strictEqual(dates.isRealDate(bad), false, String(bad));
    for (const c of golden.parseInstant.valid) assert.strictEqual(dates.parseInstant(c.input).toISOString(), c.instant, c.input);
    for (const s of golden.parseInstant.invalid) refuses400(() => dates.parseInstant(s), 'INVALID_DATE');
  });

  await check('the Prisma edge: toDbDate is UTC midnight of the day, fromDbDate reads it back (and takes YYYY-MM-DD text as it is); null stays null', () => {
    for (const c of golden.dbDate) {
      assert.strictEqual(dates.toDbDate(c.date).toISOString(), c.db);
      assert.strictEqual(dates.fromDbDate(new Date(dates.toDbDate(c.date).getTime())), c.date);
      assert.strictEqual(dates.fromDbDate(c.date), c.date);
    }
    assert.strictEqual(dates.fromDbDate(null), null);
    assert.strictEqual(dates.fromDbDate(undefined), null);
  });

  await check('time zones: IANA names only, decided by Temporal; offsets, abbreviations and unknown names refused', () => {
    for (const zone of golden.timeZones.valid) assert.strictEqual(dates.isTimeZone(zone), true, zone);
    for (const zone of golden.timeZones.invalid) assert.strictEqual(dates.isTimeZone(zone), false, JSON.stringify(zone));
    // Why Temporal decides: Intl's list leaves out the business zone's own name and UTC
    // (Intl.supportedValuesOf is ES2022; the services compile for ES2021)
    const listed: string[] = (Intl as any).supportedValuesOf('timeZone');
    assert.ok(!listed.includes('Asia/Kolkata') && listed.includes('Asia/Calcutta'), 'Intl lists CLDR names (Asia/Calcutta)');
  });

  await check('BUSINESS_TIME_ZONE at start-up: an IANA name is taken (spelled as Temporal spells it); an offset, an abbreviation or an unknown name stops the service', () => {
    const startWith = (zone: string | undefined) => {
      const env: NodeJS.ProcessEnv = { ...process.env, TS_NODE_TRANSPILE_ONLY: 'true' };
      if (zone === undefined) delete env.BUSINESS_TIME_ZONE;
      else env.BUSINESS_TIME_ZONE = zone;
      return spawnSync(process.execPath, ['-r', 'ts-node/register', '-e', "console.log(require('./src/common/utils/date.util').BUSINESS_ZONE)"], { cwd: ROOT, env, encoding: 'utf8' });
    };
    for (const [zone, expected] of [[undefined, 'Asia/Kolkata'], ['', 'Asia/Kolkata'], ['America/New_York', 'America/New_York'], ['asia/kolkata', 'Asia/Kolkata'], ['UTC', 'UTC']] as const) {
      const run = startWith(zone);
      assert.strictEqual(run.status, 0, `${zone}: ${run.stderr}`);
      assert.strictEqual(run.stdout.trim(), expected, String(zone));
    }
    for (const zone of ['IST', '+05:30', '330', 'Nowhere/City']) {
      const run = startWith(zone);
      assert.notStrictEqual(run.status, 0, `${zone} must not start`);
      assert.match(run.stderr, new RegExp(`BUSINESS_TIME_ZONE "${zone.replace('+', '\\+')}" is not an IANA time zone name such as Asia/Kolkata: the service does not start`));
    }
  });

  await check('the same answers in every process zone: the module never reads the machine\'s zone', () => {
    const answers = () =>
      JSON.stringify([
        golden.businessDateOf.map((c: any) => dates.businessDateOf(c.instant, 'Asia/Kolkata')),
        golden.startOfBusinessDay.map((c: any) => dates.startOfBusinessDay(c.date, c.zone).toISOString()),
        golden.formatInstant.map((c: any) => dates.formatInstant(c.instant, c.zone)),
        golden.wallClock.map((c: any) => dates.wallClock(c.zone, c.now)),
        dates.toDbDate('2026-11-22').toISOString(),
        dates.fromDbDate(new Date(Date.UTC(2026, 10, 22))),
      ]);
    const first = answers();
    inEachProcessZone((zone) => assert.strictEqual(answers(), first, zone));
  });

  await check('logistics\' own extra on the module: the trip number\'s calendar year is the business date\'s year', () => {
    inEachProcessZone(() => {
      assert.strictEqual(calendarYear(new Date('2026-12-31T18:29:59.999Z')), '2026', '31 Dec in the business zone');
      assert.strictEqual(calendarYear(new Date('2026-12-31T18:30:00.000Z')), '2027', '1 Jan in the business zone, still 31 Dec in UTC');
    });
  });

  await check('B1: an order\'s wanted-by DATE reaches the trip as the same YYYY-MM-DD, in every process zone (it was a day early east of UTC)', () => {
    const toOrder = (OrderReaderService.prototype as any).toOrder as (r: any) => { wantedBy: string | null };
    const parseDate = types.getTypeParser(types.builtins.DATE, 'text');
    inEachProcessZone((zone) => {
      // Every money column toOrder reads (extra_charges and round_off came with 0.1.0), so only the date is under test
      const row = { wanted_by: parseDate('2026-11-22'), grand_total: '100.00', extra_charges: '0.00', round_off: '0.00', amount_received: '0', line_count: '1' };
      assert.strictEqual(toOrder(row).wantedBy, '2026-11-22', zone);
      assert.strictEqual(toOrder({ ...row, wanted_by: null }).wantedBy, null, zone);
    });
  });

  await check('B4: the trip manifest sends "Released" as the instant itself, whatever the process zone, for document-render-service to print on the business zone\'s clock (0.2.0 D2-48)', async () => {
    // The data sent to the render service, from a stand-in for it. The printed form ("22 Nov 2026, 12:30 am") is the render
    // service's, proved by its harness at 23:30 and 00:15 IST
    const sentFor = async (releasedAt: Date | null) => {
      let sent: any;
      const at = new Date('2026-11-21T10:00:00.000Z');
      const trip = {
        id: 'trip-1', companyId: 'CTL', tripNumber: 'TRIP-2026-0012', status: releasedAt ? 'OUT_FOR_DELIVERY' : 'LOAD_CHECKED', routeName: 'East', driverId: 'drv-1', collectorId: null, loadCheckedBy: null,
        vehicle: { regNumber: 'KL-07-AB-1234', model: 'Tata Ace', payloadCapacity: new Prisma.Decimal(750) }, releasedAt, createdAt: at, updatedAt: at,
        stops: [{ status: 'PENDING', priority: 1, orderNo: 'SO-1', invoiceNo: null, ewayBill: null, einvoice: null, customerName: 'A', customerAddress: null, customerPhone: null, customerGstin: null, customerStateCode: null, lines: [], grandTotal: new Prisma.Decimal(1), extraCharges: new Prisma.Decimal(0), paymentMode: 'CASH', collectable: new Prisma.Decimal(1), updatedAt: at }],
      };
      const service = new DocumentsService(
        { findCompanyTripOrThrow: async () => trip } as any,
        { sellerOf: async () => ({ name: 'Test Company' }) } as any,
        { findPeople: async () => new Map([['drv-1', { id: 'drv-1', name: 'Driver One (Driver)' }]]) } as any,
        { render: async (_t: string, req: any) => ((sent = req), { pdf: Buffer.alloc(0), fileName: 'x.pdf', pages: 1 }) } as any,
      );
      await service.manifest({ id: 'drv-1', permissions: [] }, 'trip-1', 'CTL');
      return sent.data;
    };
    const start = process.env.TZ;
    try {
      for (const zone of ZONES) {
        process.env.TZ = zone;
        // 19:00 UTC on 21 Nov is 12:30 am on 22 Nov in the business zone: the instant goes as it is, never a local date
        assert.strictEqual((await sentFor(new Date('2026-11-21T19:00:00.000Z'))).releasedAt, '2026-11-21T19:00:00.000Z', zone);
        const loading = await sentFor(null);
        assert.strictEqual(loading.releasedAt, null, zone);
        assert.strictEqual(loading.kind, 'LOADING_LIST', zone);
        assert.strictEqual(loading.createdAt, '2026-11-21T10:00:00.000Z', zone);
      }
    } finally {
      if (start === undefined) delete process.env.TZ;
      else process.env.TZ = start;
    }
  });

  await check('the pg-reader pattern: a DATE stays YYYY-MM-DD text, a timestamptz is the instant it names, a timestamp is read as UTC; in every process zone', () => {
    inEachProcessZone((zone) => {
      assert.strictEqual(types.getTypeParser(types.builtins.DATE, 'text')('2026-11-22'), '2026-11-22', zone);
      const tz = types.getTypeParser(types.builtins.TIMESTAMPTZ, 'text')('2026-11-21 18:30:00.123+00') as Date;
      assert.strictEqual(tz.toISOString(), '2026-11-21T18:30:00.123Z', zone);
      assert.strictEqual((types.getTypeParser(types.builtins.TIMESTAMPTZ, 'text')('2026-11-22 00:00:00+05:30') as Date).toISOString(), '2026-11-21T18:30:00.000Z', zone);
      assert.strictEqual((types.getTypeParser(types.builtins.TIMESTAMP, 'text')('2026-11-21 18:30:00.123') as Date).toISOString(), '2026-11-21T18:30:00.123Z', zone);
    });
    // Every read pool takes its Pool from the pg-reader
    for (const path of sourceFiles(join(ROOT, 'src', 'infrastructure', 'readers'))) {
      const text = readFileSync(path, 'utf8');
      if (path.endsWith('pg-reader.ts')) continue;
      assert.doesNotMatch(text, /from 'pg'/, `${relative(ROOT, path)} imports pg itself`);
    }
  });

  await check('SQL: no zone name and no interval offset in prisma/**/*.sql; the views hold no business day, so no business_time_zone(); the init sets the database to UTC', () => {
    const findings = sqlFiles(join(ROOT, 'prisma')).flatMap((path) =>
      readFileSync(path, 'utf8')
        .split('\n')
        .flatMap((line, i) => SQL_BANNED.filter((r) => r.pattern.test(line.replace(/--.*$/, ''))).map((r) => `${relative(ROOT, path).replace(/\\/g, '/')}:${i + 1} ${r.name}: ${line.trim()}`)),
    );
    assert.deepStrictEqual(findings, []);
    // Section 12.2 gives business_time_zone() to a database that needs the zone in SQL. These views pass instants through and
    // derive no day: a view that starts to (a ::date, now(), CURRENT_DATE, AT TIME ZONE) needs the stub and the script first
    const views = readFileSync(join(ROOT, 'prisma', 'sql', 'contract-views.sql'), 'utf8')
      .split('\n')
      .map((line) => line.replace(/--.*$/, ''))
      .join('\n');
    for (const [what, pattern] of [['a ::date cast', /::date\b/i], ['now()', /\bnow\(\)/i], ['CURRENT_DATE', /\bcurrent_date\b/i], ['AT TIME ZONE', /\bat time zone\b/i]] as const) {
      assert.doesNotMatch(views, pattern, `the views now use ${what}: add business_time_zone() (section 12.2)`);
    }
    const init = readdirSync(join(ROOT, 'prisma', 'migrations')).filter((d) => !d.endsWith('.toml'));
    assert.deepStrictEqual(init.length, 1, 'one migration folder');
    const initSql = readFileSync(join(ROOT, 'prisma', 'migrations', init[0], 'migration.sql'), 'utf8');
    assert.ok(initSql.includes(`DO $$ BEGIN EXECUTE format('ALTER DATABASE %I SET timezone TO %L', current_database(), 'UTC'); END $$;`), 'the init sets the database zone');
    assert.doesNotMatch(initSql, /TIMESTAMP\(3\)(?!\s*WITH)/, 'every instant is timestamptz');
  });

  await check('the readers bind instants as ISO text with ::timestamptz', () => {
    const reader = readFileSync(join(ROOT, 'src', 'infrastructure', 'readers', 'order-reader.service.ts'), 'utf8');
    assert.match(reader, /created_at >= \$\{bind\(filter\.range\.gte\.toISOString\(\)\)\}::timestamptz/);
    assert.match(reader, /created_at < \$\{bind\(filter\.range\.lt\.toISOString\(\)\)\}::timestamptz/);
  });

  await check('the scan: no banned date pattern in src, apart from the listed exceptions, each still needed', () => {
    // The scanner catches what it must, and leaves comments and plain instants alone
    const caught = (snippet: string) => scanText(snippet).map((f) => f.name);
    for (const [snippet, rule] of [
      ['const d = at.toISOString().slice(0, 10);', BANNED[0].name],
      ["const d = at.toISOString().split('T')[0];", BANNED[1].name],
      ['const y = new Date().getFullYear();', BANNED[2].name],
      ['const h = when.getHours();', BANNED[3].name],
      ['const o = new Date().getTimezoneOffset();', BANNED[4].name],
      ["const s = when.toLocaleDateString('en-IN');", BANNED[5].name],
      ['const m = Number(process.env.BUSINESS_TIMEZONE_OFFSET_MINUTES);', BANNED[6].name],
      ["const at = `${d}T00:00:00+05:30`;", BANNED[7].name],
      ['const ms = 330 * 60 * 1000;', BANNED[8].name],
      ["const noon = `${d}T06:30:00.000Z`;", BANNED[9].name],
      ["const d = new Date('2026-11-22');", BANNED[10].name],
      ["const t = Date.parse(s);", BANNED[11].name],
      ["const z = 'Asia/Kolkata';", BANNED[12].name],
    ] as const) {
      assert.ok(caught(snippet).includes(rule), `${snippet} -> ${rule}`);
    }
    assert.deepStrictEqual(caught('// toISOString().slice(0, 10) in a comment\nconst at = new Date(); /* T06:30 */ const url = "https://x.example/a";'), []);
    assert.deepStrictEqual(caught('createdAt: new Date().toISOString(),'), [], 'an instant is fine');

    const findings = sourceFiles(join(ROOT, 'src')).flatMap((path) => {
      const file = relative(ROOT, path).replace(/\\/g, '/');
      return scanText(readFileSync(path, 'utf8')).map((f) => ({ file, ...f }));
    });
    const allowed = (f: { file: string; name: string }) => ALLOWED.some((a) => a.file === f.file && a.name === f.name);
    const banned = findings.filter((f) => !allowed(f));
    assert.deepStrictEqual(banned.map((f) => `${f.file}:${f.line} ${f.name}: ${f.text}`), []);
    for (const a of ALLOWED) assert.ok(findings.some((f) => f.file === a.file && f.name === a.name), `the exception for ${a.file} (${a.name}) is no longer needed: remove it`);
  });

  for (const [name, ok, detail] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `\n      ${detail}` : ''}`);
  const passed = results.filter(([, ok]) => ok).length;
  console.log(`\n${passed} of ${results.length} checks passed`);
  process.exitCode = passed === results.length ? 0 : 1;
}

void main();
