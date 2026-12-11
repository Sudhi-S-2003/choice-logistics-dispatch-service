import { IsString, IsNotEmpty, IsOptional, IsEnum, IsIn, IsInt, IsNumber, Max, MaxLength, Min, MinLength, ValidateBy } from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { FuelType, VehicleDocumentKind, VehicleEventType, VehicleOwnership, VehicleStatus, YardKind } from '@prisma/client';
import { CursorPaginationQueryDto } from '../../../common/dto/cursor-query.dto';
import { PaginationQueryDto } from '../../../common/dto/pagination.dto';
import { BusinessDate, CsvIn, FilterId, SearchText, SortBy, SortOrder } from '../../../common/dto/list-query';
import { isRealDate } from '../../../common/utils/date.util';

const VEHICLE_SORT = ['regNumber', 'status'] as const;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A YYYY-MM-DD that is a real calendar day. The shape alone let 2026-02-30 through (stored as 2 March) and gave a 500 for a
 * day 32 or a month 13; each is now a 400 from the validation pipe.
 */
export const CalendarDate = (field: string) =>
  ValidateBy({
    name: 'isCalendarDate',
    validator: {
      validate: (value) => {
        return typeof value === 'string' && ISO_DATE.test(value) && isRealDate(value);
      },
      defaultMessage: () => `${field} must be a real date, YYYY-MM-DD`,
    },
  });

export class ListVehiclesQueryDto extends PaginationQueryDto {
  @CsvIn(Object.values(VehicleStatus))
  status?: string[];

  @FilterId()
  yardId?: string;

  // In service (the default), retired, or both: the board and dispatch read only vehicles in service
  @IsOptional()
  @IsIn(['true', 'false', 'all'])
  active: 'true' | 'false' | 'all' = 'true';

  // Matches registration number or model
  @SearchText()
  search?: string;

  @SortBy(VEHICLE_SORT)
  sortBy: (typeof VEHICLE_SORT)[number] = 'regNumber';

  @SortOrder()
  sortOrder: 'asc' | 'desc' = 'asc';
}

export class ListYardsQueryDto extends PaginationQueryDto {
  @IsOptional()
  @IsEnum(YardKind)
  kind?: YardKind;

  // In use (the default, every picker's), removed, or both
  @IsOptional()
  @IsIn(['true', 'false', 'all'])
  active: 'true' | 'false' | 'all' = 'true';

  @SearchText()
  search?: string;
}

export class VehicleHistoryQueryDto extends CursorPaginationQueryDto {
  @CsvIn(Object.values(VehicleEventType))
  eventType?: string[];

  @FilterId()
  tripId?: string;

  // Event date, inclusive business dates
  @BusinessDate()
  from?: string;

  @BusinessDate()
  to?: string;

  @SortOrder()
  sortOrder: 'asc' | 'desc' = 'desc';
}

/** GET /fleet/vehicles/:id/locations (on when each began: at) and /maintenance (on startedAt) */
export class VehicleDatesQueryDto extends CursorPaginationQueryDto {
  // Inclusive business dates
  @BusinessDate()
  from?: string;

  @BusinessDate()
  to?: string;
}

export class CreateYardDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(40)
  name: string;

  @IsOptional()
  @IsEnum(YardKind)
  kind?: YardKind;
}

export class UpdateYardDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(40)
  name: string;

  // Left out, it stays as it is
  @IsOptional()
  @IsEnum(YardKind)
  kind?: YardKind;
}

export class YardReasonDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(3)
  @MaxLength(200)
  reason: string;
}

export class RelocateVehicleDto {
  @IsString()
  @IsNotEmpty()
  yardId: string;

  @IsString()
  @IsNotEmpty()
  reason: string;
}

// ---------------------------------------------------------------- the vehicle master (vehicles.service.ts)

/** The fields of a vehicle a person keeps. Registration is checked and written as KL-01-AB-1234 by the service. */
export class VehicleFieldsDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(16)
  regNumber: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(60)
  model: string;

  // Kg
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  @Max(60000)
  payloadCapacity: number;

  @IsEnum(VehicleOwnership)
  ownership: VehicleOwnership;

  // Required when HIRED
  @IsOptional()
  @IsString()
  @MaxLength(80)
  ownerName?: string;

  @IsOptional()
  @IsEnum(FuelType)
  fuelType?: FuelType;
}

export class CreateVehicleDto extends VehicleFieldsDto {
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(9999999)
  currentOdometer: number;

  // Where it parks first (a parking yard)
  @IsString()
  @IsNotEmpty()
  yardId: string;
}

export class UpdateVehicleDto extends VehicleFieldsDto {
  // Trips move the odometer; a correction here may only raise it, unless odometerReason says why it goes down
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(9999999)
  currentOdometer: number;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  odometerReason?: string;
}

export class VehicleReasonDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  reason: string;
}

export class StartMaintenanceDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  reason: string;

  @IsOptional()
  @CalendarDate('expectedBackOn')
  expectedBackOn?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  workshop?: string;
}

/**
 * PUT /fleet/vehicles/:id/maintenance/:stayId: corrects an open stay. The whole of what can be corrected: the work, the
 * workshop and the expected return (today or later); a field left out is cleared. When it went in stays as recorded.
 */
export class CorrectMaintenanceDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  reason: string;

  @IsOptional()
  @CalendarDate('expectedBackOn')
  expectedBackOn?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  workshop?: string | null;
}

export class EndMaintenanceDto {
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(9999999)
  odometer: number;

  // Rupees
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99999999)
  cost?: number;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  workshop?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;
}

export class VehicleDocumentDto {
  @IsEnum(VehicleDocumentKind)
  kind: VehicleDocumentKind;

  @IsString()
  @IsNotEmpty()
  @MaxLength(40)
  number: string;

  @IsOptional()
  @CalendarDate('validFrom')
  validFrom?: string;

  @CalendarDate('validUntil')
  validUntil: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  note?: string;
}

/** A paper corrected: its kind stays. */
export class UpdateVehicleDocumentDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(40)
  number: string;

  @IsOptional()
  @CalendarDate('validFrom')
  validFrom?: string;

  @CalendarDate('validUntil')
  validUntil: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  note?: string;
}

export class ExpiringDocumentsQueryDto extends PaginationQueryDto {
  // Papers running out within this many days from today, and those already run out
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(365)
  withinDays: number = 30;
}
