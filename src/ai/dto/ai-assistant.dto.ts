import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  AiActionStatus,
  AiActionType,
  AiMessageRole,
  AiProvider,
} from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsEnum, IsOptional, IsString, MaxLength } from 'class-validator';
import {
  ApiDateTimeProperty,
  ApiDecimalProperty,
} from '../../common/decorators/api-property.decorator';
import { TimeZoneQuery } from '../../common/decorators/time-zone-query.decorator';

export class AiAssistantMessageRequestDto {
  @ApiPropertyOptional({
    maxLength: 2000,
    description: 'The request; may be empty only when images are attached',
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  content?: string;

  @TimeZoneQuery()
  tz?: string;

  @ApiPropertyOptional({
    enum: AiProvider,
    enumName: 'AiProvider',
    description:
      'Omit to use the key saved last. The local model (OLLAMA) cannot ' +
      'use tools: AI_PROVIDER_TOOLS_UNSUPPORTED',
  })
  @IsOptional()
  @IsEnum(AiProvider)
  provider?: AiProvider;
}

/**
 * The same request as multipart/form-data, to attach photos (receipts):
 * fields content, tz, provider as above, plus up to 3 files in images.
 */
export class AiAssistantMessageFormDto extends AiAssistantMessageRequestDto {
  @ApiPropertyOptional({
    type: 'array',
    items: { type: 'string', format: 'binary' },
    maxItems: 3,
    description:
      'JPEG, PNG, WebP or GIF, at most 5 MB each (convert HEIC to JPEG ' +
      'first). Sent to the model only, never stored. Expenses read from ' +
      'them come as cards to confirm.',
  })
  images?: unknown[];
}

/**
 * A change the assistant made (status APPLIED: CREATE_CATEGORY,
 * CREATE_WALLET, CREATE_RECURRING, SET_LIMIT, ARCHIVE_CATEGORY,
 * UNARCHIVE_CATEGORY, RENAME_SPACE, ADD_EXPENSE) or proposes (PENDING until applied:
 * SET_BALANCE, ADD_INCOME, DELETE_CATEGORY, SET_SPACE_CURRENCY). Fields that don't apply are null.
 */
export class AiAssistantActionDto {
  @ApiProperty()
  id!: string;

  @ApiProperty({ enum: AiActionType, enumName: 'AiActionType' })
  type!: AiActionType;

  @ApiProperty({ enum: AiActionStatus, enumName: 'AiActionStatus' })
  status!: AiActionStatus;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The wallet acted on or created; null once deleted',
  })
  walletId!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The category acted on or created; null once deleted',
  })
  categoryId!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'ADD_EXPENSE/ADD_INCOME: the transaction recorded; null while ' +
      'proposed and once it is deleted',
  })
  expenseId!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'CREATE_RECURRING: the payment created',
  })
  recurringId!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'CREATE_*: name of what was created',
  })
  name!: string | null;

  @ApiProperty({ type: String, nullable: true })
  walletName!: string | null;

  @ApiProperty({ type: String, nullable: true })
  categoryName!: string | null;

  @ApiDecimalProperty({
    nullable: true,
    description:
      'SET_LIMIT/CREATE_CATEGORY: limit; CREATE_WALLET: initial balance; ' +
      'SET_BALANCE: target balance; ADD_INCOME/ADD_EXPENSE/CREATE_RECURRING: amount',
  })
  amount!: string | null;

  @ApiDecimalProperty({
    nullable: true,
    description: 'SET_LIMIT: the limit before; SET_BALANCE: the balance before',
  })
  previousAmount!: string | null;

  @ApiProperty({ type: String, nullable: true, example: 'UAH' })
  currency!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: '2026-12-22',
    description:
      'ADD_INCOME/ADD_EXPENSE: the day; CREATE_RECURRING: start date',
  })
  date!: string | null;

  @ApiProperty({
    type: 'integer',
    nullable: true,
    description: 'CREATE_RECURRING',
  })
  dayOfMonth!: number | null;

  @ApiProperty({
    type: String,
    enum: ['EXPENSE', 'INCOME'],
    nullable: true,
    description:
      'CREATE_RECURRING: expense or income; ADD_INCOME: INCOME; ADD_EXPENSE: EXPENSE',
  })
  transactionType!: 'EXPENSE' | 'INCOME' | null;

  @ApiProperty({
    type: 'integer',
    nullable: true,
    description:
      'DELETE_CATEGORY: transactions left without a category; ' +
      'SET_SPACE_CURRENCY: transactions re-converted (counted at proposal, ' +
      'recounted when applied)',
  })
  transactionCount!: number | null;

  @ApiProperty({
    type: 'integer',
    nullable: true,
    description: 'DELETE_CATEGORY: recurring payments left without a category',
  })
  recurringCount!: number | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'RENAME_SPACE: the name before (the new one is in name); ' +
      'SET_SPACE_CURRENCY: the currency before (the new one is in currency)',
  })
  previousValue!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'ADD_EXPENSE/ADD_INCOME: the note recorded with it',
  })
  note!: string | null;

  @ApiDateTimeProperty({ nullable: true })
  appliedAt!: string | null;
}

export class AiAssistantMessageDto {
  @ApiProperty()
  id!: string;

  @ApiProperty({ enum: AiMessageRole, enumName: 'AiMessageRole' })
  role!: AiMessageRole;

  @ApiProperty({ description: 'Plain text' })
  content!: string;

  @ApiProperty({
    type: 'integer',
    description: 'USER: photos that were attached (not kept, so not shown)',
  })
  imageCount!: number;

  @ApiProperty({ type: [AiAssistantActionDto] })
  actions!: AiAssistantActionDto[];

  @ApiDateTimeProperty()
  createdAt!: string;
}

export class AiAssistantConversationDto {
  @ApiProperty()
  id!: string;

  @ApiProperty({ example: 'Europe/Kyiv' })
  timeZone!: string;

  @ApiProperty({ description: 'Start of the first question, for the list' })
  preview!: string;

  @ApiDateTimeProperty()
  createdAt!: string;

  @ApiDateTimeProperty()
  updatedAt!: string;
}

export class AiAssistantConversationDetailDto extends AiAssistantConversationDto {
  @ApiProperty({ type: [AiAssistantMessageDto] })
  messages!: AiAssistantMessageDto[];
}
