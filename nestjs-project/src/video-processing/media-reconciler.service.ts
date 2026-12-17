import { readdir, rm } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { join } from 'node:path';
import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type BeforeApplicationShutdown,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import processingConfig from '../config/processing.config';
import { VideoArtifactReconcilerService } from '../videos/video-artifact-reconciler.service';

@Injectable()
export class MediaReconcilerService
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly logger = new Logger(MediaReconcilerService.name);
  private timer?: NodeJS.Timeout;
  private active?: Promise<void>;
  private stopping = false;

  constructor(
    private readonly videos: VideoArtifactReconcilerService,
    @Inject(processingConfig.KEY)
    private readonly config: ConfigType<typeof processingConfig>,
  ) {}

  runOnce(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    if (this.active) return this.active;
    this.active = this.reconcile().finally(() => {
      this.active = undefined;
    });
    return this.active;
  }

  private async reconcile(): Promise<void> {
    await this.videos.runOnce();
    let entries: Dirent[];
    try {
      entries = await readdir(this.config.temporaryDirectory, {
        withFileTypes: true,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const match =
        /^job-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-\d+-[A-Za-z0-9]+$/.exec(
          entry.name,
        );
      if (!entry.isDirectory() || !match) continue;
      await this.videos.whenIdle(match[1], async () => {
        await rm(join(this.config.temporaryDirectory, entry.name), {
          recursive: true,
          force: true,
        });
      });
    }
  }

  onApplicationBootstrap(): void {
    this.schedule();
  }
  private schedule(): void {
    if (this.stopping) return;
    this.timer = setTimeout(() => void this.tick(), 60_000);
    this.timer.unref();
  }
  private async tick(): Promise<void> {
    try {
      await this.runOnce();
    } catch {
      this.logger.warn(
        'Media reconciliation deferred; retained active resources',
      );
    } finally {
      this.schedule();
    }
  }
  async beforeApplicationShutdown(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.timer);
    try {
      await this.active;
    } catch {
      this.logger.warn('Media shutdown retained pending reconciliation');
    }
  }
}
