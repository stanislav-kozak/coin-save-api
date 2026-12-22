import {
  MiddlewareConsumer,
  Module,
  NestModule,
  RequestMethod,
} from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { OAuthService } from './oauth.service';
import { OAuthController } from './oauth.controller';
import { OAuthConsentController } from './oauth-consent.controller';
import { OAuthCorsMiddleware } from './oauth-cors.middleware';

@Module({
  imports: [PrismaModule],
  controllers: [OAuthController, OAuthConsentController],
  providers: [OAuthService],
  exports: [OAuthService],
})
export class OAuthModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer
      .apply(OAuthCorsMiddleware)
      .forRoutes(
        { path: '.well-known/*path', method: RequestMethod.ALL },
        { path: 'oauth/register', method: RequestMethod.ALL },
        { path: 'oauth/token', method: RequestMethod.ALL },
        { path: 'oauth/revoke', method: RequestMethod.ALL },
      );
  }
}
