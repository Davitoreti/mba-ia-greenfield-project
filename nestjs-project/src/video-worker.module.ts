import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import type { ConfigType } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import databaseConfig from './config/database.config';
import { User } from './users/entities/user.entity';
import { UploadSession } from './uploads/entities/upload-session.entity';
import { ProcessingOutbox } from './processing-outbox/entities/processing-outbox.entity';
import storageConfig from './config/storage.config';
import queueConfig from './config/queue.config';
import processingConfig from './config/processing.config';
import { mediaEnvValidationSchema } from './config/media-env.validation';
import { QueuesModule } from './queues/queues.module';
import { VideoConsumerModule } from './video-processing/video-consumer.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [storageConfig, queueConfig, processingConfig, databaseConfig],
      validationSchema: mediaEnvValidationSchema,
      validationOptions: { allowUnknown: true, abortEarly: false },
    }),
    TypeOrmModule.forRootAsync({
      inject: [databaseConfig.KEY],
      useFactory: (db: ConfigType<typeof databaseConfig>) => ({
        type: 'postgres',
        host: db.host,
        port: db.port,
        username: db.username,
        password: db.password,
        database: db.name,
        autoLoadEntities: true,
        entities: [User, UploadSession, ProcessingOutbox],
        synchronize: false,
      }),
    }),
    QueuesModule,
    VideoConsumerModule,
  ],
})
export class VideoWorkerModule {}
