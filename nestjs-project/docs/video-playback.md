# Private progressive playback

An authenticated owner requests `POST /videos/:publicId/playback-authorizations`
without a request body. A ready video returns HTTP 200 with `publicId`, `url`,
`expiresAt` (ISO timestamp) and `contentType: "video/mp4"`. The URL authorizes
the private H.264/AAC faststart derivative for at most 15 minutes. Each new
authorization checks ownership, readiness and object existence again.

Send media requests directly to that storage URL. For example, send
`Range: bytes=0-1023`, then another byte range to seek. Storage returns HTTP 206,
the corresponding bytes, `Content-Length` and `Content-Range`; an interval beyond
the object's length returns HTTP 416. The API does not proxy video bytes.
Request another authorization after expiry. The original and thumbnail remain
private and are not returned by this endpoint.

Missing authentication returns 401. Missing videos and videos belonging to
another owner return the same 404 `VIDEO_NOT_FOUND`. A video still uploading,
processing, failed, or missing its delivery artifacts returns 409
`VIDEO_NOT_READY`. Storage control failures return 503 `STORAGE_UNAVAILABLE`.
Errors use the existing `{ statusCode, error, message }` envelope.

The signed URL is a temporary capability: anyone holding it can read its object
until expiry, and logout does not revoke an already issued URL. Do not record
the URL or its query string in application, client, proxy or analytics logs.

## Verification

Run from `nestjs-project/`, with all services ready:

```sh
docker compose exec -T -e DB_NAME=streamtube_test -e DB_DATABASE=streamtube_test nestjs-api npm test -- --runInBand --runTestsByPath src/videos/video-playback.integration-spec.ts
docker compose exec -T -e DB_NAME=streamtube_test -e DB_DATABASE=streamtube_test nestjs-api npm run test:e2e -- --runInBand --testTimeout=30000 --runTestsByPath test/videos-playback-authorizations.e2e-spec.ts
```

Tests generate a small real MP4 through the production media pipeline, persist
ready state and compare exact bytes for two partial reads against MinIO. They
also verify invalid ranges, private reads, expiry bounds, authentication,
ownership and pending states. Resources use isolated databases, buckets and
queue prefixes and are removed afterward. This verifies HTTP byte-range seek;
browser playback and the 10GB resource trial remain later validation work.
