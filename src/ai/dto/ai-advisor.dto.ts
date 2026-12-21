import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  AiActionStatus,
  AiActionType,
  AiMessageRole,
  AiProvider,
} from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  IsEnum,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';
import {
  ApiDateTimeProperty,
  ApiDecimalProperty,
} from '../../common/decorators/api-property.decorator';

export class AiAskRequestDto {
  @ApiProperty({ minLength: 1, maxLength: 1000 })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @MinLength(1)
  @MaxLength(1000)
  content!: string;

  @ApiPropertyOptional({
    enum: AiProvider,
    enumName: 'AiProvider',
    description:
      'Omit to use the key saved last, or the free local model when there is none',
  })
  @IsOptional()
  @IsEnum(AiProvider)
  provider?: AiProvider;
}

export class AiSplitPartDto {
  @ApiProperty()
  name!: string;

  @ApiDecimalProperty({ nullable: true, description: 'In `currency`' })
  monthlyLimit!: string | null;
}

export class AiActionDto {
  @ApiProperty()
  id!: string;

  @ApiProperty({ enum: AiActionType, enumName: 'AiActionType' })
  type!: AiActionType;

  @ApiProperty({ enum: AiActionStatus, enumName: 'AiActionStatus' })
  status!: AiActionStatus;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'null when the category was deleted since',
  })
  categoryId!: string | null;

  @ApiProperty({ description: 'The category name when it was proposed' })
  categoryName!: string;

  @ApiProperty({ description: 'One sentence, in the answer language' })
  reason!: string;

  @ApiProperty({ example: 'UAH', description: 'Currency of the limits' })
  currency!: string;

  @ApiDecimalProperty({
    nullable: true,
    description: 'SET_LIMIT: the proposed limit; null for SPLIT_CATEGORY',
  })
  monthlyLimit!: string | null;

  @ApiDecimalProperty({
    nullable: true,
    description: 'SET_LIMIT: the limit when proposed (null = none)',
  })
  previousLimit!: string | null;

  @ApiProperty({
    type: [AiSplitPartDto],
    description: 'SPLIT_CATEGORY: categories to create; empty for SET_LIMIT',
  })
  categories!: AiSplitPartDto[];

  @ApiDateTimeProperty({ nullable: true })
  appliedAt!: string | null;
}

export class AiMessageDto {
  @ApiProperty()
  id!: string;

  @ApiProperty({ enum: AiMessageRole, enumName: 'AiMessageRole' })
  role!: AiMessageRole;

  @ApiProperty({ description: 'Plain text, bullets start with "- "' })
  content!: string;

  @ApiProperty({ type: [AiActionDto] })
  actions!: AiActionDto[];

  @ApiDateTimeProperty()
  createdAt!: string;
}

export class AiConversationDto {
  @ApiProperty()
  id!: string;

  @ApiProperty({ example: '2026-12-01' })
  periodFrom!: string;

  @ApiProperty({ example: '2026-12-31' })
  periodTo!: string;

  @ApiProperty({ example: 'Europe/Kyiv' })
  timeZone!: string;

  @ApiProperty({ description: 'Start of the first answer, for the list' })
  preview!: string;

  @ApiDateTimeProperty()
  createdAt!: string;

  @ApiDateTimeProperty()
  updatedAt!: string;
}

export class AiConversationDetailDto extends AiConversationDto {
  @ApiProperty({ type: [AiMessageDto] })
  messages!: AiMessageDto[];
}

// Server-sent events of the streaming endpoints (`event:` name → `data:`).

/** `start`: first event; ids of the conversation and the answer. */
export class AiStreamStartEventDto {
  @ApiProperty()
  conversationId!: string;

  @ApiProperty()
  messageId!: string;
}

/** `text`: the next piece of the answer. */
export class AiStreamTextEventDto {
  @ApiProperty()
  delta!: string;
}
