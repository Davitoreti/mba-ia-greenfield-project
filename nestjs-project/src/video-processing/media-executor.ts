import { spawn } from 'node:child_process';
import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import processingConfig from '../config/processing.config';
import { MediaProcessingError } from './media-processing.error';

export const MEDIA_SPAWN = Symbol('MEDIA_SPAWN');
export const mediaSpawnProvider = { provide: MEDIA_SPAWN, useValue: spawn };

@Injectable()
export class MediaExecutor {
  constructor(
    @Inject(processingConfig.KEY)
    private readonly config: ConfigType<typeof processingConfig>,
    @Inject(MEDIA_SPAWN) private readonly spawnProcess: typeof spawn,
  ) {}

  async run(
    tool: 'ffmpeg' | 'ffprobe',
    args: string[],
    signal?: AbortSignal,
  ): Promise<string> {
    if (signal?.aborted) throw new MediaProcessingError('PROCESSING_FAILED');
    return await new Promise<string>((resolve, reject) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = this.spawnProcess(
          tool === 'ffmpeg' ? this.config.ffmpegPath : this.config.ffprobePath,
          args,
          { shell: false, stdio: ['ignore', 'pipe', 'ignore'] },
        );
      } catch {
        reject(new MediaProcessingError('PROCESSING_FAILED'));
        return;
      }
      let failure: MediaProcessingError | undefined;
      let output = '';
      let size = 0;
      let escalation: NodeJS.Timeout | undefined;
      const terminate = (error: MediaProcessingError): void => {
        if (failure) return;
        failure = error;
        child.kill('SIGTERM');
        escalation = setTimeout(() => child.kill('SIGKILL'), 250);
      };
      const cancel = (): void =>
        terminate(new MediaProcessingError('PROCESSING_FAILED'));
      const timeout = setTimeout(
        () => terminate(new MediaProcessingError('PROCESSING_RESOURCE_LIMIT')),
        this.config.timeoutMs,
      );
      signal?.addEventListener('abort', cancel, { once: true });
      // Bound ffprobe JSON even when a hostile file declares excessive streams.
      child.stdout?.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 1024 * 1024) {
          terminate(new MediaProcessingError('PROCESSING_RESOURCE_LIMIT'));
        } else {
          output += chunk.toString('utf8');
        }
      });
      child.once('error', () => {
        failure = new MediaProcessingError('PROCESSING_FAILED');
      });
      child.once('close', (code, exitSignal) => {
        clearTimeout(timeout);
        clearTimeout(escalation);
        signal?.removeEventListener('abort', cancel);
        if (failure) reject(failure);
        else if (exitSignal)
          reject(new MediaProcessingError('PROCESSING_RESOURCE_LIMIT'));
        else if (code !== 0) reject(new MediaProcessingError('MEDIA_INVALID'));
        else resolve(output);
      });
      if (signal?.aborted) cancel();
    });
  }
}
