import {
  MiddlewareConsumer,
  Module,
  NestModule,
  RequestMethod,
} from '@nestjs/common';
import { OAuthModule } from '../oauth/oauth.module';
import { OAuthCorsMiddleware } from '../oauth/oauth-cors.middleware';
import { SpaceToolsModule } from '../space-tools/space-tools.module';
import { McpController } from './mcp.controller';
import { McpService } from './mcp.service';

@Module({
  imports: [OAuthModule, SpaceToolsModule],
  controllers: [McpController],
  providers: [McpService],
})
export class McpModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    // Browser clients (MCP Inspector) call it cross-origin, bearer only.
    consumer
      .apply(OAuthCorsMiddleware)
      .forRoutes({ path: 'mcp', method: RequestMethod.ALL });
  }
}
