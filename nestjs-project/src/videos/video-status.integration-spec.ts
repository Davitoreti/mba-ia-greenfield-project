import { Test, type TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { createVideoOwner } from '../test/video-persistence-test';
import { videoStatusFixture } from '../test/video-status-test.fixture';
import storageConfig from '../config/storage.config';
import { VideosModule } from './videos.module';
import { VideoStatusService } from './video-status.service';
import {
  VideoDeliveryService,
  type VideoArtifact,
} from './video-delivery.service';
import { VideoNotFoundException } from './video.exceptions';

describe('Persisted video status and delivery', () => {
  let fixture: Awaited<ReturnType<typeof videoStatusFixture>>;
  let reopened: TestingModule | undefined;
  beforeAll(async () => {
    fixture = await videoStatusFixture();
  }, 30000);
  afterAll(async () => {
    try {
      if (reopened) await reopened.close();
    } finally {
      if (fixture) await fixture.close();
    }
  });

  it('reads real worker metadata through a new module and database connection', async () => {
    const { ownerId } = await createVideoOwner(fixture.harness.dataSource);
    const video = await fixture.ready(ownerId);
    reopened = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          ...fixture.harness.dataSource.options,
          synchronize: false,
          migrationsRun: false,
        }),
        VideosModule,
      ],
    })
      .overrideProvider(storageConfig.KEY)
      .useValue(fixture.config)
      .compile();
    const result = await reopened
      .get(VideoStatusService)
      .get(ownerId, video.publicId);
    expect(result.status).toBe('ready');
    expect(result.metadata).toMatchObject({
      ...video.mediaMetadata,
      durationSeconds: video.durationSeconds,
      sizeBytes: video.sizeBytes,
    });
    expect(result.error).toBeNull();
    const other = await createVideoOwner(fixture.harness.dataSource);
    await expect(
      reopened.get(VideoStatusService).get(other.ownerId, video.publicId),
    ).rejects.toThrow(VideoNotFoundException);
  }, 30000);

  it.each(['original', 'playback', 'thumbnail'] as VideoArtifact[])(
    'issues a working private %s capability',
    async (artifact) => {
      const { ownerId } = await createVideoOwner(fixture.harness.dataSource);
      const video = await fixture.ready(ownerId);
      const auth = await fixture.harness.module
        .get(VideoDeliveryService)
        .authorize(ownerId, video.publicId, artifact);
      expect(new URL(auth.url).searchParams.get('X-Amz-Expires')).toBe('900');
      const response = await fetch(auth.url, { headers: auth.headers });
      expect(response.status).toBe(200);
      expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0);
      expect(response.headers.get('content-disposition')).toEqual(
        artifact === 'original' ? expect.stringContaining('attachment') : null,
      );
      const unsigned = new URL(auth.url);
      unsigned.search = '';
      const denied = await fetch(unsigned);
      await denied.arrayBuffer();
      expect(denied.status).toBe(403);
    },
    30000,
  );
});
