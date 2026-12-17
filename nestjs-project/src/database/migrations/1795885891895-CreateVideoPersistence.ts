import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateVideoPersistence1795885891895 implements MigrationInterface {
  name = 'CreateVideoPersistence1795885891895';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "upload_sessions" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "video_id" uuid NOT NULL, "owner_id" uuid NOT NULL, "idempotency_key" character varying(128) NOT NULL, "request_fingerprint" text NOT NULL, "storage_upload_id" text, "object_key" text NOT NULL, "declared_size_bytes" bigint NOT NULL, "status" character varying NOT NULL DEFAULT 'initiating', "checksum_algorithm" text NOT NULL DEFAULT 'SHA256', "checksum_value" text, "expires_at" TIMESTAMP WITH TIME ZONE NOT NULL, "completed_at" TIMESTAMP WITH TIME ZONE, "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "UQ_upload_sessions_owner_key" UNIQUE ("owner_id", "idempotency_key"), CONSTRAINT "CHK_upload_sessions_key" CHECK (length("idempotency_key") > 0), CONSTRAINT "CHK_upload_sessions_checksum" CHECK ("checksum_algorithm" = 'SHA256'), CONSTRAINT "CHK_upload_sessions_status" CHECK ("status" IN ('initiating', 'uploading', 'completing', 'completed', 'aborted', 'expired', 'rejected')), CONSTRAINT "CHK_upload_sessions_size" CHECK ("declared_size_bytes" BETWEEN 1 AND 10000000000), CONSTRAINT "PK_4b6ca30b8bb2baa0de9c6bf8fea" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_upload_sessions_expiry" ON "upload_sessions" ("status", "expires_at") `,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_upload_sessions_owner_status" ON "upload_sessions" ("owner_id", "status") `,
    );
    await queryRunner.query(
      `CREATE TABLE "videos" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "public_id" character varying(12) NOT NULL, "channel_id" uuid NOT NULL, "title" character varying(255) NOT NULL, "editorial_status" character varying NOT NULL DEFAULT 'draft', "technical_status" character varying NOT NULL DEFAULT 'uploading', "original_filename" text NOT NULL, "original_object_key" text, "playback_object_key" text, "thumbnail_object_key" text, "size_bytes" bigint, "duration_seconds" double precision, "media_metadata" jsonb, "processing_error" jsonb, "processing_version" integer NOT NULL DEFAULT '1', "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "UQ_videos_public_id" UNIQUE ("public_id"), CONSTRAINT "CHK_videos_version" CHECK ("processing_version" >= 1), CONSTRAINT "CHK_videos_duration" CHECK ("duration_seconds" > 0 AND "duration_seconds" < 'Infinity'::float8), CONSTRAINT "CHK_videos_size" CHECK ("size_bytes" BETWEEN 1 AND 10000000000), CONSTRAINT "CHK_videos_technical_status" CHECK ("technical_status" IN ('uploading', 'processing', 'ready', 'error')), CONSTRAINT "CHK_videos_editorial_status" CHECK ("editorial_status" = 'draft'), CONSTRAINT "CHK_videos_title" CHECK (length(btrim("title")) > 0), CONSTRAINT "CHK_videos_public_id" CHECK ("public_id" ~ '^[A-Za-z0-9_-]{12}$'), CONSTRAINT "PK_e4c86c0cf95aff16e9fb8220f6b" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_videos_reconciliation" ON "videos" ("technical_status", "updated_at") `,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_videos_channel" ON "videos" ("channel_id") `,
    );
    await queryRunner.query(
      `CREATE TABLE "processing_outbox" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "video_id" uuid NOT NULL, "processing_version" integer NOT NULL, "event_type" character varying NOT NULL, "payload" jsonb NOT NULL, "available_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "lease_until" TIMESTAMP WITH TIME ZONE, "published_at" TIMESTAMP WITH TIME ZONE, "publish_attempts" integer NOT NULL DEFAULT '0', "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "UQ_processing_outbox_generation" UNIQUE ("video_id", "processing_version", "event_type"), CONSTRAINT "CHK_processing_outbox_event" CHECK ("event_type" = 'video.processing.requested'), CONSTRAINT "CHK_processing_outbox_attempts" CHECK ("publish_attempts" >= 0), CONSTRAINT "CHK_processing_outbox_version" CHECK ("processing_version" >= 1), CONSTRAINT "PK_f9ab2be164c45a66327da1e321c" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_processing_outbox_pending" ON "processing_outbox" ("available_at") WHERE "published_at" IS NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE "upload_sessions" ADD CONSTRAINT "FK_a0c9961c327fca4a5cfea37c5fb" FOREIGN KEY ("video_id") REFERENCES "videos"("id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "upload_sessions" ADD CONSTRAINT "FK_49ca4b1d07ccef03d92aa3e8533" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "videos" ADD CONSTRAINT "FK_023a8e4f3f1a34ff3d8ca04a4cc" FOREIGN KEY ("channel_id") REFERENCES "channels"("id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "processing_outbox" ADD CONSTRAINT "FK_273ec2ec92279809f36e91f31e0" FOREIGN KEY ("video_id") REFERENCES "videos"("id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "processing_outbox" DROP CONSTRAINT "FK_273ec2ec92279809f36e91f31e0"`,
    );
    await queryRunner.query(
      `ALTER TABLE "videos" DROP CONSTRAINT "FK_023a8e4f3f1a34ff3d8ca04a4cc"`,
    );
    await queryRunner.query(
      `ALTER TABLE "upload_sessions" DROP CONSTRAINT "FK_49ca4b1d07ccef03d92aa3e8533"`,
    );
    await queryRunner.query(
      `ALTER TABLE "upload_sessions" DROP CONSTRAINT "FK_a0c9961c327fca4a5cfea37c5fb"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_processing_outbox_pending"`,
    );
    await queryRunner.query(`DROP TABLE "processing_outbox"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_videos_channel"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_videos_reconciliation"`);
    await queryRunner.query(`DROP TABLE "videos"`);
    await queryRunner.query(
      `DROP INDEX "public"."IDX_upload_sessions_owner_status"`,
    );
    await queryRunner.query(`DROP INDEX "public"."IDX_upload_sessions_expiry"`);
    await queryRunner.query(`DROP TABLE "upload_sessions"`);
  }
}
