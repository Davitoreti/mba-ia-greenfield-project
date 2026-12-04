export const STORAGE_FILES = Symbol('STORAGE_FILES');

export class StorageTransferLimitError extends Error {
  constructor() {
    super('Storage transfer exceeded its byte limit');
  }
}

export interface StorageFilesPort {
  download(
    key: string,
    destination: string,
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<number>;
  upload(
    key: string,
    source: string,
    contentType: string,
    signal: AbortSignal,
  ): Promise<void>;
}
