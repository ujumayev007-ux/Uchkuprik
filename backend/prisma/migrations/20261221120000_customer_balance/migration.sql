-- Owner panel: customer balance, monthly tariff with automatic deduction, warnings,
-- grace period and block (2026-12-21). Additive only: existing customers keep
-- billing switched off (tariffMonthly NULL) until the Owner sets a tariff.
ALTER TABLE "control_customers"
  ADD COLUMN "balance" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "tariffMonthly" INTEGER,
  ADD COLUMN "graceDays" INTEGER NOT NULL DEFAULT 3,
  ADD COLUMN "nextChargeAt" TIMESTAMP(3),
  ADD COLUMN "billingState" TEXT NOT NULL DEFAULT 'OFF',
  ADD COLUMN "billingWarning" TEXT,
  ADD COLUMN "billingBlockedAt" TIMESTAMP(3);

ALTER TABLE "control_customers"
  ADD CONSTRAINT "control_customers_balance_nonnegative" CHECK ("balance" >= 0),
  ADD CONSTRAINT "control_customers_tariff_positive" CHECK ("tariffMonthly" IS NULL OR "tariffMonthly" > 0),
  ADD CONSTRAINT "control_customers_grace_range" CHECK ("graceDays" BETWEEN 0 AND 60);

-- Every change of a balance: top-up, monthly charge or correction. Never edited.
CREATE TABLE "control_balance_entries" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "balanceAfter" INTEGER NOT NULL,
    "txId" TEXT NOT NULL,
    "method" TEXT,
    "reference" TEXT,
    "note" TEXT,
    "periodFrom" TIMESTAMP(3),
    "periodTo" TIMESTAMP(3),
    "createdById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "control_balance_entries_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "control_balance_entries_after_nonnegative" CHECK ("balanceAfter" >= 0)
);

CREATE UNIQUE INDEX "control_balance_entries_txId_key" ON "control_balance_entries"("txId");
CREATE INDEX "control_balance_entries_customerId_createdAt_idx" ON "control_balance_entries"("customerId", "createdAt");

ALTER TABLE "control_balance_entries" ADD CONSTRAINT "control_balance_entries_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "control_customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE OR REPLACE FUNCTION control_balance_entries_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'control_balance_entries is append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER control_balance_entries_append_only
  BEFORE UPDATE OR DELETE ON "control_balance_entries"
  FOR EACH ROW EXECUTE FUNCTION control_balance_entries_append_only();

-- Terminals idle for 7 days are blocked by the server (the Owner can unblock).
ALTER TABLE "control_terminals" ADD COLUMN "blockedReason" TEXT;
ALTER TABLE "control_activations" ADD COLUMN "activeMinutes" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "control_terminals" ADD COLUMN "activeMinutes" INTEGER NOT NULL DEFAULT 0;

-- Restaurant terminals: why one was switched off and how long it was used.
ALTER TABLE "devices" ADD COLUMN "disabledReason" TEXT;
ALTER TABLE "devices" ADD COLUMN "activeMinutes" INTEGER NOT NULL DEFAULT 0;
