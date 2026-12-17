import { compositeSHA256, sha256 } from '../storage/storage-test.fixture';
import { createVideoOwner } from '../test/video-persistence-test';
import { videoStatusFixture } from '../test/video-status-test.fixture';
import { VideoDeliveryService } from './video-delivery.service';
import { Video } from './entities/video.entity';

describe('Private original download', () => {
  let fixture: Awaited<ReturnType<typeof videoStatusFixture>>;
  beforeAll(async () => {
    fixture = await videoStatusFixture();
  }, 30000);
  afterAll(async () => {
    if (fixture) await fixture.close();
  });

  it('delivers the validated original as a safe attachment and retains both artifacts', async () => {
    const { ownerId } = await createVideoOwner(fixture.harness.dataSource);
    const video = await fixture.ready(ownerId);
    await fixture.harness.dataSource.getRepository(Video).update(video.id, {
      originalFilename: 'vídeo "original"\r\nX-Injected: yes.mp4',
    });
    const authorization = await fixture.harness.module
      .get(VideoDeliveryService)
      .authorize(ownerId, video.publicId, 'original');
    expect(decodeURIComponent(new URL(authorization.url).pathname)).toContain(
      video.originalObjectKey,
    );
    const response = await fetch(authorization.url);
    expect(response.status).toBe(200);
    const disposition = response.headers.get('content-disposition')!;
    expect(disposition).toMatch(/^attachment;/);
    expect(disposition).not.toMatch(/[\r\n]/);
    expect(disposition).toContain('%22original%22');
    expect(response.headers.has('x-injected')).toBe(false);
    const bytes = Buffer.from(await response.arrayBuffer());
    const object = await fixture.storage.storage.head(video.originalObjectKey!);
    expect(bytes.length).toBe(Number(video.sizeBytes));
    expect(compositeSHA256([sha256(bytes)])).toBe(object!.checksumSHA256);
    expect(
      await fixture.storage.storage.head(video.playbackObjectKey!),
    ).not.toBeNull();
    const unsigned = new URL(authorization.url);
    unsigned.search = '';
    const denied = await fetch(unsigned);
    await denied.arrayBuffer();
    expect(denied.ok).toBe(false);
  }, 30000);
});
