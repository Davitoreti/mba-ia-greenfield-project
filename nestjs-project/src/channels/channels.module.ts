import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Channel } from './entities/channel.entity';
import { ChannelsService } from './channels.service';
import { ChannelOwnershipService } from './channel-ownership.service';

@Module({
  imports: [TypeOrmModule.forFeature([Channel])],
  providers: [ChannelsService, ChannelOwnershipService],
  exports: [TypeOrmModule, ChannelsService, ChannelOwnershipService],
})
export class ChannelsModule {}
