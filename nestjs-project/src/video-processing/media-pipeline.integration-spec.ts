import { readFile, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { execMedia, mediaFixture, mp4Atoms } from './media-test.fixture';

describe('Real FFmpeg media pipeline', () => {
  let fixture: Awaited<ReturnType<typeof mediaFixture>>;
  beforeAll(async () => {
    fixture = await mediaFixture();
  });
  afterAll(async () => {
    if (fixture) await fixture.cleanup();
  });

  it.each(['mp4', 'mov'])(
    'fully decodes %s and produces private-ready H.264/AAC files with faststart',
    async (container) => {
      const input = await fixture.create(
        `input.${container}`,
        true,
        container === 'mov',
      );
      const original = await fixture.pipeline.inspect(input);
      expect(original.metadata.container).toBe(container);
      const result = await fixture.pipeline.produce(
        input,
        await fixture.output(),
        10_000_000,
      );
      expect(result.durationSeconds).toBeGreaterThan(0);
      expect(result.metadata).toEqual({
        container: 'mp4',
        videoCodec: 'h264',
        audioCodec: 'aac',
        width: 96,
        height: 64,
      });
      expect((await stat(result.thumbnail)).size).toBeGreaterThan(0);
      const atoms = await mp4Atoms(result.playback);
      expect(atoms).toEqual(expect.arrayContaining(['moov', 'mdat']));
      expect(atoms.indexOf('moov')).toBeLessThan(atoms.indexOf('mdat'));
    },
  );

  it('preserves the absence of audio without an artificial track', async () => {
    const input = await fixture.create('silent.mp4', false);
    const result = await fixture.pipeline.produce(
      input,
      await fixture.output(),
      10_000_000,
    );
    expect(result.metadata.audioCodec).toBeNull();
    const output = await fixture.pipeline.inspect(result.playback);
    expect(output.metadata.audioCodec).toBeNull();
  });

  it('applies a MOV display rotation to playback pixels and thumbnail', async () => {
    const source = await fixture.create('unrotated.mp4', false);
    const rotated = join(fixture.root, 'rotated.mov');
    await execMedia(fixture.config.ffmpegPath, [
      '-v',
      'error',
      '-y',
      '-i',
      source,
      '-c',
      'copy',
      '-metadata:s:v:0',
      'rotate=90',
      rotated,
    ]);
    const result = await fixture.pipeline.produce(
      rotated,
      await fixture.output(),
      10_000_000,
    );
    expect(result.metadata).toMatchObject({
      width: 64,
      height: 96,
      audioCodec: null,
    });
    const thumbnail = await execMedia(fixture.config.ffprobePath, [
      '-v',
      'error',
      '-show_entries',
      'stream=width,height',
      '-of',
      'json',
      result.thumbnail,
    ]);
    expect(JSON.parse(thumbnail.stdout)).toMatchObject({
      streams: [{ width: 64, height: 96 }],
    });
  });

  it('rejects invalid bytes and a faststart file truncated after its valid header', async () => {
    const invalid = join(fixture.root, 'invalid');
    await writeFile(invalid, 'this is not a video');
    await expect(
      fixture.pipeline.produce(invalid, await fixture.output(), 10_000_000),
    ).rejects.toMatchObject({ error: 'MEDIA_INVALID' });
    const source = await fixture.create('truncate-source.mp4');
    const bytes = await readFile(source);
    const truncated = join(fixture.root, 'truncated.mp4');
    await writeFile(
      truncated,
      bytes.subarray(0, Math.floor(bytes.length * 0.65)),
    );
    await expect(
      fixture.pipeline.produce(truncated, await fixture.output(), 10_000_000),
    ).rejects.toMatchObject({ error: 'MEDIA_INVALID' });
  });

  it('rejects output stopped by the disk budget rather than accepting a partial rendition', async () => {
    const input = await fixture.create('limited.mp4');
    await expect(
      fixture.pipeline.produce(input, await fixture.output(), 1024),
    ).rejects.toMatchObject({ error: 'PROCESSING_RESOURCE_LIMIT' });
  });
});
