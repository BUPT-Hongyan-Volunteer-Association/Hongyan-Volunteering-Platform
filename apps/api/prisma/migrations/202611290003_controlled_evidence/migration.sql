-- AlterTable
ALTER TABLE "incident" ADD COLUMN     "student_evidence_note" TEXT,
ADD COLUMN     "student_visible_file_ids" UUID[] DEFAULT ARRAY[]::UUID[];

-- CreateTable
CREATE TABLE "evidence_file" (
    "id" UUID NOT NULL,
    "purpose" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "content_type" TEXT NOT NULL,
    "contents" BYTEA NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "uploaded_by" UUID NOT NULL,
    "activity_id" UUID NOT NULL,
    "target_id" UUID,
    "source_file_id" UUID,
    "batch_id" UUID,
    "appeal_id" UUID,
    "incident_id" UUID,

    CONSTRAINT "evidence_file_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "evidence_file_batch_id_idx" ON "evidence_file"("batch_id");

-- CreateIndex
CREATE INDEX "evidence_file_appeal_id_idx" ON "evidence_file"("appeal_id");

-- CreateIndex
CREATE INDEX "evidence_file_incident_id_idx" ON "evidence_file"("incident_id");

-- AddForeignKey
ALTER TABLE "evidence_file" ADD CONSTRAINT "evidence_file_uploaded_by_fkey" FOREIGN KEY ("uploaded_by") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "evidence_file" ADD CONSTRAINT "evidence_file_activity_id_fkey" FOREIGN KEY ("activity_id") REFERENCES "activity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "evidence_file" ADD CONSTRAINT "evidence_file_source_file_id_fkey" FOREIGN KEY ("source_file_id") REFERENCES "evidence_file"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "evidence_file" ADD CONSTRAINT "evidence_file_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "hour_import_batch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "evidence_file" ADD CONSTRAINT "evidence_file_appeal_id_fkey" FOREIGN KEY ("appeal_id") REFERENCES "hour_appeal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "evidence_file" ADD CONSTRAINT "evidence_file_incident_id_fkey" FOREIGN KEY ("incident_id") REFERENCES "incident"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

