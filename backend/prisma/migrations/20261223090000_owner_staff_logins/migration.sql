-- Owner → Qurilmalar: employees and sign-in attempts of each restaurant server, as
-- reported by its heartbeat (2026-12-23). Additive only: two new tables, no existing
-- row or column is changed. No password, PIN, hash or token is ever stored here.

CREATE TABLE "control_staff" (
    "id" UUID NOT NULL,
    "activationId" UUID NOT NULL,
    "localId" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "roles" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "hasPassword" BOOLEAN NOT NULL DEFAULT false,
    "hasPin" BOOLEAN NOT NULL DEFAULT false,
    "lastLoginAt" TIMESTAMP(3),
    "lastActiveAt" TIMESTAMP(3),
    "lastDevice" TEXT,
    "failedLogins" INTEGER NOT NULL DEFAULT 0,
    "failedPins" INTEGER NOT NULL DEFAULT 0,
    "lockedUntil" TIMESTAMP(3),
    "devices" JSONB,
    "removedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "control_staff_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "control_staff_activationId_localId_key" ON "control_staff"("activationId", "localId");

ALTER TABLE "control_staff" ADD CONSTRAINT "control_staff_activationId_fkey" FOREIGN KEY ("activationId") REFERENCES "control_activations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "control_login_events" (
    "id" UUID NOT NULL,
    "activationId" UUID NOT NULL,
    "uid" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "method" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "reason" TEXT,
    "username" TEXT,
    "device" TEXT,
    "ip" TEXT,
    "agent" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "control_login_events_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "control_login_events_activationId_uid_key" ON "control_login_events"("activationId", "uid");
CREATE INDEX "control_login_events_activationId_at_idx" ON "control_login_events"("activationId", "at");

ALTER TABLE "control_login_events" ADD CONSTRAINT "control_login_events_activationId_fkey" FOREIGN KEY ("activationId") REFERENCES "control_activations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
