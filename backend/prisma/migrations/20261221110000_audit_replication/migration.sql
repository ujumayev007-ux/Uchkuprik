-- Audit records travel to the central server with the restaurant's other data: a global
-- id (uid) next to the per-server sequence, as stock_movements already have. Additive;
-- existing rows get their own uid.

-- AlterTable
ALTER TABLE "audit_logs" ADD COLUMN     "uid" UUID NOT NULL DEFAULT gen_random_uuid();

-- CreateIndex
CREATE UNIQUE INDEX "audit_logs_uid_key" ON "audit_logs"("uid");

-- Audit filters by module (action prefix), object type and branch.
CREATE INDEX "audit_logs_tenantId_entityType_createdAt_idx" ON "audit_logs"("tenantId", "entityType", "createdAt");
CREATE INDEX "audit_logs_tenantId_branchId_createdAt_idx" ON "audit_logs"("tenantId", "branchId", "createdAt");
