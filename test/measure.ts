/**
 * What a list reads, measured (the paging audit): runs it on a client that logs its statements, then runs each SELECT again
 * under EXPLAIN (ANALYZE, BUFFERS) with the very values it had, as text the server types itself, and adds up the rows its
 * scans read of the tables that grow (returned, filtered and rechecked) and the pages it touched.
 */
import * as assert from 'assert';
import { PrismaClient } from '@prisma/client';
import { Client } from 'pg';

export interface Statement {
  sql: string;
  ms: number;
  rows: number;
  blocks: number;
  scans: string;
}

export interface Bound {
  rows: number;
  blocks: number;
  ms: number;
}

export class Measure {
  /** The client the services under test are given. */
  readonly client: PrismaClient;
  private logged: { query: string; params: string }[] = [];

  constructor(url: string, private readonly pg: Client, private readonly growing: string[]) {
    const client = new PrismaClient({ datasources: { db: { url } }, log: [{ emit: 'event', level: 'query' }] });
    client.$on('query', (e) => void this.logged.push({ query: e.query, params: e.params }));
    this.client = client as PrismaClient;
  }

  /** Runs `run`, then measures every SELECT it ran. */
  async of<T>(run: () => Promise<T>): Promise<{ value: T; statements: Statement[] }> {
    this.logged = [];
    const value = await run();
    const ran = this.logged.filter((l) => /^\s*(SELECT|WITH)\b/i.test(l.query));
    const statements: Statement[] = [];
    for (const l of ran) statements.push(await this.explain(l.query, JSON.parse(l.params) as unknown[]));
    return { value, statements };
  }

  /** A statement's plan, run. */
  async explain(sql: string, values: unknown[]): Promise<Statement> {
    const { rows } = await this.pg.query({ text: `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ${sql}`, values: values.map(asText) });
    const plan = rows[0]['QUERY PLAN'][0];
    const scans: string[] = [];
    let read = 0;
    const walk = (n: any) => {
      const type: string = n['Node Type'];
      if (/Scan/.test(type) && !/Subquery|Function|CTE|Values|WorkTable/.test(type)) {
        const table: string = n['Relation Name'] ?? '';
        const rowsRead = (Number(n['Actual Rows']) + Number(n['Rows Removed by Filter'] ?? 0) + Number(n['Rows Removed by Index Recheck'] ?? 0)) * Number(n['Actual Loops']);
        scans.push(`${type} ${n['Index Name'] ?? table}`);
        if (this.growing.includes(table)) read += rowsRead;
      }
      for (const child of n.Plans ?? []) walk(child);
    };
    walk(plan.Plan);
    const blocks = Number(plan.Plan['Shared Hit Blocks'] ?? 0) + Number(plan.Plan['Shared Read Blocks'] ?? 0);
    return { sql, ms: Number(plan['Execution Time']), rows: Math.round(read), blocks, scans: scans.join(' > ') };
  }

  /** Measures a list and holds every statement of it to the bound. The line is for the report. */
  async within<T>(what: string, run: () => Promise<T>, bound: Bound): Promise<T> {
    const { value, statements } = await this.of(run);
    for (const s of statements) {
      const shown = `${what}: ${s.sql.replace(/\s+/g, ' ').slice(0, 220)} (${s.scans})`;
      assert.ok(s.rows <= bound.rows, `${s.rows} rows read, at most ${bound.rows}: ${shown}`);
      assert.ok(s.blocks <= bound.blocks, `${s.blocks} pages read, at most ${bound.blocks}: ${shown}`);
      assert.ok(s.ms <= bound.ms, `${Math.round(s.ms)} ms, at most ${bound.ms}: ${shown}`);
    }
    const worst = (pick: (s: Statement) => number) => Math.max(0, ...statements.map(pick));
    console.log(`      ${what.padEnd(58)} ${String(worst((s) => s.rows)).padStart(6)} rows ${String(worst((s) => s.blocks)).padStart(6)} pages ${worst((s) => s.ms).toFixed(1).padStart(7)} ms`);
    return value;
  }
}

/** Prisma logs a date as "2026-11-24 00:00:00 UTC", which PostgreSQL reads as it is; everything else as text it types itself. */
function asText(value: unknown): unknown {
  if (value === null || Array.isArray(value)) return Array.isArray(value) ? value.map(asText) : value;
  return String(value);
}

/**
 * Inserts with the table's plain indexes and its foreign keys dropped, and made again after (each key checked as a whole), as a
 * restore does: half a million rows are written in seconds, and no search index is left with its entries pending.
 */
export async function bulk(pg: Client, table: string, insert: () => Promise<unknown>) {
  const { rows } = await pg.query(
    `SELECT i.indexname AS name, i.indexdef AS def FROM pg_indexes i
      WHERE i.schemaname = 'public' AND i.tablename = $1 AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conname = i.indexname) AND i.indexdef NOT LIKE 'CREATE UNIQUE%'`,
    [table],
  );
  const keys = (await pg.query(`SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'f'`, [table])).rows;
  for (const k of keys) await pg.query(`ALTER TABLE ${table} DROP CONSTRAINT "${k.name}"`);
  for (const r of rows) await pg.query(`DROP INDEX "${r.name}"`);
  try {
    await insert();
  } finally {
    for (const r of rows) await pg.query(r.def);
    for (const k of keys) await pg.query(`ALTER TABLE ${table} ADD CONSTRAINT "${k.name}" ${k.def}`);
  }
}
