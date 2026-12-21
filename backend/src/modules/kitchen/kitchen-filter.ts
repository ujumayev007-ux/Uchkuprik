import type { Db, Tx } from '../../db.js';

const isFastFood = (name: string) =>
  name.toLocaleLowerCase('uz').replace(/[^a-z]/g, '') === 'fastfood';

/**
 * Menu variants the kitchen prepares. A restaurant with a «Fast Food» menu category
 * sends only that category (and its sub-categories) to the kitchen screens and kitchen
 * tickets; drinks, water and other categories stay with the cashier. Without such a
 * category every item goes to the kitchen, as before (null). Orders and totals are
 * never changed by this.
 */
export async function kitchenVariantIds(
  db: Db | Tx,
  tenantId: string,
): Promise<string[] | null> {
  const categories = await db.menuCategory.findMany({
    where: { tenantId },
    select: { id: true, parentId: true, name: true },
  });
  const chosen = new Set(
    categories.filter((c) => isFastFood(c.name)).map((c) => c.id),
  );
  if (chosen.size === 0) return null;
  for (let grew = true; grew;) {
    grew = false;
    for (const c of categories)
      if (c.parentId && chosen.has(c.parentId) && !chosen.has(c.id)) {
        chosen.add(c.id);
        grew = true;
      }
  }
  const variants = await db.productVariant.findMany({
    where: { product: { tenantId, categoryId: { in: [...chosen] } } },
    select: { id: true },
  });
  return variants.map((v) => v.id);
}

/**
 * Where each sold item is printed on a terminal's own printers: variants of a BAR
 * department go to the additional (bar) printer, variants of a CASHIER department are
 * printed on no kitchen ticket at all (only on the receipt). A product's own department
 * wins over its category's; a category without one inherits its parent's.
 */
export async function printRouteVariantIds(
  db: Db | Tx,
  tenantId: string,
): Promise<{ extra: string[]; none: string[] }> {
  const [stations, categories, variants] = await Promise.all([
    db.kitchenStation.findMany({
      where: { tenantId },
      select: { id: true, printType: true },
    }),
    db.menuCategory.findMany({
      where: { tenantId },
      select: { id: true, parentId: true, stationId: true },
    }),
    db.productVariant.findMany({
      where: { tenantId },
      select: {
        id: true,
        product: { select: { stationId: true, categoryId: true } },
      },
    }),
  ]);
  const typeOf = new Map(stations.map((s) => [s.id, s.printType]));
  const byId = new Map(categories.map((c) => [c.id, c]));
  const categoryStation = (id: string) => {
    const seen = new Set<string>();
    for (let c = byId.get(id); c && !seen.has(c.id); ) {
      seen.add(c.id);
      if (c.stationId) return c.stationId;
      c = c.parentId ? byId.get(c.parentId) : undefined;
    }
    return null;
  };
  const extra: string[] = [];
  const none: string[] = [];
  for (const variant of variants) {
    const station =
      variant.product.stationId ?? categoryStation(variant.product.categoryId);
    const type = station ? typeOf.get(station) : undefined;
    if (type === 'BAR') extra.push(variant.id);
    else if (type === 'CASHIER') none.push(variant.id);
  }
  return { extra, none };
}
