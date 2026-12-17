import { join } from 'node:path';
import { stat } from 'node:fs/promises';
import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import processingConfig from '../config/processing.config';
import type { MediaMetadata } from '../videos/video.types';
import { MediaExecutor } from './media-executor';
import { MediaProcessingError } from './media-processing.error';

interface ProbeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
}

export interface InspectedMedia {
  durationSeconds: number;
  metadata: MediaMetadata;
}

const localInput = [
  '-protocol_whitelist',
  'file',
  '-f',
  'mov',
  '-enable_drefs',
  '0',
];

@Injectable()
export class MediaPipelineService {
  constructor(
    private readonly executor: MediaExecutor,
    @Inject(processingConfig.KEY)
    private readonly config: ConfigType<typeof processingConfig>,
  ) {}

  async inspect(path: string, signal?: AbortSignal): Promise<InspectedMedia> {
    const json = await this.executor.run(
      'ffprobe',
      [
        '-v',
        'error',
        ...localInput,
        '-show_entries',
        'format=duration,format_name:format_tags=major_brand:stream=codec_type,codec_name,width,height',
        '-of',
        'json',
        path,
      ],
      signal,
    );
    try {
      const data = JSON.parse(json) as {
        format?: {
          duration?: string;
          format_name?: string;
          tags?: { major_brand?: string };
        };
        streams?: ProbeStream[];
      };
      const brand = data.format?.tags?.major_brand?.trim();
      const durationSeconds = Number(data.format?.duration);
      const video = data.streams?.find(
        (stream) => stream.codec_type === 'video',
      );
      const audio = data.streams?.find(
        (stream) => stream.codec_type === 'audio',
      );
      if (
        !brand ||
        !/^(qt|isom|iso[2-9]|mp4[12]|avc1|M4V|MSNV)$/.test(brand) ||
        !data.format?.format_name?.split(',').includes('mov') ||
        !Number.isFinite(durationSeconds) ||
        durationSeconds <= 0 ||
        !video?.codec_name ||
        !Number.isInteger(video.width) ||
        !Number.isInteger(video.height) ||
        video.width! < 2 ||
        video.height! < 2 ||
        (audio && !audio.codec_name)
      )
        throw new MediaProcessingError('MEDIA_INVALID');
      if (video.width! > 8192 || video.height! > 8192)
        throw new MediaProcessingError('PROCESSING_RESOURCE_LIMIT');
      return {
        durationSeconds,
        metadata: {
          container: brand === 'qt' ? 'mov' : 'mp4',
          videoCodec: video.codec_name,
          audioCodec: audio?.codec_name ?? null,
          width: video.width!,
          height: video.height!,
        },
      };
    } catch (error) {
      if (error instanceof MediaProcessingError) throw error;
      throw new MediaProcessingError('MEDIA_INVALID');
    }
  }

  async produce(
    input: string,
    directory: string,
    maxOutputBytes: number,
    signal?: AbortSignal,
  ): Promise<InspectedMedia & { playback: string; thumbnail: string }> {
    const original = await this.inspect(input, signal);
    const playback = join(directory, 'playback.mp4');
    const thumbnail = join(directory, 'thumbnail.jpg');
    const common = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-y',
      '-xerror',
      '-max_alloc',
      '268435456',
      '-filter_threads',
      String(this.config.threads),
      '-threads',
      String(this.config.threads),
    ];
    // Always decode/transcode: no unvalidated compressed stream is copied.
    // Default autorotate applies the display matrix before scaling and encoding.
    await this.executor.run(
      'ffmpeg',
      [
        ...common,
        '-err_detect',
        'explode',
        ...localInput,
        '-i',
        input,
        '-map',
        '0:v:0',
        '-map',
        '0:a:0?',
        '-map_metadata',
        '-1',
        '-map_chapters',
        '-1',
        '-vf',
        'scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-preset',
        'veryfast',
        '-crf',
        '23',
        '-threads',
        String(this.config.threads),
        '-c:a',
        'aac',
        '-b:a',
        '128k',
        '-movflags',
        '+faststart',
        '-fs',
        String(maxOutputBytes),
        playback,
      ],
      signal,
    );
    if ((await stat(playback)).size >= maxOutputBytes)
      throw new MediaProcessingError('PROCESSING_RESOURCE_LIMIT');
    const produced = await this.inspect(playback, signal);
    if (Math.abs(produced.durationSeconds - original.durationSeconds) > 0.25)
      throw new MediaProcessingError('MEDIA_INVALID');
    // Verify complete decoding of the finished derivative, not just its header.
    await this.executor.run(
      'ffmpeg',
      [
        ...common,
        '-err_detect',
        'explode',
        ...localInput,
        '-i',
        playback,
        '-map',
        '0:v:0',
        '-map',
        '0:a:0?',
        '-f',
        'null',
        '-',
      ],
      signal,
    );
    await this.executor.run(
      'ffmpeg',
      [
        ...common,
        ...localInput,
        '-i',
        playback,
        '-map',
        '0:v:0',
        '-frames:v',
        '1',
        '-vf',
        "scale='min(640,iw)':-2",
        '-q:v',
        '2',
        '-fs',
        '1048576',
        thumbnail,
      ],
      signal,
    );
    const thumbnailSize = (await stat(thumbnail)).size;
    if (thumbnailSize < 1 || thumbnailSize >= 1048576)
      throw new MediaProcessingError('PROCESSING_RESOURCE_LIMIT');
    return { ...produced, playback, thumbnail };
  }
}
