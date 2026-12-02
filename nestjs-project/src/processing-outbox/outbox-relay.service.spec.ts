import { Test, type TestingModule } from '@nestjs/testing';
import { OutboxRelayService } from './outbox-relay.service';
import { OutboxRelayRepository } from './outbox-relay.repository';
import { ProcessingQueueService } from '../processing-queue/processing-queue.service';
import {
  PROCESSING_REQUESTED,
  ProcessingOutbox,
} from './entities/processing-outbox.entity';

describe('OutboxRelayService', () => {
  let module: TestingModule;
  let relay: OutboxRelayService;
  const events = {
    claim: jest.fn(),
    acknowledge: jest.fn(),
    release: jest.fn(),
  };
  const queue = { publish: jest.fn() };
  const event = Object.assign(new ProcessingOutbox(), {
    id: 'event',
    payload: { eventId: 'event', videoId: 'video', processingVersion: 1 },
    eventType: PROCESSING_REQUESTED,
    publishAttempts: 1,
  });
  beforeEach(async () => {
    jest.resetAllMocks();
    events.claim.mockResolvedValueOnce(event).mockResolvedValue(null);
    events.acknowledge.mockResolvedValue(true);
    module = await Test.createTestingModule({
      providers: [
        OutboxRelayService,
        { provide: OutboxRelayRepository, useValue: events },
        { provide: ProcessingQueueService, useValue: queue },
      ],
    }).compile();
    relay = module.get(OutboxRelayService);
  });
  afterEach(async () => {
    await module.close();
    jest.useRealTimers();
  });

  it('acknowledges only after enqueue resolves', async () => {
    let confirm!: () => void;
    queue.publish.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          confirm = resolve;
        }),
    );
    const running = relay.runOnce();
    await Promise.resolve();
    expect(events.acknowledge).not.toHaveBeenCalled();
    confirm();
    expect(await running).toBe(1);
    expect(queue.publish).toHaveBeenCalledWith(event.payload);
    expect(events.acknowledge).toHaveBeenCalledWith(event);
  });

  it('releases failed publication for retry and propagates the failure', async () => {
    queue.publish.mockRejectedValue(new Error('unavailable'));
    await expect(relay.runOnce()).rejects.toThrow('unavailable');
    expect(events.release).toHaveBeenCalledWith(event);
    expect(events.acknowledge).not.toHaveBeenCalled();
  });

  it('retains stable identity when confirmation fails after enqueue', async () => {
    events.acknowledge.mockRejectedValueOnce(
      new Error('confirmation interrupted'),
    );
    await expect(relay.runOnce()).rejects.toThrow('confirmation interrupted');
    events.claim.mockResolvedValueOnce(event).mockResolvedValue(null);
    expect(await relay.runOnce()).toBe(1);
    expect(queue.publish.mock.calls).toEqual([
      [event.payload],
      [event.payload],
    ]);
  });

  it('does not count a confirmation from a superseded lease', async () => {
    events.acknowledge.mockResolvedValue(false);
    expect(await relay.runOnce()).toBe(0);
  });

  it('does not overlap runs and drains publication before shutdown', async () => {
    let confirm!: () => void;
    queue.publish.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          confirm = resolve;
        }),
    );
    const running = relay.runOnce();
    expect(relay.runOnce()).toBe(running);
    await Promise.resolve();
    const stopped = relay.beforeApplicationShutdown();
    expect(await relay.runOnce()).toBe(0);
    confirm();
    await stopped;
    expect(await running).toBe(1);
    expect(events.claim).toHaveBeenCalledTimes(1);
  });

  it('cancels the scheduled poll on shutdown', async () => {
    jest.useFakeTimers();
    relay.onApplicationBootstrap();
    await relay.beforeApplicationShutdown();
    await jest.advanceTimersByTimeAsync(10000);
    expect(events.claim).not.toHaveBeenCalled();
  });
});
