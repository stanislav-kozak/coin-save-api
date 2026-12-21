import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { AnalyticsModule } from '../analytics/analytics.module';
import { AiController } from './ai.controller';
import { AiInsightsController } from './ai-insights.controller';
import { AiService } from './ai.service';
import { AiKeysService } from './ai-keys.service';
import { AiInsightsService } from './ai-insights.service';
import { AiModelFactory } from './ai-model.factory';
import { KeyCipherService } from './key-cipher.service';

@Module({
  imports: [PrismaModule, AnalyticsModule],
  controllers: [AiController, AiInsightsController],
  providers: [
    AiService,
    AiKeysService,
    AiInsightsService,
    AiModelFactory,
    KeyCipherService,
  ],
  exports: [AiService],
})
export class AiModule {}
