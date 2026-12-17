import { randomUUID } from 'node:crypto';
import { UploadSession } from './entities/upload-session.entity';
import { UploadSessionsService } from './upload-sessions.service';
import { VideosService } from '../videos/videos.service';
import {
  createVideoPersistenceTest,
  createVideoOwner,
  type VideoPersistenceTest,
} from '../test/video-persistence-test';
import type { ReserveUploadSession } from './upload-session.types';

describe('Upload session reservations (integration)', () => {
  let fixture: VideoPersistenceTest;
  let sessions: UploadSessionsService;
  beforeAll(async () => {
    fixture = await createVideoPersistenceTest();
    sessions = fixture.module.get(UploadSessionsService);
  }, 120000);
  afterAll(async () => {
    if (fixture) await fixture.close();
  });

  async function input(ownerId?: string): Promise<ReserveUploadSession> {
    const owner =
      ownerId ?? (await createVideoOwner(fixture.dataSource)).ownerId;
    const video = await fixture.module
      .get(VideosService)
      .createDraft(owner, 'clip.mp4');
    return {
      ownerId: owner,
      videoId: video.id,
      idempotencyKey: randomUUID(),
      requestFingerprint: 'sha256-fingerprint',
      declaredSizeBytes: '10000000000',
      objectKey: `channels/test/videos/${video.id}/original`,
    };
  }

  it('admits only two of three concurrent reservations for one owner', async () => {
    const owner = await createVideoOwner(fixture.dataSource);
    const values = await Promise.all([
      input(owner.ownerId),
      input(owner.ownerId),
      input(owner.ownerId),
    ]);
    const results = await Promise.allSettled(
      values.map((value) => sessions.reserve(value)),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    const failure = results.find((r) => r.status === 'rejected');
    expect(failure).toMatchObject({
      reason: { errorCode: 'UPLOAD_SESSION_LIMIT' },
    });
    expect(
      await fixture.dataSource
        .getRepository(UploadSession)
        .countBy({ ownerId: owner.ownerId }),
    ).toBe(2);
  });

  it('serializes concurrent requests for the same owner and key into one identity', async () => {
    const value = await input();
    const result = await Promise.all([
      sessions.reserve(value),
      sessions.reserve(value),
      sessions.reserve(value),
    ]);
    expect(new Set(result.map((s) => s.id)).size).toBe(1);
    expect(
      await fixture.dataSource
        .getRepository(UploadSession)
        .countBy({ ownerId: value.ownerId }),
    ).toBe(1);
    await expect(
      sessions.reserve({ ...value, requestFingerprint: 'different-request' }),
    ).rejects.toMatchObject({ errorCode: 'IDEMPOTENCY_CONFLICT' });
  });

  it('enforces owner/key uniqueness and both foreign keys even for direct inserts', async () => {
    const value = await input();
    await sessions.reserve(value);
    const repo = fixture.dataSource.getRepository(UploadSession);
    const values = { ...value, expiresAt: new Date(Date.now() + 10000) };
    await expect(repo.insert(values)).rejects.toMatchObject({
      driverError: {
        code: '23505',
        constraint: 'UQ_upload_sessions_owner_key',
      },
    });
    await expect(
      repo.insert({
        ...values,
        idempotencyKey: randomUUID(),
        ownerId: randomUUID(),
      }),
    ).rejects.toMatchObject({ driverError: { code: '23503' } });
    await expect(
      repo.insert({
        ...values,
        idempotencyKey: randomUUID(),
        videoId: randomUUID(),
      }),
    ).rejects.toMatchObject({ driverError: { code: '23503' } });
  });

  it('counts initiating, uploading and completing until a terminal transition', async () => {
    const owner = await createVideoOwner(fixture.dataSource);
    const first = await sessions.reserve(await input(owner.ownerId));
    const second = await sessions.reserve(await input(owner.ownerId));
    const repo = fixture.dataSource.getRepository(UploadSession);
    await repo.update(first.id, { status: 'uploading' });
    await repo.update(second.id, { status: 'completing' });
    const third = await input(owner.ownerId);
    await expect(sessions.reserve(third)).rejects.toMatchObject({
      errorCode: 'UPLOAD_SESSION_LIMIT',
    });
    await repo.update(first.id, { status: 'aborted' });
    expect(await sessions.reserve(third)).toMatchObject({
      status: 'initiating',
      checksumAlgorithm: 'SHA256',
      declaredSizeBytes: '10000000000',
    });
  });

  it('scopes limits and idempotency to the owner and preserves recovery defaults', async () => {
    const one = await input();
    const two = { ...(await input()), idempotencyKey: one.idempotencyKey };
    const before = Date.now();
    const [first, second] = await Promise.all([
      sessions.reserve(one),
      sessions.reserve(two),
    ]);
    expect(first.id).not.toBe(second.id);
    expect(first).toMatchObject({
      storageUploadId: null,
      checksumValue: null,
      completedAt: null,
      status: 'initiating',
    });
    expect(first.expiresAt.getTime()).toBeGreaterThanOrEqual(
      before + 24 * 60 * 60 * 1000,
    );
    expect(first.expiresAt.getTime()).toBeLessThanOrEqual(
      Date.now() + 24 * 60 * 60 * 1000,
    );
  });

  it('rolls back reservations and releases the owner lock with the caller transaction', async () => {
    const value = await input();
    await expect(
      fixture.dataSource.transaction(async (manager) => {
        await sessions.reserve(value, manager);
        throw new Error('rollback reservation');
      }),
    ).rejects.toThrow('rollback reservation');
    expect(
      await fixture.dataSource
        .getRepository(UploadSession)
        .countBy({ ownerId: value.ownerId }),
    ).toBe(0);
    expect((await sessions.reserve(value)).status).toBe('initiating');
  });
});
