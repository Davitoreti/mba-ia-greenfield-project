import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ProcessingOutbox } from './entities/processing-outbox.entity';
import { ProcessingOutboxRepository } from './processing-outbox.repository';
import { ProcessingOutboxService } from './processing-outbox.service';

@Module({
  imports: [TypeOrmModule.forFeature([ProcessingOutbox])],
  providers: [ProcessingOutboxRepository, ProcessingOutboxService],
  exports: [ProcessingOutboxService],
})
export class ProcessingOutboxModule {}
