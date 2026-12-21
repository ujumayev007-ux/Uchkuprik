-- Safe archive and temporary closing. Additive only: existing rows keep null (not
-- archived, not closed) and behave exactly as before.

-- Menu categories and stock items referenced by history are archived, never deleted.
ALTER TABLE "menu_categories" ADD COLUMN     "archivedAt" TIMESTAMP(3);
ALTER TABLE "stock_items" ADD COLUMN     "archivedAt" TIMESTAMP(3);

-- A table closed for a while (repair, reserved for an event): no new orders on it.
ALTER TABLE "dining_tables" ADD COLUMN     "closedAt" TIMESTAMP(3),
ADD COLUMN     "closedReason" TEXT;
