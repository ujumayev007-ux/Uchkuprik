import { columnsForWidth } from '../../printing/receipt-template.js';
import { kitchenTicket } from '../../printing/escpos.js';
import {
  ticketTemplateOf,
  ticketTemplateSchema,
} from '../../printing/template.js';
import { Router } from 'express';
import { z } from 'zod';
import type { Services } from '../../context.js';
import {
  AppError,
  errors,
  isUniqueViolation,
  parse,
} from '../../http/errors.js';
import { audit } from '../audit/audit.js';
import {
  cookieNames,
  getAuth,
  readCookie,
  requireAuth,
  requirePermission,
  type AuthContext,
} from '../auth/session.js';
import { sha256 } from '../../lib/crypto.js';
import { buildOrdering } from '../control/ordering.js';
import { unlinkedView } from '../control/view.js';
import { resolveBranch } from '../branches/access.js';
import {
  addEvent,
  assertTransition,
  businessDate,
  lockOrder,
  recalculate,
  syncKitchenStatus,
} from '../orders/engine.js';
import { kitchenVariantIds, printRouteVariantIds } from './kitchen-filter.js';
import { completeOrder } from '../orders/complete.js';
import { netPaid } from '../orders/engine.js';
import { readOrderWorkflow } from '../workflow/engine.js';

const stationInput = z.object({
  name: z.string().trim().min(1).max(60),
  sortOrder: z.number().int().min(0).max(10_000).default(0),
  isActive: z.boolean().default(true),
  // Printing rule of its tickets (Chop etish qoidalari); left out keeps the current one.
  // CASHIER: items of this department are printed only on the receipt (no ticket).
  printType: z.enum(['KITCHEN', 'KEBAB', 'BAR', 'CASHIER']).optional(),
});

const can = (
  auth: AuthContext,
  ...keys: Parameters<AuthContext['permissions']['has']>[0][]
) => keys.some((key) => auth.permissions.has(key));

export function kitchenRouter(services: Services) {
  const { db } = services;
  const router = Router();
  const now = () => services.now?.() ?? new Date();

  const notify = async (
    orderId: string,
    kitchen?: 'ACCEPTED' | 'REJECTED' | 'REOPENED',
  ) => {
    const order = await db.order.findUnique({ where: { id: orderId } });
    if (!order) return;
    await services.afterOrderChange?.(order.id);
    services.events?.publish({
      type: 'kitchen.changed',
      tenantId: order.tenantId,
      branchId: order.branchId,
      orderId,
    });
    services.events?.publish({
      type: 'order.changed',
      tenantId: order.tenantId,
      branchId: order.branchId,
      orderId,
      number: order.number,
      status: order.status,
      ...(kitchen ? { kitchen } : {}),
    });
  };

  // Which menu variants go to the kitchen (Kassa kitchen printer); null = all.
  router.get('/kitchen/filter', requireAuth(), async (_req, res) => {
    const auth = getAuth(res);
    res.json({ variantIds: await kitchenVariantIds(db, auth.tenantId) });
  });

  // Terminal printers: which variants the bar printer takes and which no ticket shows.
  router.get('/kitchen/print-routes', requireAuth(), async (_req, res) => {
    const auth = getAuth(res);
    res.json(await printRouteVariantIds(db, auth.tenantId));
  });

  router.get('/kitchen/stations', requireAuth(), async (_req, res) => {
    const auth = getAuth(res);
    if (!can(auth, 'kitchen.access', 'menu.view', 'menu.manage'))
      throw errors.forbidden();
    const stations = await db.kitchenStation.findMany({
      where: { tenantId: auth.tenantId },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });
    res.json({
      stations: stations.map(
        ({ id, name, sortOrder, isActive, ticketTemplate, printType }) => ({
          template: ticketTemplateOf(ticketTemplate),
          id,
          name,
          sortOrder,
          isActive,
          printType,
        }),
      ),
    });
  });

  router.post(
    '/kitchen/stations',
    requireAuth(),
    requirePermission('menu.manage'),
    async (req, res) => {
      const auth = getAuth(res);
      const input = parse(stationInput, req.body);
      try {
        const station = await db.$transaction(async (tx) => {
          const created = await tx.kitchenStation.create({
            data: {
              tenantId: auth.tenantId,
              name: input.name,
              sortOrder: input.sortOrder,
              isActive: input.isActive,
              ...(input.printType ? { printType: input.printType } : {}),
            },
          });
          await audit(tx, req, {
            tenantId: auth.tenantId,
            actorUserId: auth.userId,
            action: 'kitchen.station.create',
            entityType: 'kitchen_station',
            entityId: created.id,
          });
          return created;
        });
        res.status(201).json({ id: station.id });
      } catch (error) {
        if (isUniqueViolation(error)) throw errors.conflict();
        throw error;
      }
    },
  );

  // Department ticket layout and a test print to the department's printers.
  router.put(
    '/kitchen/stations/:id/template',
    requireAuth(),
    requirePermission('settings.manage'),
    async (req, res) => {
      const auth = getAuth(res);
      const id = parse(z.uuid(), req.params.id);
      const template = parse(ticketTemplateSchema, req.body);
      const station = await db.kitchenStation.findFirst({
        where: { id, tenantId: auth.tenantId },
      });
      if (!station) throw errors.notFound();
      await db.kitchenStation.update({
        where: { id },
        data: { ticketTemplate: template },
      });
      await audit(db, req, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'kitchen.template.update',
        entityType: 'kitchen_station',
        entityId: id,
      });
      res.json(template);
    },
  );

  router.post(
    '/kitchen/stations/:id/test-print',
    requireAuth(),
    requirePermission('settings.manage'),
    async (req, res) => {
      const auth = getAuth(res);
      const id = parse(z.uuid(), req.params.id);
      const station = await db.kitchenStation.findFirst({
        where: { id, tenantId: auth.tenantId },
        include: { printers: { where: { isActive: true, kind: 'KITCHEN' } } },
      });
      if (!station) throw errors.notFound();
      const layout = ticketTemplateOf(station.ticketTemplate);
      for (const printer of station.printers)
        await db.printJob.create({
          data: {
            tenantId: auth.tenantId,
            printerId: printer.id,
            kind: 'KITCHEN',
            purpose: 'TEST',
            payload: kitchenTicket({
              stationName: station.name,
              number: 123,
              typeLabel: 'Sinov',
              table: 'Stol 5',
              note: 'Sinov cheki',
              priority: 0,
              createdAt: now(),
              timezone: 'Asia/Tashkent',
              waiter: auth.displayName,
              columns: columnsForWidth(printer.paperWidth),
              template: layout,
              items: [
                {
                  quantity: 2,
                  name: 'Namuna taom',
                  modifiers: [],
                  note: 'Achchiq',
                },
              ],
            }),
          },
        });
      res.json({ printers: station.printers.length });
    },
  );

  router.patch(
    '/kitchen/stations/:id',
    requireAuth(),
    requirePermission('menu.manage'),
    async (req, res) => {
      const auth = getAuth(res);
      const id = parse(z.uuid(), req.params.id);
      const input = parse(stationInput, req.body);
      try {
        const result = await db.kitchenStation.updateMany({
          where: { id, tenantId: auth.tenantId },
          data: {
            name: input.name,
            sortOrder: input.sortOrder,
            isActive: input.isActive,
            ...(input.printType ? { printType: input.printType } : {}),
          },
        });
        if (result.count === 0) throw errors.notFound();
      } catch (error) {
        if (isUniqueViolation(error)) throw errors.conflict();
        throw error;
      }
      await audit(db, req, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'kitchen.station.update',
        entityType: 'kitchen_station',
        entityId: id,
      });
      res.json({ ok: true });
    },
  );

  // Kitchen display tickets. Kitchen staff never receive prices or costs.
  router.get(
    '/kitchen/tickets',
    requireAuth(),
    requirePermission('kitchen.access'),
    async (req, res) => {
      const auth = getAuth(res);
      const query = parse(
        z.object({
          branchId: z.uuid().optional(),
          stationId: z.uuid().optional(),
        }),
        req.query,
      );
      const branch = await resolveBranch(db, auth, query.branchId);
      const mode = auth.ordering.kitchen.mode;
      // "Barcha buyurtmalar": every active order, no category filter.
      const kitchenIds =
        mode === 'all' ? null : await kitchenVariantIds(db, auth.tenantId);
      // "Avtomatik": tickets are accepted by themselves (recorded in the history).
      if (mode === 'auto') {
        const waiting = await db.order.findMany({
          where: {
            tenantId: auth.tenantId,
            branchId: branch.id,
            status: { in: ['PLACED', 'PREPARING'] },
            kitchenAcceptedAt: null,
            kitchenRejectedAt: null,
          },
          select: { id: true },
          take: 200,
        });
        for (const { id } of waiting)
          await db.$transaction(async (tx) => {
            const updated = await tx.order.updateMany({
              where: { id, kitchenAcceptedAt: null, kitchenRejectedAt: null },
              data: { kitchenAcceptedAt: now() },
            });
            if (updated.count)
              await addEvent(
                tx,
                auth.tenantId,
                id,
                auth.userId,
                'kitchen_accept',
                {
                  auto: true,
                },
              );
          });
      }
      const orders = await db.order.findMany({
        where: {
          tenantId: auth.tenantId,
          branchId: branch.id,
          status: { in: ['PLACED', 'PREPARING', 'READY'] },
        },
        orderBy: [{ priority: 'desc' }, { placedAt: 'asc' }],
        take: 200,
        include: {
          table: { select: { name: true } },
          items: {
            where: {
              status: 'ACTIVE',
              // Items without a station appear on every screen.
              ...(query.stationId
                ? { OR: [{ stationId: query.stationId }, { stationId: null }] }
                : {}),
              // «Fast Food» only, when the menu has that category.
              ...(kitchenIds ? { variantId: { in: kitchenIds } } : {}),
            },
            orderBy: { createdAt: 'asc' },
          },
        },
      });
      // Waiter/source shown on each ticket (names only, no prices).
      const staff = await db.user.findMany({
        where: {
          tenantId: auth.tenantId,
          id: {
            in: orders
              .flatMap((order) => [
                order.createdById,
                order.kitchenAcceptedById,
                order.kitchenRejectedById,
              ])
              .filter((id): id is string => !!id),
          },
        },
        select: { id: true, displayName: true },
      });
      const nameOf = (id: string | null) =>
        staff.find((person) => person.id === id)?.displayName ?? null;
      res.json({
        serverTime: now(),
        tickets: orders
          .filter((order) => order.items.length > 0)
          .map((order) => ({
            orderId: order.id,
            number: order.number,
            type: order.type,
            status: order.status,
            priority: order.priority,
            channel: order.channel,
            waiter: nameOf(order.createdById),
            version: order.version,
            table: order.table?.name ?? null,
            note: order.note,
            placedAt: order.placedAt,
            kitchen: {
              acceptedAt: order.kitchenAcceptedAt,
              acceptedBy: nameOf(order.kitchenAcceptedById),
              rejectedAt: order.kitchenRejectedAt,
              rejectedBy: nameOf(order.kitchenRejectedById),
              rejectReason: order.kitchenRejectReason,
            },
            items: order.items.map((item) => ({
              id: item.id,
              productName: item.productName,
              variantName: item.variantName,
              modifiers: [
                ...(item.modifiers as { name: string }[]).map(
                  (modifier) => modifier.name,
                ),
                // Set contents are listed for the cook.
                ...(
                  item.components as { name: string; quantity: number }[]
                ).map((part) => `${part.quantity}× ${part.name}`),
              ],
              quantity: item.quantity,
              note: item.note,
              stationId: item.stationId,
              kitchenStatus: item.kitchenStatus,
              prepTimeMinutes: item.prepTimeMinutes,
              prepStartedAt: item.prepStartedAt,
              cancelRequested: item.cancelRequestedAt
                ? { reason: item.cancelRequestReason }
                : null,
              readyAt: item.readyAt,
            })),
          })),
      });
    },
  );

  /**
   * "Avtomatik" mode: an order that became ready is handed over («Berildi») through the
   * same completion as the cashier's button — only when fully paid, once (status check).
   */
  const autoServe = async (auth: AuthContext, orderId: string) => {
    if (auth.ordering.kitchen.mode !== 'auto') return false;
    return db.$transaction(async (tx) => {
      const order = await lockOrder(tx, auth.tenantId, orderId);
      if (order.status !== 'READY' || netPaid(order) < order.total)
        return false;
      await completeOrder(tx, order, auth.userId, now());
      return true;
    });
  };

  const setItems = async (
    auth: AuthContext,
    orderId: string,
    itemIds: string[] | null,
    stationId: string | undefined,
    status: 'QUEUED' | 'PREPARING' | 'READY',
  ) => {
    const result = await db.$transaction(async (tx) => {
      const order = await lockOrder(tx, auth.tenantId, orderId);
      await resolveBranch(tx, auth, order.branchId);
      if (!['PLACED', 'PREPARING', 'READY'].includes(order.status))
        throw new AppError(409, 'INVALID_TRANSITION', 'invalidTransition');
      // A ticket must be accepted by the kitchen first (and a refused one is not cooked).
      if (order.kitchenRejectedAt)
        throw new AppError(409, 'KITCHEN_REJECTED', 'kitchenRejected');
      if (status !== 'QUEUED' && !order.kitchenAcceptedAt) {
        if (auth.ordering.kitchen.mode !== 'auto')
          throw new AppError(409, 'ACCEPT_REQUIRED', 'kitchenAcceptRequired');
        await tx.order.update({
          where: { id: orderId },
          data: { kitchenAcceptedAt: now() },
        });
        await addEvent(
          tx,
          auth.tenantId,
          orderId,
          auth.userId,
          'kitchen_accept',
          {
            auto: true,
          },
        );
      }
      const at = now();
      const where = {
        orderId,
        status: 'ACTIVE' as const,
        kitchenStatus: { not: 'SERVED' as const },
        ...(itemIds ? { id: { in: itemIds } } : {}),
        ...(stationId ? { OR: [{ stationId }, { stationId: null }] } : {}),
      };
      // Dishes becoming ready now (each is announced to the waiter once).
      const becoming =
        status === 'READY'
          ? await tx.orderItem.findMany({
              where: {
                ...where,
                kitchenStatus: { notIn: ['READY', 'SERVED'] },
              },
              select: {
                id: true,
                productName: true,
                variantName: true,
                quantity: true,
              },
            })
          : [];
      const result = await tx.orderItem.updateMany({
        where,
        data: {
          kitchenStatus: status,
          ...(status === 'PREPARING'
            ? { prepStartedAt: at, readyAt: null }
            : {}),
          ...(status === 'READY' ? { readyAt: at } : {}),
          ...(status === 'QUEUED'
            ? { prepStartedAt: null, readyAt: null }
            : {}),
        },
      });
      if (result.count === 0) throw errors.notFound();
      // Items marked ready without being started get a start time for metrics.
      if (status === 'READY')
        await tx.orderItem.updateMany({
          where: { ...where, prepStartedAt: null },
          data: { prepStartedAt: at },
        });
      await addEvent(tx, auth.tenantId, orderId, auth.userId, 'kitchen', {
        status,
        items: itemIds ?? 'all',
        stationId: stationId ?? null,
      });
      await syncKitchenStatus(tx, orderId, at);
      const left = await tx.orderItem.count({
        where: {
          orderId,
          status: 'ACTIVE',
          kitchenStatus: { notIn: ['READY', 'SERVED'] },
        },
      });
      const table = order.tableId
        ? await tx.diningTable.findUnique({
            where: { id: order.tableId },
            select: { name: true },
          })
        : null;
      return {
        order,
        becoming,
        allReady: left === 0,
        table: table?.name ?? null,
      };
    });
    if (result.becoming.length)
      services.events?.publish({
        type: 'order.items_ready',
        tenantId: result.order.tenantId,
        branchId: result.order.branchId,
        orderId,
        number: result.order.number,
        table: result.table,
        waiterId: result.order.createdById,
        items: result.becoming.map((item) => ({
          id: item.id,
          name:
            item.variantName && item.variantName !== 'Standart'
              ? `${item.productName} (${item.variantName})`
              : item.productName,
          quantity: item.quantity,
        })),
        allReady: result.allReady,
      });
  };

  router.post(
    '/kitchen/items/:id/status',
    requireAuth(),
    requirePermission('kitchen.access'),
    async (req, res) => {
      const auth = getAuth(res);
      const id = parse(z.uuid(), req.params.id);
      const { status } = parse(
        z.object({ status: z.enum(['QUEUED', 'PREPARING', 'READY']) }),
        req.body,
      );
      const item = await db.orderItem.findFirst({
        where: { id, tenantId: auth.tenantId },
      });
      if (!item) throw errors.notFound();
      await setItems(auth, item.orderId, [id], undefined, status);
      await notify(item.orderId);
      res.json({ ok: true });
    },
  );

  // The cook confirms (or refuses) cancelling an item that is already being prepared.
  router.post(
    '/kitchen/items/:id/cancel-request',
    requireAuth(),
    requirePermission('kitchen.access'),
    async (req, res) => {
      const auth = getAuth(res);
      const id = parse(z.uuid(), req.params.id);
      const { accept } = parse(z.object({ accept: z.boolean() }), req.body);
      const item = await db.orderItem.findFirst({
        where: { id, tenantId: auth.tenantId },
      });
      if (!item) throw errors.notFound();
      await db.$transaction(async (tx) => {
        const order = await lockOrder(tx, auth.tenantId, item.orderId);
        await resolveBranch(tx, auth, order.branchId);
        const fresh = await tx.orderItem.findFirst({
          where: { id, status: 'ACTIVE', cancelRequestedAt: { not: null } },
        });
        if (!fresh)
          throw new AppError(409, 'INVALID_TRANSITION', 'invalidTransition');
        await tx.orderItem.update({
          where: { id },
          data: accept
            ? {
                status: 'CANCELLED',
                cancelReason: fresh.cancelRequestReason,
                cancelRequestedAt: null,
              }
            : {
                cancelRequestedAt: null,
                cancelRequestedById: null,
                cancelRequestReason: null,
              },
        });
        if (accept) {
          await recalculate(tx, item.orderId);
          await syncKitchenStatus(tx, item.orderId, now());
        } else
          await tx.order.update({
            where: { id: item.orderId },
            data: { version: { increment: 1 } },
          });
        await addEvent(
          tx,
          auth.tenantId,
          item.orderId,
          auth.userId,
          accept ? 'item_cancelled' : 'item_cancel_refused',
          { itemId: id, reason: fresh.cancelRequestReason, byKitchen: true },
        );
        await audit(tx, req, {
          tenantId: auth.tenantId,
          branchId: order.branchId,
          actorUserId: auth.userId,
          action: accept ? 'order.item.cancel' : 'order.item.cancel_refused',
          entityType: 'order',
          entityId: item.orderId,
          data: {
            itemId: id,
            reason: fresh.cancelRequestReason,
            requestedBy: fresh.cancelRequestedById,
            lineTotal: fresh.lineTotal,
          },
        });
      });
      await notify(item.orderId);
      res.json({ ok: true });
    },
  );

  // The cook confirms a new ticket ("Qabul qilish"). Pressed twice (or from two kitchen
  // screens at once) it is recorded once: the second press only reports who accepted.
  router.post(
    '/kitchen/orders/:id/accept',
    requireAuth(),
    requirePermission('kitchen.access'),
    async (req, res) => {
      const auth = getAuth(res);
      const id = parse(z.uuid(), req.params.id);
      const result = await db.$transaction(async (tx) => {
        const order = await lockOrder(tx, auth.tenantId, id);
        await resolveBranch(tx, auth, order.branchId);
        if (!['PLACED', 'PREPARING'].includes(order.status))
          throw new AppError(409, 'INVALID_TRANSITION', 'invalidTransition');
        if (order.kitchenRejectedAt)
          throw new AppError(409, 'KITCHEN_REJECTED', 'kitchenRejected');
        if (order.kitchenAcceptedAt) {
          const by = order.kitchenAcceptedById
            ? await tx.user.findFirst({
                where: { id: order.kitchenAcceptedById },
                select: { displayName: true },
              })
            : null;
          return { already: true, by: by?.displayName ?? null };
        }
        await tx.order.update({
          where: { id },
          data: {
            kitchenAcceptedAt: now(),
            kitchenAcceptedById: auth.userId,
          },
        });
        await addEvent(
          tx,
          auth.tenantId,
          id,
          auth.userId,
          'kitchen_accept',
          {},
        );
        return { already: false, by: auth.displayName };
      });
      if (!result.already) await notify(id, 'ACCEPTED');
      res.json({ ok: true, ...result });
    },
  );

  // The kitchen refuses a ticket (permission-controlled). The order is not lost: it stays
  // open, flagged for the cashier and waiter, until they resend or cancel it.
  router.post(
    '/kitchen/orders/:id/reject',
    requireAuth(),
    requirePermission('kitchen.reject'),
    async (req, res) => {
      const auth = getAuth(res);
      const id = parse(z.uuid(), req.params.id);
      const { reason } = parse(
        z.object({ reason: z.string().trim().min(2).max(200) }),
        req.body,
      );
      const result = await db.$transaction(async (tx) => {
        const order = await lockOrder(tx, auth.tenantId, id);
        await resolveBranch(tx, auth, order.branchId);
        if (!['PLACED', 'PREPARING'].includes(order.status))
          throw new AppError(409, 'INVALID_TRANSITION', 'invalidTransition');
        if (order.kitchenRejectedAt) return { already: true };
        await tx.order.update({
          where: { id },
          data: {
            kitchenRejectedAt: now(),
            kitchenRejectedById: auth.userId,
            kitchenRejectReason: reason,
          },
        });
        await addEvent(tx, auth.tenantId, id, auth.userId, 'kitchen_reject', {
          reason,
        });
        await audit(tx, req, {
          tenantId: auth.tenantId,
          branchId: order.branchId,
          actorUserId: auth.userId,
          action: 'kitchen.order.reject',
          entityType: 'order',
          entityId: id,
          data: { reason },
        });
        return { already: false };
      });
      if (!result.already) await notify(id, 'REJECTED');
      res.json({ ok: true, ...result });
    },
  );

  // Cashier / waiter sends a refused order to the kitchen again.
  router.post('/kitchen/orders/:id/reopen', requireAuth(), async (req, res) => {
    const auth = getAuth(res);
    if (!can(auth, 'orders.edit', 'kitchen.reject')) throw errors.forbidden();
    const id = parse(z.uuid(), req.params.id);
    await db.$transaction(async (tx) => {
      const order = await lockOrder(tx, auth.tenantId, id);
      await resolveBranch(tx, auth, order.branchId);
      if (!order.kitchenRejectedAt) return;
      await tx.order.update({
        where: { id },
        data: {
          kitchenRejectedAt: null,
          kitchenRejectedById: null,
          kitchenRejectReason: null,
          kitchenAcceptedAt: null,
          kitchenAcceptedById: null,
        },
      });
      await addEvent(tx, auth.tenantId, id, auth.userId, 'kitchen_reopen', {});
    });
    await notify(id, 'REOPENED');
    res.json({ ok: true });
  });

  // Bump a whole ticket (optionally one station's part of it).
  router.post(
    '/kitchen/orders/:id/bump',
    requireAuth(),
    requirePermission('kitchen.access'),
    async (req, res) => {
      const auth = getAuth(res);
      const id = parse(z.uuid(), req.params.id);
      const input = parse(
        z.object({
          status: z.enum(['PREPARING', 'READY']),
          stationId: z.uuid().optional(),
        }),
        req.body,
      );
      await setItems(auth, id, null, input.stationId, input.status);
      const served = input.status === 'READY' && (await autoServe(auth, id));
      await notify(id);
      res.json({ ok: true, ...(served ? { served: true } : {}) });
    },
  );

  // «Tayyor»: this waiter's dishes the kitchen finished and nobody picked up yet.
  // (Not under /orders/: that prefix is taken by /orders/:id.)
  router.get('/waiter/ready-items', requireAuth(), async (_req, res) => {
    const auth = getAuth(res);
    if (!can(auth, 'orders.create', 'orders.edit')) throw errors.forbidden();
    const branchId = auth.activeBranchId;
    const items = await db.orderItem.findMany({
      where: {
        tenantId: auth.tenantId,
        status: 'ACTIVE',
        kitchenStatus: 'READY',
        order: {
          createdById: auth.userId,
          ...(branchId ? { branchId } : {}),
          status: { in: ['PLACED', 'PREPARING', 'READY', 'SERVED'] },
        },
      },
      orderBy: { readyAt: 'asc' },
      take: 100,
      select: {
        id: true,
        productName: true,
        variantName: true,
        quantity: true,
        readyAt: true,
        order: {
          select: {
            id: true,
            number: true,
            table: { select: { name: true } },
          },
        },
      },
    });
    res.json({
      items: items.map((item) => ({
        id: item.id,
        orderId: item.order.id,
        number: item.order.number,
        table: item.order.table?.name ?? null,
        name:
          item.variantName && item.variantName !== 'Standart'
            ? `${item.productName} (${item.variantName})`
            : item.productName,
        quantity: item.quantity,
        readyAt: item.readyAt,
      })),
    });
  });

  // «Olib ketildi»: the waiter took ready dishes to the table (READY -> SERVED per
  // dish); when every dish is served the order becomes SERVED too.
  router.post(
    '/orders/:id/items/picked-up',
    requireAuth(),
    async (req, res) => {
      const auth = getAuth(res);
      if (!can(auth, 'orders.edit', 'orders.create', 'kitchen.access'))
        throw errors.forbidden();
      const id = parse(z.uuid(), req.params.id);
      const { itemIds } = parse(
        z.object({ itemIds: z.array(z.uuid()).min(1).max(100) }),
        req.body,
      );
      const changed = await db.$transaction(async (tx) => {
        const order = await lockOrder(tx, auth.tenantId, id);
        await resolveBranch(tx, auth, order.branchId);
        const result = await tx.orderItem.updateMany({
          where: {
            orderId: id,
            id: { in: itemIds },
            status: 'ACTIVE',
            kitchenStatus: 'READY',
          },
          data: { kitchenStatus: 'SERVED' },
        });
        // Pressed twice: nothing left to change, nothing recorded twice.
        if (result.count === 0) return 0;
        await addEvent(tx, auth.tenantId, id, auth.userId, 'picked_up', {
          items: itemIds,
        });
        const open = await tx.orderItem.count({
          where: {
            orderId: id,
            status: 'ACTIVE',
            kitchenStatus: { not: 'SERVED' },
          },
        });
        if (open === 0 && order.status === 'READY') {
          assertTransition(order.status, 'SERVED');
          await tx.order.update({
            where: { id },
            data: { status: 'SERVED', version: { increment: 1 } },
          });
          await addEvent(tx, auth.tenantId, id, auth.userId, 'status', {
            from: order.status,
            to: 'SERVED',
          });
        } else
          await tx.order.update({
            where: { id },
            data: { version: { increment: 1 } },
          });
        return result.count;
      });
      if (changed) await notify(id);
      res.json({ ok: true, changed });
    },
  );

  // Hand-over to the guest or table: READY -> SERVED.
  router.post('/orders/:id/serve', requireAuth(), async (req, res) => {
    const auth = getAuth(res);
    if (!can(auth, 'orders.edit', 'kitchen.access')) throw errors.forbidden();
    const id = parse(z.uuid(), req.params.id);
    await db.$transaction(async (tx) => {
      const order = await lockOrder(tx, auth.tenantId, id);
      await resolveBranch(tx, auth, order.branchId);
      assertTransition(order.status, 'SERVED');
      await tx.orderItem.updateMany({
        where: { orderId: id, status: 'ACTIVE' },
        data: { kitchenStatus: 'SERVED' },
      });
      await tx.order.update({
        where: { id },
        data: { status: 'SERVED', version: { increment: 1 } },
      });
      await addEvent(tx, auth.tenantId, id, auth.userId, 'status', {
        from: order.status,
        to: 'SERVED',
      });
    });
    await notify(id);
    res.json({ ok: true });
  });

  router.post(
    '/orders/:id/priority',
    requireAuth(),
    requirePermission('orders.edit'),
    async (req, res) => {
      const auth = getAuth(res);
      const id = parse(z.uuid(), req.params.id);
      const { priority } = parse(
        z.object({ priority: z.union([z.literal(0), z.literal(1)]) }),
        req.body,
      );
      await db.$transaction(async (tx) => {
        const order = await lockOrder(tx, auth.tenantId, id);
        await resolveBranch(tx, auth, order.branchId);
        await tx.order.update({
          where: { id },
          data: { priority, version: { increment: 1 } },
        });
        await addEvent(tx, auth.tenantId, id, auth.userId, 'priority', {
          priority,
        });
      });
      await notify(id);
      res.json({ ok: true });
    },
  );

  // Customer-facing queue screen: order numbers only.
  router.get('/queue', requireAuth(), async (req, res) => {
    const auth = getAuth(res);
    if (!can(auth, 'orders.view', 'kitchen.access', 'queue.view'))
      throw errors.forbidden();
    // SUPER_OWNER (or the restaurant Admin where delegated) can switch the TV off.
    if (!auth.ordering.tv.enabled)
      throw new AppError(403, 'FEATURE_DISABLED', 'featureDisabled');
    const { branchId } = parse(
      z.object({ branchId: z.uuid().optional() }),
      req.query,
    );
    const branch = await resolveBranch(db, auth, branchId);
    res.json(await queueOf(auth.tenantId, branch, auth.ordering.tv));
  });

  // Queue TV application: a registered, approved DISPLAY device shows the queue with no
  // staff sign-in (numbers and statuses only). LAN, licence and block rules still apply.
  router.get('/queue/display', async (req, res) => {
    const token = readCookie(req, cookieNames(services.secureCookies).device);
    const device = token
      ? await db.device.findUnique({
          where: { tokenHash: sha256(token) },
          include: { tenant: true, branch: true },
        })
      : null;
    if (device?.status === 'PENDING')
      throw new AppError(403, 'DEVICE_PENDING', 'devicePending');
    if (
      !device ||
      device.status !== 'ACTIVE' ||
      device.panel !== 'DISPLAY' ||
      device.tenant.status !== 'ACTIVE' ||
      !device.branch.isActive ||
      device.branch.deletedAt
    )
      throw new AppError(403, 'DEVICE_REQUIRED', 'deviceRequired');
    const view = services.controlView
      ? await services.controlView(device.tenantId)
      : unlinkedView();
    const tv = buildOrdering({
      policy: view.policy,
      adminSettings: view.adminSettings,
      adminParams: view.adminParams,
      roleKeys: ['display'],
      offline: view.mode === 'OFFLINE',
    }).tv;
    if (!tv.enabled)
      throw new AppError(403, 'FEATURE_DISABLED', 'featureDisabled');
    res.json(await queueOf(device.tenantId, device.branch, tv));
  });

  // Kassa «TV ekrani»: the cashier pauses or resumes the queue TVs of the branch. This
  // only switches the screens off further; the central tv.display switch still decides.
  router.get('/queue/tv', requireAuth(), async (req, res) => {
    const auth = getAuth(res);
    if (!can(auth, 'pos.access', 'settings.manage')) throw errors.forbidden();
    const { branchId } = parse(
      z.object({ branchId: z.uuid().optional() }),
      req.query,
    );
    const branch = await resolveBranch(db, auth, branchId);
    res.json({
      enabled: auth.ordering.tv.enabled,
      paused: branch.tvPaused,
      branch: { id: branch.id, name: branch.name },
    });
  });

  router.put('/queue/tv', requireAuth(), async (req, res) => {
    const auth = getAuth(res);
    if (!can(auth, 'pos.access', 'settings.manage')) throw errors.forbidden();
    if (!auth.ordering.tv.enabled)
      throw new AppError(403, 'FEATURE_DISABLED', 'featureDisabled');
    const input = parse(
      z.object({ paused: z.boolean(), branchId: z.uuid().optional() }),
      req.body,
    );
    await db.$transaction(async (tx) => {
      const branch = await resolveBranch(tx, auth, input.branchId);
      if (branch.tvPaused === input.paused) return;
      await tx.branch.update({
        where: { id: branch.id },
        data: { tvPaused: input.paused },
      });
      await audit(tx, req, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        branchId: branch.id,
        action: input.paused ? 'queue.tv.pause' : 'queue.tv.resume',
        entityType: 'branch',
        entityId: branch.id,
      });
    });
    res.json({ ok: true, paused: input.paused });
  });

  /** Today's open orders of a branch as the queue screen shows them. */
  async function queueOf(
    tenantId: string,
    branch: { id: string; name: string; timezone: string; tvPaused: boolean },
    display: AuthContext['ordering']['tv'],
  ) {
    const orders = await db.order.findMany({
      where: {
        tenantId,
        branchId: branch.id,
        businessDate: businessDate(now(), branch.timezone),
        status: { in: ['PLACED', 'PREPARING', 'READY'] },
        kitchenRejectedAt: null,
      },
      orderBy: [{ readyAt: 'desc' }, { placedAt: 'asc' }],
      select: {
        id: true,
        number: true,
        status: true,
        readyAt: true,
        workflow: true,
      },
    });
    // Zones whose workflow keeps their orders off the customers' TV.
    const shown = orders.filter(
      (order) => readOrderWorkflow(order.workflow)?.queueTv !== false,
    );
    return {
      branch: { name: branch.name },
      // Kassa switched the TVs off: they show a pause screen and keep polling.
      paused: branch.tvPaused,
      // Layout, visible statuses and voice settings chosen centrally.
      display,
      preparing: shown
        .filter((order) => order.status !== 'READY')
        .map((order) => order.number),
      ready: shown
        .filter((order) => order.status === 'READY')
        .map((order) => ({
          id: order.id,
          number: order.number,
          readyAt: order.readyAt,
        })),
    };
  }

  return router;
}
