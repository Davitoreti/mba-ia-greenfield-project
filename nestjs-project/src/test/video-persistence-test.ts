import { randomBytes, randomUUID } from 'node:crypto';
import { Test, type TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import type { ConfigType } from '@nestjs/config';
import storageConfig from '../config/storage.config';
import { DataSource } from 'typeorm';
import { User } from '../users/entities/user.entity';
import { Channel } from '../channels/entities/channel.entity';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { CreateUsersAndChannels1775687773260 } from '../database/migrations/1775687773260-CreateUsersAndChannels';
import { CreateAuthTokens1777579850478 } from '../database/migrations/1777579850478-CreateAuthTokens';
import { CreateVideoPersistence1795885891895 } from '../database/migrations/1795885891895-CreateVideoPersistence';
import { VideosModule } from '../videos/videos.module';
import { UploadsModule } from '../uploads/uploads.module';
import { ProcessingOutboxModule } from '../processing-outbox/processing-outbox.module';
import { createTestDataSource } from './create-test-data-source';

export interface VideoPersistenceTest {
  module: TestingModule;
  dataSource: DataSource;
  close(): Promise<void>;
}

export async function createVideoPersistenceTest(
  storage?: ConfigType<typeof storageConfig>,
): Promise<VideoPersistenceTest> {
  if (
    process.env.DB_DATABASE !== 'streamtube_test' ||
    process.env.DB_NAME !== 'streamtube_test'
  ) {
    throw new Error(
      'Both DB_NAME and DB_DATABASE must explicitly select streamtube_test',
    );
  }
  const admin = createTestDataSource(
    [User, Channel, RefreshToken, VerificationToken],
    { synchronize: false },
  );
  const options = admin.options;
  if (options.type !== 'postgres') throw new Error('PostgreSQL required');
  const database = `streamtube_test_si032_${randomBytes(8).toString('hex')}`;
  if (!/^streamtube_test_si032_[a-f0-9]{16}$/.test(database))
    throw new Error('Unsafe test database name');
  // Each suite gets a freshly migrated database. Never reset development or
  // historical shared-test tables, whose known recovery issue is out of scope.
  await admin.initialize();
  await admin.query(`CREATE DATABASE "${database}"`);
  let module: TestingModule | undefined;
  const close = async (): Promise<void> => {
    try {
      if (module) await module.close();
    } finally {
      try {
        await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
      } finally {
        await admin.destroy();
      }
    }
  };
  try {
    const builder = Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          ...options,
          database,
          migrationsRun: true,
          migrations: [
            CreateUsersAndChannels1775687773260,
            CreateAuthTokens1777579850478,
            CreateVideoPersistence1795885891895,
          ],
        }),
        VideosModule,
        UploadsModule,
        ProcessingOutboxModule,
      ],
    });
    if (storage) builder.overrideProvider(storageConfig.KEY).useValue(storage);
    module = await builder.compile();
    return { module, dataSource: module.get(DataSource), close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function createVideoOwner(
  dataSource: DataSource,
): Promise<{ ownerId: string; channelId: string }> {
  const id = randomUUID();
  const user = await dataSource
    .getRepository(User)
    .save({ email: `${id}@example.test`, password: 'test-only-hash' });
  const channel = await dataSource
    .getRepository(Channel)
    .save({ user_id: user.id, name: 'Video owner', nickname: id });
  return { ownerId: user.id, channelId: channel.id };
}
