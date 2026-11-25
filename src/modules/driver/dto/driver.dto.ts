import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsIn,
  IsNumber,
  IsArray,
  ArrayMaxSize,
  ValidateNested,
  MaxLength,
  Matches,
  Min,
  Max,
} from 'class-validator';
import { Type } from 'class-transformer';
import { TripStatus } from '@prisma/client';
import { COLLECTION_MODES } from '../../../common/constants/business.constants';
import { CursorPaginationQueryDto } from '../../../common/dto/cursor-query.dto';
import { BusinessDate, CsvIn, SAFE_ID } from '../../../common/dto/list-query';

export class MyTripsQueryDto extends CursorPaginationQueryDto {
  // Defaults to everything but cancelled trips, newest first
  @CsvIn(Object.values(TripStatus))
  status?: string[];

  // The day the trip was made for the driver (createdAt), as on the dispatch desk; inclusive business dates
  @BusinessDate()
  from?: string;

  @BusinessDate()
  to?: string;
}

export class StartTripDto {
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99999999)
  startOdometer: number;

  @IsString()
  @IsNotEmpty()
  takenFromYardId: string;
}

export class CollectionDto {
  @IsIn(COLLECTION_MODES)
  mode: string;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(9999999999)
  amount: number;

  // UPI reference, or the 6-digit cheque number
  @IsOptional()
  @IsString()
  reference?: string;

  @IsOptional()
  @IsString()
  bankName?: string;

  @BusinessDate()
  chequeDate?: string;

  // Mandatory for cheques: base64 data URL from the camera or an uploaded image URL
  @IsOptional()
  @IsString()
  photoUrl?: string;
}

export class DeliverOrderDto {
  // Mandatory (422 POD_PHOTO_MANDATORY when missing or not an image)
  @IsOptional()
  @IsString()
  podPhotoUrl?: string;

  @IsString()
  @IsNotEmpty()
  receiverName: string;

  @IsOptional()
  @IsString()
  notes?: string;

  // What the phone reported, when it could; a delivery never waits for GPS
  @IsOptional()
  @IsString()
  @MaxLength(120)
  geo?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => CollectionDto)
  collection: CollectionDto[] = [];

  // The phone's id for this delivery: a retry after a lost reply returns the first success instead of 409 already DELIVERED
  @IsOptional()
  @IsString()
  @MaxLength(64)
  @Matches(SAFE_ID, { message: 'sourceRequestId contains invalid characters' })
  sourceRequestId?: string;
}

export class CompleteTripDto {
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99999999)
  endOdometer: number;

  @IsString()
  @IsNotEmpty()
  parkedAtYardId: string;
}
