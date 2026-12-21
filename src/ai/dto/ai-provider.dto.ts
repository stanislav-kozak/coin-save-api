import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { AiProvider } from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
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
}
