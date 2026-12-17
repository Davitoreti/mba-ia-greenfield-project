import { stat } from 'node:fs/promises';
import { Test, type TestingModule } from '@nestjs/testing';
import type { ConfigType } from '@nestjs/config';
import storageConfig from '../config/storage.config';
import processingConfig from '../config/processing.config';
import { storageFixture } from '../storage/storage-test.fixture';
import { storageKey } from '../storage/storage-key';
import {
  STORAGE_FILES,
  type StorageFilesPort,
} from '../storage/storage-files.port';
import { mediaFixture } from '../video-processing/media-test.fixture';
import { MediaArtifactsService } from '../video-processing/media-artifacts.service';
import { VideoProcessingModule } from '../video-processing/video-processing.module';
import { VideoProcessingStateService } from '../videos/video-processing-state.service';
import { VideosService } from '../videos/videos.service';
import { Video } from '../videos/entities/video.entity';
import { createVideoPersistenceTest } from './video-persistence-test';

export async function videoStatusFixture() {
  const storage = await storageFixture();
  let media: Awaited<ReturnType<typeof mediaFixture>> | undefined;
  let harness:
    | Awaited<ReturnType<typeof createVideoPersistenceTest>>
    | undefined;
  let processing: TestingModule | undefined;
  const close = async (): Promise<void> => {
    try {
      if (processing) await processing.close();
    } finally {
      try {
        if (harness) await harness.close();
      } finally {
        try {
          if (media) await media.cleanup();
        } finally {
          await storage.cleanup();
        }
      }
    }
  };
  try {
    media = await mediaFixture();
    const config = storage.module.get<ConfigType<typeof storageConfig>>(
      storageConfig.KEY,
    );
    harness = await createVideoPersistenceTest(config);
    processing = await Test.createTestingModule({
      imports: [VideoProcessingModule],
    })
      .overrideProvider(storageConfig.KEY)
      .useValue(config)
      .overrideProvider(processingConfig.KEY)
      .useValue(media.config)
      .compile();
    const source = await media.create();
    const sizeBytes = (await stat(source)).size;
    const database = harness;
    const processor = processing;
    return {
      storage,
      harness,
      config,
      close,
      async ready(ownerId: string): Promise<Video> {
        const videos = database.module.get(VideosService);
        const draft = await videos.createDraft(ownerId, 'clip.mp4');
        const key = storageKey(draft.channelId, draft.id, 'original');
        await processor
          .get<StorageFilesPort>(STORAGE_FILES)
          .upload(key, source, 'video/mp4', AbortSignal.timeout(10000));
        await database.dataSource.transaction(async (manager) =>
          videos.acceptOriginal(draft.id, 1, key, String(sizeBytes), manager),
        );
        await database.module
          .get(VideoProcessingStateService)
          .exclusively(draft.id, 1, async (state) => {
            const result = await processor.get(MediaArtifactsService).process(
              {
                channelId: draft.channelId,
                videoId: draft.id,
                processingVersion: 1,
                originalObjectKey: key,
                sizeBytes,
              },
              state.signal,
            );
            await state.ready(result);
          });
        return database.dataSource
          .getRepository(Video)
          .findOneByOrFail({ id: draft.id });
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
