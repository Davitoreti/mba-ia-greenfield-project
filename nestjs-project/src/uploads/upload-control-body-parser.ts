import type { INestApplication } from '@nestjs/common';
import { json } from 'express';

export function configureUploadControlBodyParser(app: INestApplication): void {
  // Register before app.init(), ahead of Nest's default 100 KiB JSON parser.
  // This bounded allowance is for manifests only; file bytes go to storage.
  app.use(
    /^\/videos\/upload-sessions\/[^/]+\/completion\/?$/,
    json({ limit: '2mb' }),
  );
  // Nest detects parsers by middleware name, even when mounted on one route.
  // Explicitly retain its default JSON behavior for every other endpoint.
  app.use(json());
}
