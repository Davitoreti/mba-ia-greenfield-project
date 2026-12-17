import { createVideoOwner } from '../test/video-persistence-test';
import { videoStatusFixture } from '../test/video-status-test.fixture';
import { VideoDeliveryService } from './video-delivery.service';

describe('Private progressive playback', () => {
  let fixture: Awaited<ReturnType<typeof videoStatusFixture>>;
  beforeAll(async () => {
    fixture = await videoStatusFixture();
  }, 30000);
  afterAll(async () => {
    if (fixture) await fixture.close();
  });

  it('serves exact partial bytes and seek ranges of the real worker derivative', async () => {
    const { ownerId } = await createVideoOwner(fixture.harness.dataSource);
    const video = await fixture.ready(ownerId);
    const authorization = await fixture.harness.module
      .get(VideoDeliveryService)
      .authorize(ownerId, video.publicId, 'playback');
    const full = await fetch(authorization.url);
    expect(full.status).toBe(200);
    const expected = Buffer.from(await full.arrayBuffer());
    expect(expected.length).toBeGreaterThan(2048);
    for (const [start, end] of [
      [0, 1023],
      [1024, 2047],
    ]) {
      const response = await fetch(authorization.url, {
        headers: { Range: `bytes=${start}-${end}` },
      });
      const actual = Buffer.from(await response.arrayBuffer());
      expect(response.status).toBe(206);
      expect(response.headers.get('content-range')).toBe(
        `bytes ${start}-${end}/${expected.length}`,
      );
      expect(response.headers.get('content-length')).toBe('1024');
      expect(response.headers.get('content-type')).toBe('video/mp4');
      expect(actual).toEqual(expected.subarray(start, end + 1));
      expect(actual.length).toBeLessThan(expected.length);
    }
    const invalid = await fetch(authorization.url, {
      headers: { Range: `bytes=${expected.length}-` },
    });
    await invalid.arrayBuffer();
    expect(invalid.status).toBe(416);
    const unsigned = new URL(authorization.url);
    unsigned.search = '';
    const denied = await fetch(unsigned);
    await denied.arrayBuffer();
    expect(denied.status).toBe(403);
  }, 30000);
});
