import type { ConfigType } from '@nestjs/config';
import storageConfig from '../config/storage.config';
import { sha256, storageFixture } from '../storage/storage-test.fixture';
import {
  createVideoOwner,
  createVideoPersistenceTest,
} from '../test/video-persistence-test';
import { UploadSession } from './entities/upload-session.entity';
import { AuthorizePartsService } from './authorize-parts.service';
import { StartUploadService } from './start-upload.service';
import { GetUploadService } from './get-upload.service';

describe('Part authorization with PostgreSQL and MinIO', () => {
  let storage: Awaited<ReturnType<typeof storageFixture>>;
  let harness: Awaited<ReturnType<typeof createVideoPersistenceTest>>;
  let session: UploadSession;
  let ownerId: string;
  const body = Buffer.from('directly uploaded bytes');
  beforeAll(async () => {
    storage = await storageFixture();
    harness = await createVideoPersistenceTest(
      storage.module.get<ConfigType<typeof storageConfig>>(storageConfig.KEY),
    );
  });
  afterAll(async () => {
    try {
      if (harness) await harness.close();
    } finally {
      if (storage) await storage.cleanup();
    }
  });
  beforeEach(async () => {
    ownerId = (await createVideoOwner(harness.dataSource)).ownerId;
    const result = await harness.module
      .get(StartUploadService)
      .start(ownerId, 'authorize', {
        originalFilename: 'clip.mp4',
        sizeBytes: 100,
        contentType: 'video/mp4',
      });
    session = await harness.dataSource.manager.findOneByOrFail(UploadSession, {
      id: result.response.uploadSessionId,
    });
  });
  const authorize = (number: number) =>
    harness.module.get(AuthorizePartsService).authorize(ownerId, session.id, {
      partNumbers: [number],
      checksums: [{ partNumber: number, checksumSHA256: sha256(body) }],
    });

  it('requires the signed checksum header and matching bytes for direct PUT', async () => {
    const {
      parts: [part],
    } = await authorize(1);
    for (const [headers, bytes, expected] of [
      [{}, body, 400],
      [{ 'x-amz-checksum-sha256': sha256(Buffer.from('changed')) }, body, 403],
      [part.headers, Buffer.from('changed bytes'), 400],
      [part.headers, body, 200],
    ] as const) {
      const response = await fetch(part.url, {
        method: 'PUT',
        headers,
        body: bytes,
      });
      await response.arrayBuffer();
      expect(response.status).toBe(expected);
    }
    const received = await harness.module
      .get(GetUploadService)
      .get(ownerId, session.id);
    expect(received.parts[0]).toMatchObject({
      partNumber: 1,
      checksumSHA256: sha256(body),
      sizeBytes: body.length,
    });
  });
  it('renews pending parts without changing received parts or session identity', async () => {
    const {
      parts: [first],
    } = await authorize(1);
    const response = await fetch(first.url, {
      method: 'PUT',
      headers: first.headers,
      body,
    });
    await response.arrayBuffer();
    expect(response.status).toBe(200);
    const before = await harness.module
      .get(GetUploadService)
      .get(ownerId, session.id);
    await authorize(2);
    await authorize(2);
    expect(
      await harness.module.get(GetUploadService).get(ownerId, session.id),
    ).toEqual(before);
  });
  it('bounds both actual signed URL expiration and response expiry by the session', async () => {
    const deadline = new Date(Date.now() + 12500);
    await harness.dataSource.manager.update(UploadSession, session.id, {
      expiresAt: deadline,
    });
    const {
      parts: [part],
    } = await authorize(1);
    const url = new URL(part.url);
    const date = url.searchParams.get('X-Amz-Date')!;
    const signedAt = Date.parse(
      `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${date.slice(9, 11)}:${date.slice(11, 13)}:${date.slice(13, 15)}Z`,
    );
    const ttl = Number(url.searchParams.get('X-Amz-Expires'));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(900);
    expect(signedAt + ttl * 1000).toBe(part.expiresAt.getTime());
    expect(part.expiresAt.getTime()).toBeLessThanOrEqual(deadline.getTime());
  });
});
