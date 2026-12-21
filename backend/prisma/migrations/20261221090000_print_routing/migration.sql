-- Printer routing per product: a product may name its own department (kitchen station),
-- overriding its category's. Additive only: existing products keep null and follow their
-- category exactly as before.

-- AlterTable
ALTER TABLE "products" ADD COLUMN     "stationId" UUID;
