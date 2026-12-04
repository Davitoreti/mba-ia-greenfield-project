import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import {
  S3Client,
  GetObjectCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  type CompletedPart,
} from '@aws-sdk/client-s3';
import storageConfig from '../config/storage.config';
import { StorageError } from './storage.errors';
import {
  StorageTransferLimitError,
  type StorageFilesPort,
} from './storage-files.port';

@Injectable()
export class S3StorageFilesAdapter
  implements StorageFilesPort, OnModuleDestroy
{
  private readonly client: S3Client;

  constructor(
    @Inject(storageConfig.KEY)
    private readonly config: ConfigType<typeof storageConfig>,
  ) {
    this.client = new S3Client({
      endpoint: config.endpoint,
      region: config.region,
      forcePathStyle: config.forcePathStyle,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
      maxAttempts: 1,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }

  onModuleDestroy(): void {
    this.client.destroy();
  }

  async download(
    key: string,
    destination: string,
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<number> {
    try {
      const response = await this.client.send(
        new GetObjectCommand({ Bucket: this.config.bucket, Key: key }),
        { abortSignal: signal },
      );
      if (!(response.Body instanceof Readable))
        throw new StorageError('STORAGE_UNAVAILABLE');
      let bytes = 0;
      const limiter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          bytes += chunk.length;
          callback(
            bytes > maxBytes ? new StorageTransferLimitError() : null,
            chunk,
          );
        },
      });
      await pipeline(
        response.Body,
        limiter,
        createWriteStream(destination, { flags: 'wx', mode: 0o600 }),
        { signal },
      );
      return bytes;
    } catch (error) {
      if (error instanceof StorageTransferLimitError) throw error;
      throw new StorageError('STORAGE_UNAVAILABLE');
    }
  }

  async upload(
    key: string,
    source: string,
    contentType: string,
    signal: AbortSignal,
  ): Promise<void> {
    let file: FileHandle | undefined;
    let uploadId: string | undefined;
    try {
      file = await open(source, 'r');
      const created = await this.client.send(
        new CreateMultipartUploadCommand({
          Bucket: this.config.bucket,
          Key: key,
          ContentType: contentType,
          ChecksumAlgorithm: 'SHA256',
          ChecksumType: 'COMPOSITE',
        }),
        { abortSignal: signal },
      );
      uploadId = created.UploadId;
      if (!uploadId) throw new StorageError('STORAGE_UNAVAILABLE');
      const parts: CompletedPart[] = [];
      const hashes: Buffer[] = [];
      const buffer = Buffer.alloc(8 * 1024 * 1024);
      while (true) {
        signal.throwIfAborted();
        // FileHandle.read is allowed to return a short read before EOF.
        let bytes = 0;
        while (bytes < buffer.length) {
          const read = await file.read(
            buffer,
            bytes,
            buffer.length - bytes,
            null,
          );
          if (read.bytesRead === 0) break;
          bytes += read.bytesRead;
        }
        if (!bytes) break;
        const body = buffer.subarray(0, bytes);
        const hash = createHash('sha256').update(body).digest();
        const partNumber = parts.length + 1;
        const result = await this.client.send(
          new UploadPartCommand({
            Bucket: this.config.bucket,
            Key: key,
            UploadId: uploadId,
            PartNumber: partNumber,
            Body: body,
            ContentLength: bytes,
            ChecksumSHA256: hash.toString('base64'),
          }),
          { abortSignal: signal },
        );
        if (!result.ETag) throw new StorageError('STORAGE_UNAVAILABLE');
        parts.push({
          PartNumber: partNumber,
          ETag: result.ETag,
          ChecksumSHA256: hash.toString('base64'),
        });
        hashes.push(hash);
      }
      if (!parts.length) throw new StorageError('STORAGE_UNAVAILABLE');
      await this.client.send(
        new CompleteMultipartUploadCommand({
          Bucket: this.config.bucket,
          Key: key,
          UploadId: uploadId,
          MultipartUpload: { Parts: parts },
          ChecksumType: 'COMPOSITE',
          ChecksumSHA256: `${createHash('sha256').update(Buffer.concat(hashes)).digest('base64')}-${parts.length}`,
        }),
        { abortSignal: signal },
      );
    } catch {
      if (uploadId) {
        try {
          await this.client.send(
            new AbortMultipartUploadCommand({
              Bucket: this.config.bucket,
              Key: key,
              UploadId: uploadId,
            }),
            { abortSignal: AbortSignal.timeout(5000) },
          );
        } catch {
          // Report failure; abandoned multipart remains discoverable by reconciliation.
          throw new StorageError('STORAGE_UNAVAILABLE');
        }
      }
      throw new StorageError('STORAGE_UNAVAILABLE');
    } finally {
      await file?.close();
    }
  }
}
