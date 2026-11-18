import { IsString, IsNotEmpty, IsOptional, IsEnum, IsIn, IsInt, IsNumber, Max, MaxLength, Min, ValidateBy } from 'class-validator';
import { Type } from 'class-transformer';
import { FuelType, VehicleDocumentKind, VehicleEventType, VehicleOwnership, VehicleStatus, YardKind } from '@prisma/client';
import { PaginationQueryDto } from '../../../common/dto/pagination.dto';
import { BusinessDate, CsvIn, FilterId, SearchText, SortBy, SortOrder } from '../../../common/dto/list-query';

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
        if (typeof value !== 'string' || !ISO_DATE.test(value)) return false;
        const day = new Date(`${value}T00:00:00.000Z`);
        return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(value);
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

  @SearchText()
  search?: string;
}

export class VehicleHistoryQueryDto extends PaginationQueryDto {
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

export class CreateYardDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(40)
  name: string;

  @IsOptional()
  @IsEnum(YardKind)
  kind?: YardKind;
}

export class RenameYardDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(40)
  name: string;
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
