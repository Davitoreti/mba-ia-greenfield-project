import { VideosService } from './videos.service';
import { UploadSessionsService } from '../uploads/upload-sessions.service';
import { ProcessingOutboxService } from '../processing-outbox/processing-outbox.service';
import { Video } from './entities/video.entity';
import { UploadSession } from '../uploads/entities/upload-session.entity';
import { ProcessingOutbox } from '../processing-outbox/entities/processing-outbox.entity';
import {
  createVideoPersistenceTest,
  type VideoPersistenceTest,
} from '../test/video-persistence-test';

describe('Video domain modules (integration)', () => {
  let fixture: VideoPersistenceTest;
  beforeAll(async () => {
    fixture = await createVideoPersistenceTest();
  }, 120000);
  afterAll(async () => {
    if (fixture) await fixture.close();
  });

  it('resolves exported domain services with real PostgreSQL repositories and no cycles', async () => {
    expect(fixture.module.get(VideosService)).toBeInstanceOf(VideosService);
    expect(fixture.module.get(UploadSessionsService)).toBeInstanceOf(
      UploadSessionsService,
    );
    expect(fixture.module.get(ProcessingOutboxService)).toBeInstanceOf(
      ProcessingOutboxService,
    );
    for (const entity of [Video, UploadSession, ProcessingOutbox]) {
      expect(await fixture.dataSource.getRepository(entity).count()).toBe(0);
    }
  });

  it('reverts and reapplies the video migration while preserving user and channel tables', async () => {
    await fixture.dataSource.undoLastMigration();
    try {
      const rows = await fixture.dataSource.query<{ table_name: string }[]>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1::text[]) ORDER BY table_name`,
        [
          [
            'users',
            'channels',
            'videos',
            'upload_sessions',
            'processing_outbox',
          ],
        ],
      );
      expect(rows.map((row) => row.table_name)).toEqual(['channels', 'users']);
    } finally {
      await fixture.dataSource.runMigrations();
    }
    for (const entity of [Video, UploadSession, ProcessingOutbox]) {
      expect(await fixture.dataSource.getRepository(entity).count()).toBe(0);
    }
    const schemaDiff = await fixture.dataSource.driver
      .createSchemaBuilder()
      .log();
    expect(schemaDiff.upQueries).toEqual([]);
  });
});
