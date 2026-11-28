import { randomBytes } from 'node:crypto';
import { DataSource } from 'typeorm';
import { User } from '../users/entities/user.entity';
import { Channel } from '../channels/entities/channel.entity';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { CreateUsersAndChannels1775687773260 } from './migrations/1775687773260-CreateUsersAndChannels';
import { CreateAuthTokens1777579850478 } from './migrations/1777579850478-CreateAuthTokens';
import { CreateVideoPersistence1795885891895 } from './migrations/1795885891895-CreateVideoPersistence';
import { createTestDataSource } from '../test/create-test-data-source';

const MANAGED_TABLES = [
  'channels',
  'processing_outbox',
  'refresh_tokens',
  'upload_sessions',
  'users',
  'verification_tokens',
  'videos',
];

describe('Database migrations (integration)', () => {
  let admin: DataSource;
  let dataSource: DataSource;
  let database: string;
  let created: boolean;

  beforeEach(async () => {
    created = false;
    admin = createTestDataSource(
      [User, Channel, RefreshToken, VerificationToken],
      { synchronize: false },
    );
    database = `streamtube_test_migrations_${randomBytes(8).toString('hex')}`;
    if (!/^streamtube_test_migrations_[a-f0-9]{16}$/.test(database))
      throw new Error('Unsafe test database name');
    await admin.initialize();
    if (admin.options.type !== 'postgres')
      throw new Error('PostgreSQL required');
    await admin.query(`CREATE DATABASE "${database}"`);
    created = true;
    dataSource = new DataSource({
      ...admin.options,
      database,
      synchronize: false,
      migrations: [
        CreateUsersAndChannels1775687773260,
        CreateAuthTokens1777579850478,
        CreateVideoPersistence1795885891895,
      ],
    });
    await dataSource.initialize();
  });

  afterEach(async () => {
    try {
      if (dataSource?.isInitialized) await dataSource.destroy();
    } finally {
      if (admin?.isInitialized) {
        try {
          if (created)
            await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
        } finally {
          await admin.destroy();
        }
      }
    }
  });

  async function tables(): Promise<string[]> {
    const rows = await dataSource.query<{ table_name: string }[]>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1::text[]) ORDER BY table_name`,
      [MANAGED_TABLES],
    );
    return rows.map((row) => row.table_name);
  }

  it('applies every migration on a fresh database without touching the shared schema', async () => {
    expect(await dataSource.runMigrations()).toHaveLength(3);
    expect(await tables()).toEqual(MANAGED_TABLES);
    expect(await dataSource.runMigrations()).toHaveLength(0);
  });

  it('reverts and reapplies all migrations including enum creation', async () => {
    await dataSource.runMigrations();
    for (let i = 0; i < 3; i++) await dataSource.undoLastMigration();
    expect(await tables()).toEqual([]);
    const enums = await dataSource.query<{ present: boolean }[]>(
      `SELECT to_regtype('public.verification_tokens_type_enum') IS NOT NULL AS present`,
    );
    expect(enums[0].present).toBe(false);
    expect(await dataSource.runMigrations()).toHaveLength(3);
    expect(await tables()).toEqual(MANAGED_TABLES);
  });
});
