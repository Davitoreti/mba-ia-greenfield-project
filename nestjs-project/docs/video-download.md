# Private original download

The authenticated owner requests `POST /videos/:publicId/download-authorizations`
with no body. A ready video returns HTTP 200 with `publicId`, `url` and
`expiresAt` (ISO timestamp). The URL delivers the validated original directly
from private storage with `Content-Disposition: attachment` and a safe UTF-8
filename. The API does not proxy media bytes. Original and playback derivative
remain stored while the video exists; issuing or using a URL removes neither.

`VIDEO_DELIVERY_TTL_SECONDS` configures delivery capabilities from 1 to 900
seconds, defaulting to 900. This applies to original, playback and thumbnail
delivery. Clients should request a fresh authorization after expiry.

Authentication is required (401). Other owners and nonexistent videos return
the same 404 `VIDEO_NOT_FOUND`. Uploading, processing, failed or incomplete
videos return 409 `VIDEO_NOT_READY`. Storage control failures return 503
`STORAGE_UNAVAILABLE`. Errors use `{ statusCode, error, message }`.

The stable public ID grants no access by itself. Signed URLs are temporary
capabilities: anyone holding one can use it until expiry. Logout or session
revocation does not invalidate an issued URL. Never log URLs or their query
strings. Filenames have paths and controls removed when the draft is created;
the storage adapter also strips header controls and signs an encoded UTF-8
attachment disposition.

## Verification

Run from `nestjs-project/`, with Docker services ready:

```sh
docker compose exec -T -e DB_NAME=streamtube_test -e DB_DATABASE=streamtube_test nestjs-api npm test -- --runInBand --runTestsByPath src/videos/video-download.integration-spec.ts src/videos/video-delivery.service.spec.ts
docker compose exec -T -e DB_NAME=streamtube_test -e DB_DATABASE=streamtube_test nestjs-api npm run test:e2e -- --runInBand --testTimeout=30000 --runTestsByPath test/videos-download-authorizations.e2e-spec.ts
```

Tests use real PostgreSQL, Redis, MinIO and FFmpeg, isolated databases, buckets
and queue prefixes. They exercise exact original bytes, retained artifacts,
attachment sanitization, ownership, readiness, authentication and expiry with
a real two-second configuration. Cleanup removes only isolated test resources.
This local verification does not establish AWS S3 compatibility or the 10GB
resource trial, which belong to separate validation work.
