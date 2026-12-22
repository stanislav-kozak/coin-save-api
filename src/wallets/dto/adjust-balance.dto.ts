import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class AdjustBalanceDto {
  // Explicit: the swagger plugin silently drops properties whose validators
  // take a negative literal (@Min(-1_000_000_000)).
  @ApiProperty({
    type: Number,
    minimum: -1_000_000_000,
    maximum: 1_000_000_000,
    example: 1250.5,
    description:
      'The balance the wallet should have now, in its currency. Up to 4 ' +
      'decimal places; may be negative',
  })
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(-1_000_000_000)
  @Max(1_000_000_000)
  targetBalance!: number;

  @ApiPropertyOptional({ maxLength: 500 })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
