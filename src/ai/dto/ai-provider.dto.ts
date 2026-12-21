import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { AiProvider } from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  IsDefined,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { ApiDecimalProperty } from '../../common/decorators/api-property.decorator';
const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class SetAiProviderKeyDto {
  @ApiProperty({
    minLength: 8,
    maxLength: 512,
    description: 'Stored encrypted; never returned by the API',
  })
  @Transform(trim)
  @IsString()
  @MinLength(8)
  @MaxLength(512)
  @Matches(/^\S+$/, { message: 'apiKey must not contain whitespace' })
  apiKey!: string;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    maxLength: 100,
    example: 'claude-sonnet-5-5',
    description:
      "Model id to use instead of the provider's default; null resets",
  })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  model?: string | null;
}

export class UpdateAiProviderDto {
  @ApiProperty({
    type: String,
    nullable: true,
    maxLength: 100,
    example: 'gpt-6.1-terra',
    description:
      "Model id for this provider's stored key; null resets to the default. " +
      'Ids outside `models` are accepted: check them with POST /ai/test',
  })
  @IsDefined()
  @ValidateIf((o: UpdateAiProviderDto) => o.model !== null)
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  model!: string | null;
}

export class AiModelOptionDto {
  @ApiProperty({ example: 'gpt-5.4-mini' })
  id!: string;

  @ApiProperty({ description: 'Exactly one per provider' })
  isDefault!: boolean;

  @ApiDecimalProperty({
    nullable: true,
    description: 'USD per 1M input tokens; null when unknown, 0 for OLLAMA',
  })
  inputPerMTok!: string | null;

  @ApiDecimalProperty({
    nullable: true,
    description: 'USD per 1M output tokens; null when unknown, 0 for OLLAMA',
  })
  outputPerMTok!: string | null;
}

export class AiProviderStatusDto {
  @ApiProperty({ enum: AiProvider, enumName: 'AiProvider' })
  provider!: AiProvider;

  @ApiProperty({
    description: 'false for OLLAMA, the free model hosted with the app',
  })
  requiresKey!: boolean;

  @ApiProperty({
    description: 'A key is stored, or (OLLAMA) the server runs the model',
  })
  available!: boolean;

  @ApiProperty({
    type: String,
    nullable: true,
    example: 'x9Qz',
    description: 'Last 4 characters of the stored key',
  })
  keyHint!: string | null;

  @ApiProperty({ example: 'claude-haiku-5-5', description: 'Model in use' })
  model!: string;

  @ApiProperty({
    type: [AiModelOptionDto],
    description:
      'Models to offer in a picker, in display order, the default first. ' +
      '`model` may be one outside this list',
  })
  models!: AiModelOptionDto[];
}
