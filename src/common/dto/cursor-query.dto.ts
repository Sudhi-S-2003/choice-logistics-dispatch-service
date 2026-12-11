import { BadRequestException } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { assertShallow, boundedMeta, boundedTotal, ListPagination } from './bounded-list';
import { decodeCursor, encodeCursor } from './cursor';
import { PaginationQueryDto } from './pagination.dto';

/**
 * A list that also pages by keyset (AGENT.md §3.3). `cursor` is the previous page's `nextCursor`; sending it with `page`
 * is refused. Every page, numbered or not, carries `nextCursor`, so a caller starts on page 1 and follows the cursor. Such a
 * list is read by boundedList, or, when its order is more than a column and the id, by compositeKeyset below.
 */
export class CursorPaginationQueryDto extends PaginationQueryDto {
  @IsOptional()
  @Transform(({ value, obj }) => {
    if (value !== undefined && obj?.page !== undefined) {
      throw new BadRequestException({ error: 'CURSOR_WITH_PAGE', message: 'Send page or cursor, not both' });
    }
    return value;
  })
  @IsString()
  @MaxLength(512)
  @Matches(/^[A-Za-z0-9_-]+$/)
  cursor?: string;
}

/** A cursor's instant, as toISOString writes it: anything else in a cursor is not one of ours. */
export const isInstant = (value: unknown): boolean =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && !Number.isNaN(new Date(value).getTime());

/** One value of a composite position: text as the column prints, a number, or a boolean. */
export type KeyValue = string | number | boolean;

/** The envelope of one page read in a service's own SQL, as boundedList's: limit + 1 rows were asked for and `fetched` came. */
export async function pageEnvelope<V>(query: CursorPaginationQueryDto, items: V[], fetched: number, nextCursor: string | null, countUpTo: (take: number) => Promise<number>) {
  const pagination: ListPagination = query.cursor ? { limit: query.limit, totalItems: null } : boundedMeta(query, await boundedTotal(query, fetched, countUpTo));
  return { items, pagination, nextCursor };
}

/**
 * A keyset over several columns, for a raw row comparison: (a, b, id) > ($1, $2, $3::uuid) starts an index scan at the position
 * however many rows share a value, where an OR would read the ties. The cursor's value is the columns' values as a JSON
 * array; its id is the row's. Pages, depth and totals are boundedList's.
 */
export function compositeKeyset(query: CursorPaginationQueryDto, sortBy: string, sortOrder: 'asc' | 'desc', columns: number) {
  if (!query.cursor) assertShallow(query);
  let position: { values: KeyValue[]; id: string } | null = null;
  if (query.cursor) {
    const { value, id } = decodeCursor(query.cursor, sortBy, sortOrder);
    let values: unknown = null;
    try {
      values = JSON.parse(String(value));
    } catch {
      values = null;
    }
    const ok = Array.isArray(values) && values.length === columns && values.every((v) => ['string', 'number', 'boolean'].includes(typeof v));
    if (!ok) throw new BadRequestException({ error: 'INVALID_CURSOR', message: 'The cursor is not valid' });
    position = { values: values as KeyValue[], id };
  }
  return {
    position,
    skip: position ? 0 : query.skip,
    take: query.limit + 1,
    /**
     * `keys` are the limit + 1 rows read, each with its id and its columns' values; `items` the views of the first limit;
     * `countUpTo` counts the list, at most the rows it is told to, as the page is found: on the page's own index.
     */
    async respond<V>(keys: { id: string; values: KeyValue[] }[], items: V[], countUpTo: (take: number) => Promise<number>) {
      const last = keys[Math.min(keys.length, query.limit) - 1];
      const nextCursor = keys.length > query.limit && last ? encodeCursor({ value: JSON.stringify(last.values), id: last.id }, sortBy, sortOrder) : null;
      return pageEnvelope(query, items, keys.length, nextCursor, countUpTo);
    },
  };
}
