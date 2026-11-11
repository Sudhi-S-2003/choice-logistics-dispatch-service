import { BadRequestException } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { cursorPage, decodeCursor, keysetWhere, orderByKeyset } from './cursor';
import { buildPaginatedResponse, PaginationQueryDto } from './pagination.dto';

/**
 * A list that also pages by keyset (AGENT.md §3.3). `cursor` is the previous page's `nextCursor`; sending it with `page`
 * is refused. Every page, numbered or not, carries `nextCursor`, so a caller starts on page 1 and follows the cursor.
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

/** How a keyset sort column's cursor value is turned back into a filter value. */
export type KeysetKind = 'date' | 'decimal' | 'number';

/**
 * The order, extra where and take for one list request, built only from the cursor.ts helpers. The order is the same on
 * both paths (sort, then id in the same direction), so the last row of a numbered page continues as a cursor.
 * `kind` is null when the sort column cannot be walked by keyset (a document number with no [companyId, col, id] index):
 * then a cursor is refused and pages carry no nextCursor.
 */
export function keysetList(query: CursorPaginationQueryDto, sortBy: string, sortOrder: 'asc' | 'desc', kind: KeysetKind | null) {
  if (query.cursor && !kind) {
    throw new BadRequestException({ error: 'INVALID_CURSOR', message: `A cursor cannot follow the ${sortBy} sort; use page` });
  }
  const cast = kind === 'date' ? (v: string | number) => new Date(String(v)) : (v: string | number) => v;
  const position = query.cursor ? decodeCursor(query.cursor, sortBy, sortOrder) : null;
  const valueOf = (row: Record<string, unknown>): string | number | null => {
    const value = row[sortBy];
    if (value === null || value === undefined) return null;
    if (value instanceof Date) return value.toISOString();
    return typeof value === 'number' ? value : String(value);
  };
  return {
    byCursor: position !== null,
    where: position ? keysetWhere(sortBy, position, sortOrder, cast) : {},
    orderBy: orderByKeyset(sortBy, sortOrder) as any[],
    skip: position ? 0 : query.skip,
    take: query.limit + 1,
    /** The rows of this page out of the limit + 1 fetched. */
    pageRows<R>(rows: R[]): R[] {
      return rows.slice(0, query.limit);
    },
    /**
     * The response from the limit + 1 fetched rows and the views of pageRows(rows): the cursor envelope (totalItems null),
     * or the numbered one, which also carries nextCursor. `total` is only counted on the numbered path.
     */
    respond<R extends { id: string }, V>(rows: R[], items: V[], total: number | null) {
      const page = cursorPage(rows, query.limit, sortBy, sortOrder, (row) => valueOf(row as unknown as Record<string, unknown>));
      const nextCursor = kind ? page.nextCursor : null;
      if (position) return { items, pagination: page.pagination, nextCursor };
      return { ...buildPaginatedResponse(items, total ?? 0, query.page, query.limit), nextCursor };
    },
  };
}
