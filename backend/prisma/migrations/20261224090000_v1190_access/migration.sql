-- 1.19.0 (2026-12-24): balance visible to the restaurant, two-stage sign-in approval,
-- Owner account management, remote access and update channel. Additive only: new
-- nullable columns and tables; no existing row is changed or removed.

-- Restaurant server: the balance from the centre's signed heartbeat answer.
ALTER TABLE "control_link" ADD COLUMN "billing" JSONB;
ALTER TABLE "control_link" ADD COLUMN "billingAsOf" TIMESTAMP(3);

-- Sign-in devices: blocked state, two-stage approval (Admin, then Owner), remote flag.
ALTER TYPE "LoginDeviceStatus" ADD VALUE IF NOT EXISTS 'BLOCKED';
ALTER TABLE "login_devices"
  ADD COLUMN "stage" TEXT,
  ADD COLUMN "adminApprovedAt" TIMESTAMP(3),
  ADD COLUMN "adminApprovedById" UUID,
  ADD COLUMN "remote" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "decisionReason" TEXT,
  ADD COLUMN "ownerNote" TEXT;
ALTER TABLE "login_devices"
  ADD CONSTRAINT "login_devices_stage" CHECK ("stage" IS NULL OR "stage" IN ('ADMIN', 'OWNER'));

-- Restaurant policy: when the Owner must approve after an Admin; remote access switch.
ALTER TABLE "tenants"
  ADD COLUMN "loginOwnerApproval" TEXT NOT NULL DEFAULT 'ALL',
  ADD COLUMN "loginOwnerRoleIds" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  ADD COLUMN "remoteAccess" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "tenants"
  ADD CONSTRAINT "tenants_login_owner_approval" CHECK ("loginOwnerApproval" IN ('ALL', 'ROLES', 'REMOTE_ONLY'));

-- Accounts switched off with a reason.
ALTER TABLE "users"
  ADD COLUMN "disabledReason" TEXT,
  ADD COLUMN "disabledAt" TIMESTAMP(3);

-- Central server: more facts about each employee (never a password or PIN).
ALTER TABLE "control_staff"
  ADD COLUMN "restaurant" TEXT,
  ADD COLUMN "disabledReason" TEXT,
  ADD COLUMN "mustChangePassword" BOOLEAN NOT NULL DEFAULT false;

-- The Owner's note about a restaurant computer.
ALTER TABLE "control_activations" ADD COLUMN "ownerNote" TEXT;

-- Remote access through the central address: off until the Owner allows it.
ALTER TABLE "control_activations"
  ADD COLUMN "remoteAllowed" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "remoteCode" TEXT;
CREATE UNIQUE INDEX "control_activations_remoteCode_key" ON "control_activations"("remoteCode");
