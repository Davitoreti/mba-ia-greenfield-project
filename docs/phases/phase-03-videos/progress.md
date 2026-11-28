# phase-03-videos — Progress

**Status:** in_progress
**SIs:** 4/16 completed

### SI-03.1 — Preparar infraestrutura e dependências
- **Status:** completed
- **Tests:** No SI tests (Infra). Infrastructure verification passed: exact dependency versions, Compose config, focused ESLint/Prettier, TypeScript, application build and final worker image build. PostgreSQL/Redis/MinIO readiness, standard Compose worker bootstrap, internal DNS and Redis/MinIO restart persistence confirmed. No SI tests per plan (Infra); full test suite/full lint remain for phase-level final verification.
- **Observations:**
  - 2026-11-26: clean feature/phase-03-videos branch; backend dependencies available in the running nestjs-api container; all eight referenced test specs exist and are newer than the plan; no previous progress file. Root/subproject AGENTS.md and implement/testing-guide-nestjs-project/nestjs-best-practices skills read. Ported agent contracts discovered under .codex/agents. TaskCreate is unavailable in this session; this file records the 16 individual SI tasks.
  - Context7 responded for NestJS Bull and NestJS configuration. NestJS configuration documentation fell back to current rather than version 11; installed versions are @nestjs/config 4.0.3, @nestjs/core 11.1.16 and Joi 18.1.2. PostgreSQL MCP read-only SELECT current_database(), version() succeeded against streamtube (PostgreSQL 17.11); no database mutations.
  - Installed exact @aws-sdk/client-s3 3.1153.0, @aws-sdk/s3-request-presigner 3.1153.0, bullmq 5.81.5 and @nestjs/bullmq 11.0.5 inside the container. Checked engines/peers before installation; Node 25.6.0 satisfies requirements. package.json/package-lock.json changed.
  - BLOCKED: fixed MinIO releases RELEASE.2025-09-07T16-13-09Z and RELEASE.2025-04-22T22-12-26Z could not be verified: Docker Hub returned denied/unauthorized; quay.io/minio/minio returned no such manifest for both. Need an accessible approved pinned MinIO image or revised image build strategy before continuing. No Compose/configuration/worker implementation applied. Redis 7.4.7-alpine manifest was confirmed. FFmpeg candidate in the current Debian bookworm container is 7:5.1.9-0+deb12u1; not installed.
  - Existing docs/tasks/backend-test-validation-follow-up.md records migration/lint failures and test database isolation concerns. No fixes included in this SI; future test execution must set both DB_NAME and DB_DATABASE to streamtube_test.
  - 2026-11-26 resume: user explicitly approved MinIO AIStor Free. Downloaded official quay.io/minio/aistor/minio image, verified RELEASE.2026-09-19T17-05-25Z / commit cea38c7e83d1ebafea7b9b5d1be53878deaa9772, fixed digest sha256:107cf2014a9583c74c11e3cdbd6903d89c2244355886b89ce532f4ecae9c23f3 in Compose. This resolves the earlier Community-image blocker. Recorded approved distribution in TD-01 Revisions.
  - Implemented Redis AOF/noeviction, persistent storage/queue/temp volumes, healthchecks and restart policy, AIStor license secret, typed registerAs/Joi configuration for storage/queue/processing, standalone Nest worker and dedicated non-root image with FFmpeg/ffprobe 5.1.9-0+deb12u1 and H.264/AAC encoders. Added setup and resource measurement criteria in nestjs-project/docs/video-infrastructure.md. No video consumer or multipart adapter implemented ahead of their SIs.
  - Context7 resolve succeeded on resume, but two documentation fetches returned TypeError: fetch failed. Consulted official Nest standalone/configuration/queue documentation and verified signatures against the installed Nest/BullMQ types. Initial TypeScript check found that BullMQ IRedisClient has no ping(); replaced it with public queue.getJobCounts(). Subsequent TypeScript, focused ESLint/Prettier, application build and final image build passed.
  - Redis returned PONG and resolved as redis from nestjs-api. A dedicated streamtube:si03:readiness-probe key survived SAVE/restart; removed it afterward. Confirmed appendonly=yes and maxmemory-policy=noeviction. No PostgreSQL mutations or tests run during this resume.
  - Ran final image with docker compose run --no-deps in temporary streamtube-worker-si03-check solely to verify queue/bootstrap before storage licensing. Worker became healthy, queried Redis, logged FFmpeg/ffprobe 5.1.9 and libx264/AAC; readiness marker passed. Docker inspection confirmed 2 CPUs, 2147483648-byte memory limit and no published ports. Stopped/removed only this temporary container afterward; volumes preserved. Standard worker startup remains gated on healthy MinIO and Redis. Existing API process was already running; GET / returned Hello World! without launching a new server.
  - RESOLVED ON NEXT RESUME: .secrets/minio.license was absent. The folder is prepared and ignored by Git/build context. User was asked to obtain AIStor Free license from https://www.min.io/pricing or supply an existing local file path. MinIO readiness, object persistence across restart and full Compose startup remain unverified; SI-03.1 stays pending and SI-03.1.1 has not started.
  - 2026-11-26 completion: user supplied .secrets/minio.license; checked existence/size without reading or printing contents, and confirmed Git ignore. docker compose up -d minio redis video-worker succeeded with the real license mounted as a secret. MinIO readiness returned HTTP 200, PostgreSQL pg_isready accepted connections, Redis returned PONG, and internal DNS resolved minio/redis from nestjs-api. All infrastructure services and the standard worker were running and healthy; existing API GET / returned Hello World! without starting a new process.
  - Created an isolated randomly named bucket/object through AWS SDK against the local minio service, verified exact object contents, restarted MinIO, waited for healthy status, and verified the same contents again. Removed both temporary object and bucket. This proves basic authenticated S3 availability and volume persistence; multipart/checksum/CORS/Range compatibility remains exclusively SI-03.1.1.
  - Standard Compose video-worker logged FFmpeg/ffprobe 5.1.9-0+deb12u1 with libx264/AAC and successfully queried Redis. Health became healthy; inspection confirmed 2 CPUs, 2147483648 bytes of memory and no published ports. Previous static/build checks remain valid because this resume changed only licensing/runtime state and progress. SI-03.1 is completed; stopped before reading or implementing SI-03.1.1 in default mode.

### SI-03.1.1 — Implementar storage e comprovar integridade multipart
- **Status:** completed
- **Tests:** 13 passing across storage.integration-spec.ts, storage-delivery.integration-spec.ts and storage.module.spec.ts, executed by the test subagent inside nestjs-api with both DB_NAME and DB_DATABASE set to streamtube_test; no PostgreSQL connection or mutation. TypeScript, focused ESLint/Prettier, build and git diff --check passed. Existing API still returned HTTP 200 / Hello World. Full suites/full lint remain for phase-level final verification.
- **Observations:**
  - Implemented typed StoragePort, exported STORAGE token, StorageModule, AWS SDK adapter, controlled channel/video/category/generation keys, sanitized storage errors and short signed part/read/download authorizations. Internal and signing clients use their respective configured endpoints; no URL rewriting or sensitive logging. Adapter does not implement later upload/domain/outbox workflows.
  - Context7 returned SDK presigner documentation at 3.1153.0 and current S3 protocol documentation without an indexed 3.1153.0 version; cross-checked installed SDK types and actual MinIO responses. Fixed SHA256 / COMPOSITE only after real compatibility passed. Report, versions, formula, error semantics, deployment limitations and reproduction command are in nestjs-project/docs/storage-compatibility.md.
  - Proved two-part completion and exact bytes, checksum-enabled HEAD, ListParts pagination, repeated abort, corruption rejection for both part bytes and composite checksum with no accepted object, required signed headers, CORS/ETag/checksum exposure, private reads, signature/object/response-override tampering, real expiry, Range 206/416 and UTF-8 attachment disposition. CORS was exercised through HTTP headers without a browser; AWS S3 was not exercised. Tests create and clean only isolated random buckets.
  - First test run had 8 passing / 5 failing: default 5-second timeout for the 5 MiB transfer and provider-specific checksum/header/CORS expectations. One focused fix attempt raised that integration timeout to 30 seconds, mapped XAmzContentChecksumMismatch, and asserted the observed exact MinIO statuses/codes plus literal CORS wildcard for credential-free fetches. A separate isolated SDK probe confirmed missing header = 400 AccessDenied, modified header = 403 SignatureDoesNotMatch, composite mismatch = 400 XAmzContentChecksumMismatch. All 13 tests then passed; no skips or weakened integrity checks.
  - Created the configured local streamtube bucket and verified NoSuchBucketPolicy; no existing objects/policies were altered. Production bucket provisioning remains an operator responsibility. Default AIStor CORS permits the test origin; deployment should restrict origins when a frontend is introduced.
  - Updated this plan's checksum fields and signing/completion contracts as explicitly required by SI-03.1.1. Future DTO/OpenAPI and JIT test-spec authoring must consume these proven fields; no future SI implementation or test-spec content was read/changed. TaskCreate/TaskUpdate are unavailable; this persistent list remains the 16-SI tracking fallback. Stopped before SI-03.2 in default mode; no commit or push performed.

### SI-03.2 — Persistir vídeos, sessões e outbox
- **Status:** completed
- **Tests:** 25 passing across videos.service.spec.ts, videos.integration-spec.ts, upload-sessions.integration-spec.ts and video-modules.integration-spec.ts, twice via the test subagent inside nestjs-api with DB_NAME=streamtube_test and DB_DATABASE=streamtube_test. Fresh isolated test databases exercised migrations up/down, schema diff, constraints, bigint, real collision retry, concurrent reservations and shared transaction rollback. Full TypeScript, focused ESLint with Prettier, build and git diff --check passed. Restarted API compiled with zero errors, initialized the new domain modules and returned HTTP 200 / Hello World. Full suites/full lint remain for phase-level final verification.
- **Observations:**
  - 2026-11-28 resume: clean feature/phase-03-videos branch, infrastructure ready and dependencies present in nestjs-api. Existing 16-SI persistent list reused because TaskCreate/TaskUpdate are unavailable. All eight test specs passed the implement timestamp/existence preflight after the user-requested plan-test-specs pass; that pass preserved UPDATED scenario contents and warnings, so future JIT authoring must still consume the current plan's proven checksum contracts. No future SI implementation started.
  - Applied implement, testing-guide-nestjs-project, nestjs-best-practices and typeorm skills, subproject AGENTS.md and matching source/test/migration rules. Context7 supplied TypeORM transaction/locking documentation for the installed and locked 0.3.28 version. Pattern exploration and both focused test runs were delegated per implement; implementation stayed sequential on the main thread.
  - Added Video, UploadSession and ProcessingOutbox with explicit PostgreSQL types, reversible CLI-generated migration, named unique/check constraints, foreign keys and reconciliation/publication indexes. bigint is represented as decimal strings. User and Channel received inverse relations only; existing columns and creation logic were preserved. Domain modules own their repositories and entity writes, and export typed public services without circular module dependencies.
  - publicId uses nine cryptographic random bytes encoded as twelve base64url characters, database uniqueness and at most five attempts. Each insert attempt uses a nested TypeORM transaction/SAVEPOINT, so a collision does not poison an enclosing transaction. Initial names remove paths/control characters, produce nonempty titles of at most 255 characters, and preserve draft/uploading defaults. State changes compare generation and previous technical state without changing editorial status.
  - Owner-scoped transaction advisory locks serialize reservations even when the owner has no sessions. initiating/uploading/completing consume the two-session limit; owner/key uniqueness and fingerprint comparison preserve idempotency. Reservation and outbox APIs accept the caller's active EntityManager; no storage, queue or FFmpeg operation is introduced in this SI. ChannelOwnershipService resolves ownership within ChannelsModule; no video/upload service creates users or channels.
  - The initial migration generation against the development database exposed the already-recorded baseline drift and was discarded without applying its destructive diff. Regenerated against a dedicated temporary database containing only the two historical migrations; reviewed the result to confirm it creates only the three new tables. Integration fixtures create fresh streamtube_test_si032_<random hex> databases, apply all three migrations with synchronize=false, and drop only those databases afterward. Verified no generation/test databases remain. The development and historical shared-test schemas were not reset or repaired; the new migration has NOT been applied to development. Recovery remains the separate existing task docs/tasks/backend-test-validation-follow-up.md.
  - Extended the shared test datasource's explicit entity graph and cleanup order for the new inverse relations, and tightened its constructor types. New fixtures require both test database environment variables explicitly. No tests were skipped or weakened; both test runs passed. Initial focused lint findings were resolved through typed imports/providers, Unicode control-character sanitization, safe cleanup and formatting. Existing ChannelsService lint issues were left outside the diff by extracting the new ownership lookup into its own service.
  - The existing Windows bind-mount watcher retained stale User/Channel snapshots even after independent TypeScript and build succeeded. Restarted only the API process started in this session with transient TSC_WATCHFILE=DynamicPriorityPolling and TSC_WATCHDIRECTORY=DynamicPriorityPolling; no repository watch configuration changed. Fresh compilation reported zero errors and bootstrap/HTTP succeeded with the new modules. Infrastructure and worker remained running.
  - Created: src/channels/channel-ownership.service.ts; src/database/migrations/1795885891895-CreateVideoPersistence.ts; src/test/video-persistence-test.ts; src/videos/entities/video.entity.ts; src/videos/video.types.ts; src/videos/video.exceptions.ts; src/videos/videos.repository.ts; src/videos/videos.service.ts; src/videos/videos.module.ts; src/videos/videos.service.spec.ts; src/videos/videos.integration-spec.ts; src/videos/video-modules.integration-spec.ts; src/uploads/entities/upload-session.entity.ts; src/uploads/upload-session.types.ts; src/uploads/upload-session.exceptions.ts; src/uploads/upload-sessions.repository.ts; src/uploads/upload-sessions.service.ts; src/uploads/uploads.module.ts; src/uploads/upload-sessions.integration-spec.ts; src/processing-outbox/entities/processing-outbox.entity.ts; src/processing-outbox/processing-outbox.repository.ts; src/processing-outbox/processing-outbox.service.ts; src/processing-outbox/processing-outbox.module.ts. Paths are relative to nestjs-project/.
  - Updated: src/app.module.ts; src/channels/channels.module.ts; src/channels/entities/channel.entity.ts; src/users/entities/user.entity.ts; src/test/create-test-data-source.ts; this progress file. No commit or push performed. Stopped before SI-03.3 in default mode.

### SI-03.3 — Iniciar upload com rascunho idempotente
- **Status:** completed
- **Tests:** 18 focused SI tests passing (8 unit, 4 PostgreSQL/MinIO integration, 6 spec-derived E2E). After the user-authorized validation follow-up, full unit/integration passed all 197 tests across 33 suites; full E2E passed all 58 tests across 4 suites. Both runners exited naturally with code 0 and no open-handles warning. Full npm run lint passed without errors or warnings; TypeScript, build and git diff --check passed. API returned HTTP 200 after restart. Global validation blockers are resolved.
- **Observations:**
  - User requested commit/push of SI-03.2 before resuming implementation. Commit 5b1a398 (Add transactional persistence for video uploads) was pushed successfully to origin/feature/phase-03-videos; the working tree was clean before starting SI-03.3. New SI-03.3 changes have not been committed or pushed.
  - Implemented POST /videos/upload-sessions using the existing global JWT guard, current-user decorator, ValidationPipe and domain exception filter. Swagger documents request/header, 201/200 identity, error envelope, decimal limit and SHA256 / COMPOSITE; openapi.json includes only the new route and its schemas, preserving prior contracts. The Swagger plugin infers Number rather than integer, so sizeBytes explicitly documents integer/maximum while the service retains HTTP 413 for excess bytes.
  - StartUploadService orchestrates public VideosService methods and upload reservation within a shared transaction. Owner advisory lock protects empty owners and idempotent draft allocation; session row lock serializes multipart activation across API instances. Same key/payload reuses durable identity, changed payload conflicts, and rejected third reservations roll back their tentative draft.
  - Persist reservation before the external side effect. Storage failure leaves initiating state recoverable; interrupted activation retains the discoverable multipart, and retry adopts it by exact object key rather than creating another. Added paginated multipart discovery to StoragePort/S3StorageAdapter and a no-blind-retry initiation client. Recovery was verified with real MinIO and an injected failed PostgreSQL activation write; no external multipart was duplicated. This is request-driven recovery; scheduled reconciliation remains owned by SI-03.7.
  - Context7 checked NestJS controller passthrough (current docs supplied because version 11 is not indexed), AWS SDK 3.1153.0 multipart listing and TypeORM 0.3.28 transactional manager/row locks. Installed types and real tests confirmed compatibility. Used implement, testing-guide-nestjs-project, nestjs-best-practices and typeorm skills; convention discovery and test execution were delegated as implement requires. TaskCreate/TaskUpdate remain unavailable; this 16-SI progress list is the tracking fallback.
  - Tests use temporary migrated PostgreSQL databases and dedicated MinIO buckets. Both DB_NAME and DB_DATABASE explicitly select streamtube_test before provisioning. All generated temporary databases were removed; no development schema/data repair or migration was applied. API was restarted after build/watch output conflict; fresh compilation reported zero errors, new route registered, final GET / returned HTTP 200. Infrastructure containers remain healthy.
  - Created: src/uploads/start-upload.service.ts; src/uploads/start-upload.exceptions.ts; src/uploads/uploads.controller.ts; src/uploads/dto/start-upload.dto.ts; src/uploads/dto/upload-session-response.dto.ts; src/uploads/start-upload.service.spec.ts; src/uploads/start-upload.integration-spec.ts; test/videos-upload-sessions-create.e2e-spec.ts. Paths are relative to nestjs-project/.
  - Updated: src/uploads/upload-sessions.repository.ts; src/uploads/upload-sessions.service.ts; src/uploads/uploads.module.ts; src/videos/videos.service.ts; src/storage/storage.port.ts; src/storage/s3-storage.adapter.ts; src/test/video-persistence-test.ts; openapi.json; this progress file; docs/tasks/backend-test-validation-follow-up.md. New code's focused lint passes; unrelated historical lint was not changed.
  - Completion was initially blocked by global validation debt. The user explicitly approved the separate docs/tasks/backend-test-validation-follow-up.md task; its validation fixes are now complete. Jest loads a shared setup that selects both test database variables before app imports and uses one worker; helper/cleanup guards reject unsafe databases. Migration tests now use fresh isolated databases and verify all three migrations, complete rollback including enum removal, and reapply. Executed migration files and production AuthService logic were not changed.
  - The follow-up added src/test/test-database.setup.ts and src/test/test-database-safety.spec.ts; updated package.json, test/jest-e2e.json, backend AGENTS.md, the migration test, test datasource/Mailpit helpers, typed auth/channel/filter/config/user tests, and a typed PostgreSQL error predicate in ChannelsService. No lint rule was disabled, assertion weakened or test skipped. Focused follow-up validation passed 86 unit/integration tests, 45 auth E2E tests and 3 safety tests with external database variables deliberately set to development values; the safety-only file made no DB I/O and proved setup selected streamtube_test before imports.
  - Final verification confirmed no generated migration/video test databases remain and API HTTP 200. No backup candidates were found in the workspace; development data recovery remains a separate open item, and no development schema/data repair or migration was performed. The API watcher was restarted after build output removal. No new commit/push was performed; stopped before SI-03.3.1 under implement's default per-SI pause. TaskCreate/TaskUpdate are unavailable, so this progress file remains the persistent task-list fallback.

### SI-03.3.1 — Consultar sessão e partes para retomada
- **Status:** pending
- **Tests:** not run
- **Observations:** none

### SI-03.3.2 — Assinar e renovar autorizações de partes
- **Status:** pending
- **Tests:** not run
- **Observations:** none

### SI-03.3.3 — Abortar sessão sem apagar o rascunho
- **Status:** pending
- **Tests:** not run
- **Observations:** none

### SI-03.4 — Concluir upload e registrar intenção durável
- **Status:** pending
- **Tests:** not run
- **Observations:** none

### SI-03.4.1 — Publicar outbox com relay recuperável
- **Status:** pending
- **Tests:** not run
- **Observations:** none

### SI-03.5 — Inspecionar mídia e produzir artefatos privados
- **Status:** pending
- **Tests:** not run
- **Observations:** none

### SI-03.5.1 — Consumir jobs com idempotência e estado persistido
- **Status:** pending
- **Tests:** not run
- **Observations:** none

### SI-03.6 — Consultar estado técnico e preparar entrega autorizada
- **Status:** pending
- **Tests:** not run
- **Observations:** none

### SI-03.6.1 — Autorizar reprodução progressiva
- **Status:** pending
- **Tests:** not run
- **Observations:** none

### SI-03.6.2 — Autorizar download do original validado
- **Status:** pending
- **Tests:** not run
- **Observations:** none

### SI-03.7 — Reconciliar sessões e limpar recursos abandonados
- **Status:** pending
- **Tests:** not run
- **Observations:** none

### SI-03.8 — Validar 10GB e fechar documentação e DoD
- **Status:** pending
- **Tests:** not run
- **Observations:** none
