import type { ConfigType } from '@nestjs/config';
import storageConfig from '../config/storage.config';
import {
  storageFixture,
  uploadPart,
  compositeSHA256,
} from '../storage/storage-test.fixture';
import {
  createVideoPersistenceTest,
  createVideoOwner,
} from '../test/video-persistence-test';
import { StartUploadService } from './start-upload.service';
import { UploadSession } from './entities/upload-session.entity';
import type { StoragePort } from '../storage/storage.port';

export async function reconciliationFixture() {
  const storage = await storageFixture();
  let harness: Awaited<ReturnType<typeof createVideoPersistenceTest>>;
  try {
    harness = await createVideoPersistenceTest(
      storage.module.get<ConfigType<typeof storageConfig>>(storageConfig.KEY),
    );
  } catch (error) {
    await storage.cleanup();
    throw error;
  }
  return {
    ...harness,
    storage: storage.storage,
    async start() {
      const owner = await createVideoOwner(harness.dataSource);
      const response = await harness.module
        .get(StartUploadService)
        .start(owner.ownerId, 'reconcile', {
          originalFilename: 'clip.mp4',
          sizeBytes: 5,
          contentType: 'video/mp4',
        });
      const session = await harness.dataSource.manager.findOneByOrFail(
        UploadSession,
        { id: response.response.uploadSessionId },
      );
      await uploadPart(
        storage.storage,
        session.objectKey,
        session.storageUploadId!,
        1,
        Buffer.from('bytes'),
      );
      const { parts } = await storage.storage.listParts(
        session.objectKey,
        session.storageUploadId!,
      );
      return {
        ...owner,
        session,
        input: {
          parts,
          checksumSHA256: compositeSHA256(
            parts.map((part) => part.checksumSHA256),
          ),
        },
      };
    },
    async cleanup() {
      try {
        await harness.close();
      } finally {
        await storage.cleanup();
      }
    },
  };
}

export async function putReconciliationObject(
  storage: StoragePort,
  key: string,
): Promise<void> {
  const uploadId = await storage.initiate(key, 'application/octet-stream');
  await uploadPart(storage, key, uploadId, 1, Buffer.from('bytes'));
  const { parts } = await storage.listParts(key, uploadId);
  await storage.complete(
    key,
    uploadId,
    parts,
    compositeSHA256(parts.map((part) => part.checksumSHA256)),
  );
}
