import { SpacesModule } from '../spaces/spaces.module';
import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { EventsModule } from '../events/events.module';
import { CategoriesModule } from '../categories/categories.module';
import { WalletsModule } from '../wallets/wallets.module';
import { RecurringModule } from '../recurring/recurring.module';
import { ExpensesModule } from '../expenses/expenses.module';
import { SpaceToolsService } from './space-tools.service';

@Module({
  imports: [
    PrismaModule,
    EventsModule,
    CategoriesModule,
    WalletsModule,
    RecurringModule,
    ExpensesModule,
    SpacesModule,
  ],
  providers: [SpaceToolsService],
  exports: [SpaceToolsService],
})
export class SpaceToolsModule {}
