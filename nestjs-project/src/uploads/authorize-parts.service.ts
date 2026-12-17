import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { STORAGE, type StoragePort } from '../storage/storage.port';
import { StorageError } from '../storage/storage.errors';
import { UploadSessionsRepository } from './upload-sessions.repository';
import {
  StorageUnavailableException,
  UploadSessionExpiredException,
} from './start-upload.exceptions';
import {
  UploadPartsInvalidException,
  UploadSessionNotFoundException,
  UploadStateConflictException,
} from './upload-session.exceptions';
import type { AuthorizePartsDto } from './dto/authorize-parts.dto';
import type { AuthorizePartsResponseDto } from './dto/authorize-parts-response.dto';

@Injectable()
export class AuthorizePartsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly sessions: UploadSessionsRepository,
    @Inject(STORAGE) private readonly storage: StoragePort,
  ) {}

  async authorize(
    ownerId: string,
    sessionId: string,
    input: AuthorizePartsDto,
  ): Promise<AuthorizePartsResponseDto> {
    const session = await this.sessions.findOwned(
      sessionId,
      ownerId,
      this.dataSource.manager,
    );
    if (!session) throw new UploadSessionNotFoundException();
    if (
      session.status === 'expired' ||
      session.expiresAt.getTime() - Date.now() < 1000
    )
      throw new UploadSessionExpiredException();
    if (session.status !== 'uploading' || !session.storageUploadId)
      throw new UploadStateConflictException();
    const checksums = new Map(
      input.checksums.map((part) => [part.partNumber, part.checksumSHA256]),
    );
    if (
      !input.partNumbers.length ||
      input.partNumbers.length > 10000 ||
      new Set(input.partNumbers).size !== input.partNumbers.length ||
      input.checksums.length !== input.partNumbers.length ||
      checksums.size !== input.partNumbers.length ||
      input.partNumbers.some(
        (number) =>
          !Number.isInteger(number) ||
          number < 1 ||
          number > 10000 ||
          !checksums.has(number) ||
          Buffer.from(checksums.get(number)!, 'base64').length !== 32 ||
          Buffer.from(checksums.get(number)!, 'base64').toString('base64') !==
            checksums.get(number),
      )
    )
      throw new UploadPartsInvalidException();
    const parts: AuthorizePartsResponseDto['parts'] = [];
    for (const partNumber of input.partNumbers) {
      const expiresIn = Math.min(
        900,
        Math.floor((session.expiresAt.getTime() - Date.now()) / 1000),
      );
      if (expiresIn < 1) throw new UploadSessionExpiredException();
      try {
        const authorization = await this.storage.authorizePart(
          session.objectKey,
          session.storageUploadId,
          partNumber,
          checksums.get(partNumber)!,
          expiresIn,
          session.expiresAt,
        );
        parts.push({ partNumber, ...authorization });
      } catch (error) {
        if (error instanceof StorageError)
          throw new StorageUnavailableException();
        throw error;
      }
    }
    return { parts };
  }
}
