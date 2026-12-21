import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { AiProvider } from '@prisma/client';
import { IsEnum, IsISO8601, IsOptional } from 'class-validator';
import { ApiDecimalProperty } from '../../common/decorators/api-property.decorator';
import { TimeZoneQuery } from '../../common/decorators/time-zone-query.decorator';

const providerDescription =
  'Omit to use the key saved last, or the free local model when there is none';

export class AiTestRequestDto {
  @ApiPropertyOptional({
    enum: AiProvider,
    enumName: 'AiProvider',
    description: providerDescription,
  })
  @IsOptional()
  @IsEnum(AiProvider)
  provider?: AiProvider;
}

export class AiInsightsRequestDto {
  @ApiProperty({ example: '2026-12-01' })
  @IsISO8601()
  from!: string;

  @ApiProperty({ example: '2026-12-31' })
  @IsISO8601()
  to!: string;

  @TimeZoneQuery()
  tz?: string;

  @ApiPropertyOptional({
    enum: AiProvider,
    enumName: 'AiProvider',
    description: providerDescription,
  })
  @IsOptional()
  @IsEnum(AiProvider)
  provider?: AiProvider;
}

export class AiCompletionResponseDto {
  @ApiProperty({ description: 'The model answer, plain text' })
  text!: string;

  @ApiProperty({ enum: AiProvider, enumName: 'AiProvider' })
  provider!: AiProvider;

  @ApiProperty({ example: 'claude-haiku-5-5' })
  model!: string;

  @ApiProperty({ type: 'integer', nullable: true })
  inputTokens!: number | null;

  @ApiProperty({ type: 'integer', nullable: true })
  outputTokens!: number | null;

  @ApiDecimalProperty({
    nullable: true,
    description:
      'Estimated cost in USD, billed by the provider to the key owner; ' +
      '0 for the local model, null when the model price is unknown',
  })
  costUsd!: string | null;

  @ApiProperty({ type: 'integer' })
  durationMs!: number;
}
