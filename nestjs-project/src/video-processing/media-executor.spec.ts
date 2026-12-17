import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { Test, type TestingModule } from '@nestjs/testing';
import processingConfig from '../config/processing.config';
import { MEDIA_SPAWN, MediaExecutor } from './media-executor';

describe('MediaExecutor', () => {
  let module: TestingModule;
  let executor: MediaExecutor;
  let child: EventEmitter & { stdout: PassThrough; kill: jest.Mock };
  const spawn = jest.fn();

  beforeEach(async () => {
    jest.useFakeTimers();
    spawn.mockReset();
    child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      kill: jest.fn(),
    });
    spawn.mockReturnValue(child);
    module = await Test.createTestingModule({
      providers: [
        MediaExecutor,
        { provide: MEDIA_SPAWN, useValue: spawn },
        {
          provide: processingConfig.KEY,
          useValue: { ...processingConfig(), timeoutMs: 1000 },
        },
      ],
    }).compile();
    executor = module.get(MediaExecutor);
  });

  afterEach(async () => {
    child.stdout.destroy();
    await module.close();
    jest.useRealTimers();
  });

  it('passes literal arguments without a shell and collects bounded stdout', async () => {
    const args = ['-i', '/tmp/a;$(touch injected).mov'];
    const operation = executor.run('ffprobe', args);
    child.stdout.write('{"streams":[]}');
    child.emit('close', 0, null);
    await expect(operation).resolves.toBe('{"streams":[]}');
    expect(spawn).toHaveBeenCalledWith(processingConfig().ffprobePath, args, {
      shell: false,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    expect(jest.getTimerCount()).toBe(0);
  });

  it('escalates timeout to SIGKILL and waits for close before rejecting', async () => {
    const operation = executor.run('ffmpeg', []);
    const rejected = expect(operation).rejects.toMatchObject({
      error: 'PROCESSING_RESOURCE_LIMIT',
    });
    jest.advanceTimersByTime(1000);
    expect(child.kill).toHaveBeenLastCalledWith('SIGTERM');
    jest.advanceTimersByTime(250);
    expect(child.kill).toHaveBeenLastCalledWith('SIGKILL');
    child.emit('close', null, 'SIGKILL');
    await rejected;
    expect(jest.getTimerCount()).toBe(0);
  });

  it('cancels an active child and never spawns an already cancelled request', async () => {
    const controller = new AbortController();
    const operation = executor.run('ffmpeg', [], controller.signal);
    const rejected = expect(operation).rejects.toMatchObject({
      error: 'PROCESSING_FAILED',
    });
    controller.abort();
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    child.emit('close', null, 'SIGTERM');
    await rejected;
    await expect(
      executor.run('ffmpeg', [], controller.signal),
    ).rejects.toMatchObject({ error: 'PROCESSING_FAILED' });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('terminates excessive stdout and hides binary diagnostics on failure', async () => {
    const operation = executor.run('ffprobe', []);
    const rejected = expect(operation).rejects.toMatchObject({
      error: 'PROCESSING_RESOURCE_LIMIT',
    });
    child.stdout.write(Buffer.alloc(1024 * 1024 + 1));
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    child.emit('close', null, 'SIGTERM');
    await rejected;
    const missing = executor.run('ffmpeg', []);
    const missingRejected = expect(missing).rejects.toMatchObject({
      error: 'PROCESSING_FAILED',
      message: 'Media processing could not be completed',
    });
    child.emit('error', new Error('/private/input secret command failed'));
    child.emit('close', -2, null);
    await missingRejected;
  });

  it('treats a decoder failure as permanent invalid media', async () => {
    const operation = executor.run('ffmpeg', []);
    child.emit('close', 1, null);
    await expect(operation).rejects.toMatchObject({
      error: 'MEDIA_INVALID',
      retryable: false,
    });
  });

  it('sanitizes a synchronous spawn failure without leaving timers', async () => {
    spawn.mockImplementationOnce(() => {
      throw new Error('/private/config/invalid-binary');
    });
    await expect(executor.run('ffmpeg', [])).rejects.toMatchObject({
      error: 'PROCESSING_FAILED',
      message: 'Media processing could not be completed',
    });
    expect(jest.getTimerCount()).toBe(0);
  });
});
