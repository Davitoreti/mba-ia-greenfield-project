import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import processingConfig from '../config/processing.config';
import { MediaExecutor, mediaSpawnProvider } from './media-executor';
import { MediaPipelineService } from './media-pipeline.service';

export const execMedia = promisify(execFile);

export async function mediaFixture() {
  const root = await mkdtemp(join(tmpdir(), 'streamtube-si035-'));
  const config = {
    ...processingConfig(),
    temporaryDirectory: join(root, 'jobs'),
    timeoutMs: 30000,
  };
  await mkdir(config.temporaryDirectory);
  const module = await Test.createTestingModule({
    providers: [
      MediaExecutor,
      mediaSpawnProvider,
      MediaPipelineService,
      { provide: processingConfig.KEY, useValue: config },
    ],
  }).compile();
  return {
    root,
    config,
    module,
    pipeline: module.get(MediaPipelineService),
    async create(
      name = 'input.mp4',
      audio = true,
      mov = false,
    ): Promise<string> {
      const path = join(root, name);
      await execMedia(
        config.ffmpegPath,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-nostdin',
          '-y',
          '-f',
          'lavfi',
          '-i',
          'testsrc2=size=96x64:rate=12',
          ...(audio
            ? ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100']
            : []),
          '-t',
          '1',
          '-c:v',
          mov ? 'mpeg4' : 'libx264',
          '-threads',
          '1',
          ...(audio ? ['-c:a', mov ? 'pcm_s16le' : 'aac'] : []),
          '-pix_fmt',
          'yuv420p',
          '-movflags',
          '+faststart',
          path,
        ],
        { timeout: 10000 },
      );
      return path;
    },
    async output(): Promise<string> {
      return await mkdtemp(join(root, 'out-'));
    },
    async cleanup(): Promise<void> {
      await module.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

export async function mp4Atoms(path: string): Promise<string[]> {
  const bytes = await readFile(path);
  const atoms: string[] = [];
  for (let offset = 0; offset + 8 <= bytes.length; ) {
    const size = bytes.readUInt32BE(offset);
    atoms.push(bytes.toString('ascii', offset + 4, offset + 8));
    if (size < 8) break;
    offset += size;
  }
  return atoms;
}
