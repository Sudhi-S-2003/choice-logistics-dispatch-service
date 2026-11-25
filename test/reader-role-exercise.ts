/**
 * What the other services may read of this one, as they read it: as the reader role, on a real PostgreSQL. Every other suite runs
 * as the owner, to whom everything is allowed, so a view without its GRANT passes all of them and fails on staging. Here:
 *
 *  - every view of prisma/sql/contract-views.sql is read as the reader (and needs whatever its functions need);
 *  - no base table is, and nothing is written, through a view or otherwise.
 *
 * The same file in inventory-godown-service and logistics-dispatch-service, but for the two names below. A throwaway database
 * only, with the migration and the contract views applied; its rows are not touched:
 *
 *   READER_TEST_DATABASE_URL=<url of the owner> npx ts-node test/reader-role-exercise.ts
 */
import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';

const READER = 'choice_logistics_reader';
const URL_VARIABLE = 'READER_TEST_DATABASE_URL';

const url = process.env[URL_VARIABLE];
if (!url || !/(scratch|throwaway|tmp|temp|test)/i.test(new URL(url).pathname) || (new URL(url).port || '5432') === '5432') {
  console.error(`Set ${URL_VARIABLE} to a throwaway database, never on port 5432.`);
  process.exit(2);
}

const DENIED = '42501'; // insufficient_privilege

async function main() {
  const pg = new Client({ connectionString: url });
  await pg.connect();
  const failures: string[] = [];
  let passed = 0;
  const check = async (name: string, run: () => Promise<unknown>) => {
    try {
      await run();
      passed += 1;
      console.log(`PASS  ${name}`);
    } catch (err: any) {
      failures.push(name);
      console.log(`FAIL  ${name}\n      ${err?.code ?? ''} ${err?.message}`);
    }
  };
  /** The statement's error code as the reader, or null when it is allowed. Nothing it does is kept. */
  const refusedAs = async (sql: string): Promise<string | null> => {
    await pg.query('BEGIN');
    try {
      await pg.query(sql);
      return null;
    } catch (err: any) {
      return err.code;
    } finally {
      await pg.query('ROLLBACK');
    }
  };

  const version = (await pg.query('SHOW server_version')).rows[0].server_version as string;
  const owner = (await pg.query('SELECT current_user AS u')).rows[0].u as string;
  // From PostgreSQL 16 the role that made another is its admin, not a member of it: SET ROLE needs the membership, kept to this run
  await pg.query(`GRANT ${READER} TO CURRENT_USER WITH SET TRUE, INHERIT FALSE`);
  const listed = (await pg.query(`SELECT c.relname AS name, c.relkind AS kind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f') ORDER BY 1`)).rows as { name: string; kind: string }[];
  const tables = listed.filter((r) => ['r', 'p', 'f'].includes(r.kind)).map((r) => r.name);
  const views = listed.filter((r) => ['v', 'm'].includes(r.kind)).map((r) => r.name);
  const sequences = listed.filter((r) => r.kind === 'S').map((r) => r.name);
  const inFile = [...new Set([...readFileSync(join(process.cwd(), 'prisma', 'sql', 'contract-views.sql'), 'utf8').replace(/--.*$/gm, '').matchAll(/CREATE (?:OR REPLACE )?(?:MATERIALIZED )?VIEW\s+(\w+)/gi)].map((m) => m[1]))];

  await pg.query(`SET ROLE ${READER}`);
  try {
    await check(`signed in as ${READER} (PostgreSQL ${version}): no superuser, owner of nothing`, async () => {
      assert.deepStrictEqual((await pg.query('SELECT current_user AS u')).rows, [{ u: READER }]);
      assert.notStrictEqual(owner, READER);
      const { rows } = await pg.query(`SELECT r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb, (SELECT COUNT(*)::int FROM pg_class c WHERE c.relowner = r.oid) AS owns FROM pg_roles r WHERE r.rolname = current_user`);
      assert.deepStrictEqual(rows, [{ rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false, owns: 0 }]);
    });

    await check(`the database has exactly the ${inFile.length} views of the contract`, async () => {
      assert.ok(inFile.length > 0);
      assert.deepStrictEqual(views, [...inFile].sort());
    });

    for (const view of inFile) {
      await check(`reads ${view}`, async () => {
        const { rows, fields } = await pg.query(`SELECT * FROM ${view} LIMIT 1`);
        assert.ok(rows.length <= 1 && fields.length > 0);
      });
    }

    await check(`reads none of the ${tables.length} tables, nor a column or a count of one`, async () => {
      assert.ok(tables.length > 10);
      for (const t of tables) {
        assert.strictEqual(await refusedAs(`SELECT 1 FROM "${t}" LIMIT 1`), DENIED, t);
        assert.strictEqual(await refusedAs(`SELECT COUNT(*) FROM "${t}"`), DENIED, t);
      }
    });

    await check('writes nothing: no table, no view, no sequence, no object of its own', async () => {
      for (const t of tables) for (const sql of [`DELETE FROM "${t}"`, `TRUNCATE "${t}"`, `LOCK TABLE "${t}"`]) assert.strictEqual(await refusedAs(sql), DENIED, sql);
      for (const v of inFile) {
        const code = await refusedAs(`DELETE FROM ${v}`);
        assert.ok(code === DENIED || code === '55000', `${v}: ${code}`); // 55000: a view that cannot be written at all
      }
      for (const s of sequences) assert.strictEqual(await refusedAs(`SELECT nextval('"${s}"')`), DENIED, s);
      assert.strictEqual(await refusedAs('CREATE TABLE reader_was_here (id INTEGER)'), DENIED);
      assert.strictEqual(await refusedAs(`CREATE OR REPLACE VIEW ${inFile[0]} AS SELECT 1 AS one`), DENIED);
    });
  } finally {
    await pg.query('RESET ROLE');
    await pg.query(`REVOKE ${READER} FROM CURRENT_USER GRANTED BY CURRENT_USER`);
    await pg.end();
  }
  console.log(`\n${passed} of ${passed + failures.length} passed`);
  process.exitCode = failures.length ? 1 : 0;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
