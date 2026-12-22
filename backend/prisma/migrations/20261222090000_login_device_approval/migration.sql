-- Sign-in from several computers and phones with the restaurant Owner's approval
-- (2026-12-22). Additive only: no existing row is changed except that Telegram
-- recipients allowed to see staff information also receive the new request event.

CREATE TYPE "LoginDeviceStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'REVOKED', 'EXPIRED');

ALTER TABLE "tenants"
  ADD COLUMN "loginApprovalTtlMinutes" INTEGER NOT NULL DEFAULT 30;
ALTER TABLE "tenants"
  ADD CONSTRAINT "tenants_login_approval_ttl_range" CHECK ("loginApprovalTtlMinutes" BETWEEN 5 AND 1440);

ALTER TABLE "sessions" ADD COLUMN "loginDeviceId" UUID;
CREATE INDEX "sessions_loginDeviceId_idx" ON "sessions"("loginDeviceId");

CREATE TABLE "login_devices" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "keyHash" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'BROWSER',
    "userAgent" TEXT,
    "firstIp" TEXT,
    "lastIp" TEXT,
    "status" "LoginDeviceStatus" NOT NULL DEFAULT 'PENDING',
    "requestNonce" UUID,
    "requestedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "requestCount" INTEGER NOT NULL DEFAULT 0,
    "decidedAt" TIMESTAMP(3),
    "decidedById" UUID,
    "approvedAt" TIMESTAMP(3),
    "approvedVia" TEXT,
    "lastUsedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "login_devices_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "login_devices_userId_keyHash_key" ON "login_devices"("userId", "keyHash");
CREATE INDEX "login_devices_tenantId_status_idx" ON "login_devices"("tenantId", "status");

ALTER TABLE "login_devices" ADD CONSTRAINT "login_devices_tenantId_userId_fkey"
  FOREIGN KEY ("tenantId", "userId") REFERENCES "users"("tenantId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Recipients who already see staff events (attendance) also get device requests.
UPDATE "notification_subscribers"
   SET "events" = array_append("events", 'device.approval')
 WHERE "staff" = true AND NOT ('device.approval' = ANY("events"));
