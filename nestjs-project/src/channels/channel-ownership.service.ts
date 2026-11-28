import { Injectable } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';
import { Channel } from './entities/channel.entity';

@Injectable()
export class ChannelOwnershipService {
  constructor(private readonly dataSource: DataSource) {}

  async findByOwnerId(
    userId: string,
    manager: EntityManager = this.dataSource.manager,
  ): Promise<Channel | null> {
    return manager.findOneBy(Channel, { user_id: userId });
  }
}
