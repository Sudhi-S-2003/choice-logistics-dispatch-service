import { MaxLength, IsString, IsNotEmpty, IsOptional, IsBoolean, IsArray, ArrayMinSize, IsIn, IsNumber, Min, ValidateIf, ArrayMaxSize, Max } from 'class-validator';
import { Type } from 'class-transformer';
import { CursorPaginationQueryDto } from '../../../common/dto/cursor-query.dto';
import { FilterId, SearchText } from '../../../common/dto/list-query';

export class LoadingTripsQueryDto extends CursorPaginationQueryDto {
  // Matches trip number or route name
  @SearchText()
  search?: string;

  @FilterId()
  vehicleId?: string;

  @FilterId()
  driverId?: string;
}

// Sent by auth-staff-service when a handover is accepted or forced: of a load check, or of a trip's driver
export class MoveTripDutyDto {
  @IsString()
  @MaxLength(64)
  fromUserId: string;

  @IsString()
  @MaxLength(64)
  toUserId: string;

  // The open request this move closes. Without one the duty does not move
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  handoverId: string;
}

export class MarkLoadedDto {
  @IsArray()
  @ArrayMaxSize(1000)
  @ArrayMinSize(1)
  @IsString({ each: true })
  lineIds: string[];

  @IsBoolean()
  loaded: boolean;
}

export class FlagLoadLineDto {
  @IsString()
  @IsNotEmpty()
  lineId: string;

  // SHORT needs the count actually on the truck
  @IsOptional()
  @IsIn(['SHORT', 'MISSING', 'DAMAGED'])
  issue?: 'SHORT' | 'MISSING' | 'DAMAGED';

  @ValidateIf((o) => o.issue === 'SHORT')
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0)
  @Max(9999999)
  foundQty?: number;

  @IsString()
  @IsNotEmpty()
  reason: string;
}
