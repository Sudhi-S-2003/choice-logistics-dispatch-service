import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { Pool, types } from 'pg';
import { ERROR_CODES } from '../../common/constants/business.constants';
import { noRowForNonUuid } from '../../common/utils/uuidv7.util';

/*
 * The pg-reader pattern (P9, choice-doc plans/DATES-AND-TIME.md section 12), the same in every service:
 *  - DATE (1082) stays YYYY-MM-DD text: a business date is never a JS Date (pg would make it local midnight).
 *  - timestamptz (1184) is a Date, by pg's own parser, which reads the offset: an instant.
 *  - timestamp without time zone (1114), which no view should return once every instant is timestamptz, is read as the UTC
 *    it holds, never as the machine's local time.
 *  - Instants are passed to SQL as ISO strings with ::timestamptz.
 * The parsers belong to the pg module, so they hold for every pool in the process.
 */
types.setTypeParser(types.builtins.DATE, (value: string) => value);
types.setTypeParser(types.builtins.TIMESTAMP, (value: string) => new Date(`${value.replace(' ', 'T')}Z`));

/**
 * Read-only pg pool onto another service's contract views (AGENT.md §3.5).
 */
export function createReadPool(logger: Logger, connectionString: string | undefined, appName: string, max: number): Pool {
  const pool = new Pool({
    connectionString,
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 3_000,
    // 2 s: the reader role's own default, set by its owner (contract-views.sql). PgBouncer passes no startup setting,
    // so the limit lives in PostgreSQL. This is only the client's own wait, a little longer
    query_timeout: 3_000,
    application_name: appName,
  });
  pool.on('error', (err) => logger.error(`Read pool error: ${err.message}`));
  return noRowForNonUuid(pool, logger);
}

const logger = new Logger('ContractViewReader');

export async function readQuery<T>(pool: Pool, source: string, sql: string, params: unknown[]): Promise<T[]> {
  try {
    const { rows } = await pool.query(sql, params);
    return rows as T[];
  } catch (err: any) {
    logger.error(`${source} read failed: ${err.message}`);
    throw new ServiceUnavailableException({
      error: ERROR_CODES.DOWNSTREAM_UNAVAILABLE,
      message: `${source} is temporarily unavailable`,
    });
  }
}

export { Pool };
