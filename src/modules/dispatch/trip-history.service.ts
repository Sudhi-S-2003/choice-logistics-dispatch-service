import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { boundedList } from '../../common/dto/bounded-list';
import { buildPaginatedResponse } from '../../common/dto/pagination.dto';
import { dayRange } from '../../common/utils/date.util';
import { isUuid } from '../../common/utils/uuidv7.util';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { StaffReaderService } from '../../infrastructure/readers/staff-reader.service';
import { TripCoreService } from '../trips/trip-core.service';
import { DispatchHistoryQueryDto, TripHistoryQueryDto } from './dto/history.dto';

const ENTRY_SELECT = {
  id: true, action: true, detail: true, actorId: true, tripId: true, fromTripId: true, orderId: true, vehicleId: true, yardId: true, transferId: true, at: true,
} satisfies Prisma.TripAuditLogSelect;

/**
 * The dispatch trail in trip_audit_logs (0.2.0 step 5-15, LISTS-AND-QUERIES section 5: an audit index with no reader gets its
 * history route). analytics' activity log copies these rows by time only (v_activity_logistics on [at, id]) and the dashboard's
 * yard mismatches by action ([action, at]), never by trip, order or book, so these routes are the readers of the other three:
 *  - one trip's trail: trip_audit_logs_tripId_at_id_idx (a stop moved here from another trip is on that trip's trail too);
 *  - the book's trail: trip_audit_logs_companyId_at_id_idx; one order's: trip_audit_logs_orderId_at_id_idx (its company checked).
 * Yard and vehicle entries, which both books share, have no company: they are on the vehicle's own history (GET /fleet).
 * Newest first by the keyset (at, id); the first page counts up to 1,000, a later one goes by its cursor (bounded-list.ts).
 */
@Injectable()
export class TripHistoryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly staff: StaffReaderService,
    private readonly core: TripCoreService,
  ) {}

  /** Another book's trip is the same 404 TRIP_NOT_FOUND as an unknown id. */
  async ofTrip(companyId: string, tripId: string, query: TripHistoryQueryDto) {
    await this.core.findCompanyTripOrThrow(tripId, companyId);
    return this.page({ tripId }, query);
  }

  async ofBook(companyId: string, query: DispatchHistoryQueryDto) {
    // An order id that is no uuid names no row: an empty page, not a database error
    if (query.orderId && !isUuid(query.orderId)) return { ...buildPaginatedResponse([], 0, query.page, query.limit), nextCursor: null };
    return this.page(query.orderId ? { orderId: query.orderId, companyId } : { companyId }, query);
  }

  private async page(where: Prisma.TripAuditLogWhereInput, query: TripHistoryQueryDto) {
    // The business days from the start of `from` to the end of `to` (400 INVALID_DATE_RANGE when reversed)
    const at = query.from || query.to ? dayRange(query.from, query.to) : undefined;
    const { rows, pagination, nextCursor } = await boundedList(
      query,
      { sortBy: 'at', sortOrder: 'desc', date: true },
      { ...where, ...(at ? { at } : {}) } as Prisma.TripAuditLogWhereInput,
      (args) => this.prisma.tripAuditLog.findMany({ ...args, select: ENTRY_SELECT }),
      (args) => this.prisma.tripAuditLog.count({ ...args }),
    );
    const names = await this.staff.namesOf(rows.map((r) => r.actorId));
    return {
      items: rows.map((r) => ({
        id: r.id,
        action: r.action,
        detail: r.detail,
        actorId: r.actorId,
        actorName: names.get(r.actorId) ?? null,
        tripId: r.tripId,
        fromTripId: r.fromTripId,
        orderId: r.orderId,
        vehicleId: r.vehicleId,
        yardId: r.yardId,
        transferId: r.transferId,
        at: r.at.toISOString(),
      })),
      pagination,
      nextCursor,
    };
  }
}
