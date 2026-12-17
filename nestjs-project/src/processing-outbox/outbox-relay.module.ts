import { Module } from '@nestjs/common';
import { ProcessingQueueModule } from '../processing-queue/processing-queue.module';
import { ProcessingOutboxModule } from './processing-outbox.module';
import { OutboxRelayRepository } from './outbox-relay.repository';
import { OutboxRelayService } from './outbox-relay.service';

@Module({
  imports: [ProcessingOutboxModule, ProcessingQueueModule],
  providers: [OutboxRelayRepository, OutboxRelayService],
})
export class OutboxRelayModule {}
