import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { Pool, types } from 'pg';
import { ERROR_CODES } from '../../common/constants/business.constants';

// Prisma DateTime columns are timestamp(3) without time zone holding UTC: parse them as UTC
types.setTypeParser(1114, (value: string) => new Date(`${value.replace(' ', 'T')}Z`));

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
  return pool;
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
