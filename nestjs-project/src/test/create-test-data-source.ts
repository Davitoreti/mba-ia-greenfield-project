import {
  DataSource,
  type EntitySchema,
  type MigrationInterface,
  type ObjectLiteral,
} from 'typeorm';
import { Video } from '../videos/entities/video.entity';
import { UploadSession } from '../uploads/entities/upload-session.entity';
import { ProcessingOutbox } from '../processing-outbox/entities/processing-outbox.entity';

interface TestDataSourceOptions {
  synchronize?: boolean;
  migrations?: (new () => MigrationInterface)[];
}

export function createTestDataSource(
  entities: ((new () => ObjectLiteral) | string | EntitySchema)[],
  options: TestDataSourceOptions = {},
): DataSource {
  if (
    process.env.DB_NAME !== 'streamtube_test' ||
    process.env.DB_DATABASE !== 'streamtube_test'
  ) {
    throw new Error(
      'Test data sources require DB_NAME and DB_DATABASE to select streamtube_test',
    );
  }
  const { synchronize = true, migrations } = options;
  return new DataSource({
    type: 'postgres',
    host: process.env.DB_HOST ?? 'db',
    port: Number(process.env.DB_PORT ?? 5432),
    username: process.env.DB_USERNAME ?? 'streamtube',
    password: process.env.DB_PASSWORD ?? 'streamtube',
    database: process.env.DB_DATABASE ?? 'streamtube',
    // Existing User/Channel inverse relations require the complete media graph.
    entities: [
      ...new Set([...entities, Video, UploadSession, ProcessingOutbox]),
    ],
    synchronize,
    ...(migrations !== undefined && { migrations, migrationsRun: false }),
  });
}

export async function cleanAllTables(dataSource: DataSource): Promise<void> {
  if (dataSource.options.database !== 'streamtube_test') {
    throw new Error('Refusing to clean a database other than streamtube_test');
  }
  for (const table of ['processing_outbox', 'upload_sessions', 'videos']) {
    const [row] = await dataSource.query<{ present: boolean }[]>(
      'SELECT to_regclass($1) IS NOT NULL AS present',
      [table],
    );
    if (row.present) await dataSource.query(`DELETE FROM "${table}"`);
  }
  await dataSource.query('DELETE FROM "refresh_tokens"');
  await dataSource.query('DELETE FROM "verification_tokens"');
  await dataSource.query('DELETE FROM "channels"');
  await dataSource.query('DELETE FROM "users"');
}
