import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { AnalyticsModule } from '../analytics/analytics.module';
import { CategoriesModule } from '../categories/categories.module';
import { EventsModule } from '../events/events.module';
import { AiController } from './ai.controller';
import { AiInsightsController } from './ai-insights.controller';
import { AiAdvisorController } from './ai-advisor.controller';
import { AiAdvisorService } from './ai-advisor.service';
import { AiService } from './ai.service';
import { AiKeysService } from './ai-keys.service';
import { AiInsightsService } from './ai-insights.service';
import { AiModelFactory } from './ai-model.factory';
import { KeyCipherService } from './key-cipher.service';

@Module({
  imports: [PrismaModule, AnalyticsModule, CategoriesModule, EventsModule],
  controllers: [AiController, AiInsightsController, AiAdvisorController],
  providers: [
    AiService,
    AiKeysService,
    AiInsightsService,
    AiAdvisorService,
    AiModelFactory,
    KeyCipherService,
  ],
  exports: [AiService],
})
export class AiModule {}
