import { CursorPaginationQueryDto } from '../../../common/dto/cursor-query.dto';
import { BusinessDate, FilterId } from '../../../common/dto/list-query';

/**
 * GET /dispatch/history and GET /dispatch/trips/:id/history (0.2.0 step 5-15): the dispatch trail newest first, a page or a cursor
 * at a time (bounded-list.ts).
 */
export class TripHistoryQueryDto extends CursorPaginationQueryDto {
  // Business dates on the entry's time, inclusive
  @BusinessDate()
  from?: string;

  @BusinessDate()
  to?: string;
}

export class DispatchHistoryQueryDto extends TripHistoryQueryDto {
  // One order's dispatch trail (trip_audit_logs_orderId_at_id_idx): assigned, loaded, released, delivered, moved
  @FilterId()
  orderId?: string;
}
