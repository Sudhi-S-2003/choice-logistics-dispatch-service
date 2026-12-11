import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsInt,
  IsNumber,
  IsArray,
  ArrayMinSize,
  ArrayMaxSize,
  ValidateNested,
  Min,
  Max,
  MaxLength,
  Matches,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { BadRequestException } from '@nestjs/common';
import { TripStatus } from '@prisma/client';
import { CursorPaginationQueryDto } from '../../../common/dto/cursor-query.dto';
import { BusinessDate, CsvIn, FilterId, SearchText, SortBy, SortOrder } from '../../../common/dto/list-query';

export const MAX_STOPS_PER_TRIP = 40;

export class ManifestStopDto {
  @IsString()
  @IsNotEmpty()
  orderId: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  priority: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(9999999999)
  extraCharges?: number;
}

export class CreateTripDto {
  @IsString()
  @IsNotEmpty()
  vehicleId: string;

  @IsString()
  @IsNotEmpty()
  driverId: string;

  @IsString()
  @IsNotEmpty()
  routeName: string;

  // Who receives the driver's cash at trip close; omitted or null = the billing counter
  @IsOptional()
  @IsString()
  collectorId?: string | null;

  @IsOptional()
  @IsString()
  stagingBayId?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_STOPS_PER_TRIP)
  @ValidateNested({ each: true })
  @Type(() => ManifestStopDto)
  stops: ManifestStopDto[];
}

const TRIP_SORT = ['createdAt'] as const;
const STAGING_SORT = ['createdAt', 'grandTotal', 'orderNo'] as const;

/** The most closed trips the dispatch board shows beside the open ones (GET /dispatch/board?closed=). */
export const BOARD_CLOSED_MAX = 20;

/** GET /dispatch/board: the open trips, and the last `closed` closed ones (0 to BOARD_CLOSED_MAX, none by default). */
export class TripBoardQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(BOARD_CLOSED_MAX)
  closed: number = 0;
}

export class ListTripsQueryDto extends CursorPaginationQueryDto {
  // One or more TripStatus values, comma-separated
  @CsvIn(Object.values(TripStatus))
  status?: string[];

  @FilterId()
  driverId?: string;

  @FilterId()
  vehicleId?: string;

  // The trips an order is on, or was on before it moved
  @FilterId()
  orderId?: string;

  // Matches trip number or route name
  @SearchText()
  search?: string;

  // Trip creation date, inclusive business dates
  @BusinessDate()
  from?: string;

  @BusinessDate()
  to?: string;

  @SortBy(TRIP_SORT)
  sortBy: (typeof TRIP_SORT)[number] = 'createdAt';

  @SortOrder()
  sortOrder: 'asc' | 'desc' = 'desc';
}

/**
 * The override dialogs always list open trips, newest first, so status and sort are refused rather than ignored. page, limit
 * and cursor page the trips; addablePage, addableLimit and addableCursor page the orders that can be added (addableLimit
 * defaults to limit).
 */
export class OverrideOptionsQueryDto extends CursorPaginationQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100000)
  addablePage?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  addableLimit?: number;

  /** The addable orders' `addableNextCursor`; with addablePage it is refused. */
  @IsOptional()
  @Transform(({ value, obj }) => {
    if (value !== undefined && obj?.addablePage !== undefined) {
      throw new BadRequestException({ error: 'CURSOR_WITH_PAGE', message: 'Send addablePage or addableCursor, not both' });
    }
    return value;
  })
  @IsString()
  @MaxLength(512)
  @Matches(/^[A-Za-z0-9_-]+$/)
  addableCursor?: string;

  @FilterId()
  driverId?: string;

  @FilterId()
  vehicleId?: string;

  // Matches trip number or route name
  @SearchText()
  search?: string;

  // Trip creation date, inclusive business dates
  @BusinessDate()
  from?: string;

  @BusinessDate()
  to?: string;
}

export class ListStagingQueryDto extends CursorPaginationQueryDto {
  // Matches order number, invoice number or customer name
  @SearchText()
  search?: string;

  @FilterId()
  customerId?: string;

  @CsvIn(['URGENT', 'STANDARD'])
  priority?: string[];

  @CsvIn(['CASH', 'UPI', 'CREDIT'])
  paymentMode?: string[];

  @CsvIn(['INSTITUTIONAL', 'RETAIL', 'LULU'])
  channel?: string[];

  // Order creation date, inclusive business dates
  @BusinessDate()
  from?: string;

  @BusinessDate()
  to?: string;

  // Urgent orders always come first; this orders within each priority
  @SortBy(STAGING_SORT)
  sortBy: (typeof STAGING_SORT)[number] = 'createdAt';

  @SortOrder()
  sortOrder: 'asc' | 'desc' = 'asc';
}

export class ResequenceStopDto {
  @IsString()
  @IsNotEmpty()
  orderId: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  priority: number;
}

export class ResequenceTripDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_STOPS_PER_TRIP)
  @ValidateNested({ each: true })
  @Type(() => ResequenceStopDto)
  stops: ResequenceStopDto[];

  @IsOptional()
  @IsString()
  reason?: string;
}

// Reasons are optional in the schema so a blank one yields 422 OVERRIDE_REASON_REQUIRED
export class AddStopDto {
  @IsString()
  @IsNotEmpty()
  orderId: string;

  @IsOptional()
  @IsString()
  reason?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(9999999999)
  extraCharges?: number;
}

export class RemoveStopDto {
  @IsOptional()
  @IsString()
  reason?: string;
}

export class MoveStopDto {
  @IsString()
  @IsNotEmpty()
  toTripId: string;

  @IsOptional()
  @IsString()
  reason?: string;
}
