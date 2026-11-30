import { Test, type TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import type { ConfigType } from '@nestjs/config';
import storageConfig from '../config/storage.config';
import {
  sha256,
  storageFixture,
  uploadPart,
} from '../storage/storage-test.fixture';
import {
  createVideoOwner,
  createVideoPersistenceTest,
} from '../test/video-persistence-test';
import { UploadSession } from './entities/upload-session.entity';
import { GetUploadService } from './get-upload.service';
import { StartUploadService } from './start-upload.service';
import { UploadsModule } from './uploads.module';
import { UploadSessionNotFoundException } from './upload-session.exceptions';

describe('Resume upload with PostgreSQL and MinIO', () => {
  let storage: Awaited<ReturnType<typeof storageFixture>>;
  let harness: Awaited<ReturnType<typeof createVideoPersistenceTest>>;
  let restarted: TestingModule | undefined;
  let ownerId: string;
  beforeAll(async () => {
    storage = await storageFixture();
    harness = await createVideoPersistenceTest(
      storage.module.get<ConfigType<typeof storageConfig>>(storageConfig.KEY),
    );
  });
  afterAll(async () => {
    try {
      if (restarted) await restarted.close();
    } finally {
      try {
        if (harness) await harness.close();
      } finally {
        if (storage) await storage.cleanup();
      }
    }
  });
  beforeEach(async () => {
    ownerId = (await createVideoOwner(harness.dataSource)).ownerId;
  });
  async function start(): Promise<UploadSession> {
    const result = await harness.module
      .get(StartUploadService)
      .start(ownerId, 'resume', {
        originalFilename: 'clip.mp4',
        sizeBytes: 100,
        contentType: 'video/mp4',
      });
    return harness.dataSource.manager.findOneByOrFail(UploadSession, {
      id: result.response.uploadSessionId,
    });
  }

  it('reads current storage parts and resumes with a fresh DI container', async () => {
    const session = await start();
    const body = Buffer.from('received part');
    for (const number of [1, 2, 3])
      await uploadPart(
        storage.storage,
        session.objectKey,
        session.storageUploadId!,
        number,
        body,
      );
    const first = await harness.module
      .get(GetUploadService)
      .get(ownerId, session.id);
    expect(first.parts.map((part) => part.partNumber)).toEqual([1, 2, 3]);
    expect(first.parts[0]).toMatchObject({
      sizeBytes: body.length,
      checksumSHA256: sha256(body),
    });
    expect(first.parts[0].etag).toBeTruthy();

    restarted = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          ...harness.dataSource.options,
          migrationsRun: false,
        }),
        UploadsModule,
      ],
    })
      .overrideProvider(storageConfig.KEY)
      .useValue(
        storage.module.get<ConfigType<typeof storageConfig>>(storageConfig.KEY),
      )
      .compile();
    await uploadPart(
      storage.storage,
      session.objectKey,
      session.storageUploadId!,
      4,
      body,
    );
    const result = await restarted
      .get(GetUploadService)
      .get(ownerId, session.id, 2);
    expect(result).toMatchObject({
      videoId: first.videoId,
      publicId: first.publicId,
      uploadSessionId: session.id,
      nextPartNumberMarker: null,
    });
    expect(result.parts.map((part) => part.partNumber)).toEqual([3, 4]);
    expect(
      (
        await harness.dataSource.manager.findOneByOrFail(UploadSession, {
          id: session.id,
        })
      ).storageUploadId,
    ).toBe(session.storageUploadId);
  });
  it('scopes the real database lookup to its owner, even for expired sessions', async () => {
    const session = await start();
    const other = await createVideoOwner(harness.dataSource);
    await harness.dataSource.manager.update(UploadSession, session.id, {
      expiresAt: new Date(0),
    });
    await expect(
      harness.module.get(GetUploadService).get(other.ownerId, session.id),
    ).rejects.toThrow(UploadSessionNotFoundException);
  });
});
