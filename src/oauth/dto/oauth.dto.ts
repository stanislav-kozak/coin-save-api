import { ApiProperty } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { IsString, MaxLength, MinLength } from 'class-validator';
import { ApiDateTimeProperty } from '../../common/decorators/api-property.decorator';

export class OAuthSpaceChoiceDto {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty({ enum: Role, enumName: 'Role' })
  role!: Role;
}

/** What the consent page shows. */
export class OAuthAuthorizationRequestDto {
  @ApiProperty()
  id!: string;

  @ApiProperty({
    description:
      'Self-declared by the app when it registered: show it together with redirectHost',
  })
  clientName!: string;

  @ApiProperty({ type: String, nullable: true })
  clientUri!: string | null;

  @ApiProperty({ description: 'Where the user is sent back after answering' })
  redirectUri!: string;

  @ApiProperty({
    example: 'claude.ai',
    description: 'Host of redirectUri: show it prominently',
  })
  redirectHost!: string;

  @ApiProperty({
    description:
      'The app runs on this computer (localhost redirect): any local program could claim this name, warn the user',
  })
  isLocalhost!: boolean;

  @ApiProperty({ example: 'coinsave' })
  scope!: string;

  @ApiDateTimeProperty()
  expiresAt!: string;

  @ApiProperty({
    type: [OAuthSpaceChoiceDto],
    description: 'The spaces the user can give access to (one per approval)',
  })
  spaces!: OAuthSpaceChoiceDto[];
}

export class OAuthApproveRequestDto {
  @ApiProperty({ description: 'The one space the app may act in' })
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  spaceId!: string;
}

export class OAuthRedirectDto {
  @ApiProperty({
    description: 'Navigate the browser here (window.location) to finish',
  })
  redirectUrl!: string;
}

/** A connected app: one client acting as the user in one space. */
export class OAuthGrantDto {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  clientName!: string;

  @ApiProperty({ type: String, nullable: true })
  clientUri!: string | null;

  @ApiProperty()
  spaceId!: string;

  @ApiProperty()
  spaceName!: string;

  @ApiProperty({ example: 'coinsave' })
  scope!: string;

  @ApiDateTimeProperty()
  createdAt!: string;

  @ApiDateTimeProperty({ nullable: true })
  lastUsedAt!: string | null;
}
