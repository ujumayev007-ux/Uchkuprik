-- 1.20.0: Z-report snapshots of closed shifts (immutable), their print log, the
-- shift close request key (retried closes), one-time sign-in completion. Additive only.

-- AlterTable
ALTER TABLE "cash_shifts" ADD COLUMN     "closeRequestKey" TEXT;

-- AlterTable
ALTER TABLE "login_devices" ADD COLUMN     "completedAt" TIMESTAMP(3),
ADD COLUMN     "completionHash" TEXT;

-- CreateTable
CREATE TABLE "z_reports" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "branchId" UUID NOT NULL,
    "shiftId" UUID NOT NULL,
    "number" INTEGER NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "data" JSONB NOT NULL,
    "reconstructed" BOOLEAN NOT NULL DEFAULT false,
    "createdById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "z_reports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "z_report_prints" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "reportId" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "error" TEXT,
    "printJobId" UUID,
    "actorUserId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "z_report_prints_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "z_reports_tenantId_branchId_createdAt_idx" ON "z_reports"("tenantId", "branchId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "z_reports_tenantId_shiftId_key" ON "z_reports"("tenantId", "shiftId");

-- CreateIndex
CREATE UNIQUE INDEX "z_reports_tenantId_id_key" ON "z_reports"("tenantId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "z_reports_branchId_number_key" ON "z_reports"("branchId", "number");

-- CreateIndex
CREATE INDEX "z_report_prints_reportId_createdAt_idx" ON "z_report_prints"("reportId", "createdAt");

-- AddForeignKey
ALTER TABLE "z_reports" ADD CONSTRAINT "z_reports_tenantId_shiftId_fkey" FOREIGN KEY ("tenantId", "shiftId") REFERENCES "cash_shifts"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "z_report_prints" ADD CONSTRAINT "z_report_prints_tenantId_reportId_fkey" FOREIGN KEY ("tenantId", "reportId") REFERENCES "z_reports"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- A saved Z-report and its print log never change (like payments and cash movements).
CREATE TRIGGER z_reports_immutable BEFORE UPDATE OR DELETE ON "z_reports" FOR EACH ROW EXECUTE FUNCTION reject_mutation();
CREATE TRIGGER z_report_prints_immutable BEFORE UPDATE OR DELETE ON "z_report_prints" FOR EACH ROW EXECUTE FUNCTION reject_mutation();
