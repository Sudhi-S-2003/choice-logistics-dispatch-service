import { IsString, IsNotEmpty, IsOptional, IsEnum, MaxLength } from 'class-validator';
import { VehicleEventType, VehicleStatus, YardKind } from '@prisma/client';
import { PaginationQueryDto } from '../../../common/dto/pagination.dto';
import { BusinessDate, CsvIn, FilterId, SearchText, SortBy, SortOrder } from '../../../common/dto/list-query';

const VEHICLE_SORT = ['regNumber', 'status'] as const;

export class ListVehiclesQueryDto extends PaginationQueryDto {
  @CsvIn(Object.values(VehicleStatus))
  status?: string[];

  @FilterId()
  yardId?: string;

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
