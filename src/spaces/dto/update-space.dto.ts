import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsIn,
  IsISO31661Alpha2,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';
import { SUPPORTED_CURRENCIES } from '../../common/constants/currencies';

export class UpdateSpaceDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name?: string;

  @ApiPropertyOptional({
    enum: SUPPORTED_CURRENCIES,
    description:
      'Changing it re-converts every transaction (amountInPrimary, fxRate) ' +
      "at its own day's rate and category limits at today's rate, rounded.",
  })
  @IsOptional()
  @IsIn(SUPPORTED_CURRENCIES)
  primaryCurrency?: string;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    example: 'UA',
    description:
      'ISO 3166-1 alpha-2 country where the space spends; AI advice uses ' +
      'it for local prices. null clears it.',
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toUpperCase() : value,
  )
  @IsISO31661Alpha2()
  country?: string | null;
}
