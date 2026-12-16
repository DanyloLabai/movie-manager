import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AiChatService } from './ai-chat.service';
import { ChatToolsService } from './chat-tools.service';
import { AiChatController } from './ai-chat.controller';
import { AiUsageModule } from './ai-usage.module';
import { MoviesModule } from 'src/movies/movies.module';
import { VectorModule } from 'src/vector/vector.module';
import { User } from 'src/users/users.entity';
import { WatchTogetherPick } from './watch-together-pick.entity';

@Module({
  imports: [
    TypeOrmModule.forFeature([User, WatchTogetherPick]),
    MoviesModule,
    VectorModule,
    AiUsageModule,
  ],
  providers: [AiChatService, ChatToolsService],
  controllers: [AiChatController],
  exports: [AiUsageModule],
})
export class AiChatModule {}
