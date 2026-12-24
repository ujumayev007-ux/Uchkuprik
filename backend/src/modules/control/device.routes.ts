import { createHash, randomUUID } from 'node:crypto';
import { activeMinutesSince } from '../devices/inactivity.js';
import { Router, type Request } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import type { Services } from '../../context.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { AppError, errors, parse } from '../../http/errors.js';
import { messages } from '../../messages.js';
import { compareVersions, timing } from './grant.js';
import { issueGrant, loadPolicy } from './issue.js';
import { activeWorkflow } from './workflow.routes.js';
import { opsForDevice } from './remote.routes.js';
import {
  canonicalJson,
  fingerprintOf,
  normalizeLicenseKey,
  signDocument,
  verifyValue,
} from './keys.js';
import { controlAudit } from './owner.js';
import { billingSnapshot } from './balance.js';
import { recordEvent } from './registry.js';
import { buildBundle } from '../branding/bundle.js';
import {
  receiveFromSpoke,
  ReplicationError,
  type ReplicatePayload,
} from '../replication/engine.js';
import { AD_PANELS } from '../branding/bundle.js';

const publicKeySchema = z.string().regex(/^[A-Za-z0-9_-]{40,200}$/);
const text = (max: number) => z.string().trim().min(1).max(max);

const envelope = z.object({
  activationId: z.uuid(),
  seq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  ts: z.number().int().positive(),
  payload: z.record(z.string(), z.unknown()),
  sig: z.string().min(40).max(200),
});

export const syncOperationTypes = [
  'daily_summary',
  'offline_event',
  'audit_event',
  'license_event',
  'ad_stats',
] as const;

const operationSchema = z.object({
  opId: z.string().regex(/^[A-Za-z0-9-]{8,64}$/),
  type: z.enum(syncOperationTypes),
  // Business key: the same key with different content is a conflict, not a duplicate.
  key: z.string().max(120).optional(),
  data: z.record(z.string(), z.unknown()),
});

const hashOf = (value: unknown) =>
  createHash('sha256').update(canonicalJson(value)).digest('hex');

/** Device-facing channel: activation, signed heartbeats and synchronisation. */
const offsiteTarget = z.object({
  name: z.string().max(100).nullable(),
  at: z.string().max(40).nullable(),
  ok: z.boolean().nullable(),
  error: z.string().max(200).nullable(),
});

export function deviceRouter(services: Services) {
  const { db } = services;
  const router = Router();
  const now = () => services.now?.() ?? new Date();
  const limiter = rateLimit({
    windowMs: 60_000,
    limit: Math.max(services.limits?.credentialsPerMinute ?? 20, 20),
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { code: 'RATE_LIMITED', message: messages.rateLimited },
  });
  const beatLimiter = rateLimit({
    windowMs: 60_000,
    limit: services.limits?.apiPerMinute ?? 120,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { code: 'RATE_LIMITED', message: messages.rateLimited },
  });

  router.post('/control/device/activate', limiter, async (req, res) => {
    const input = parse(
      z.object({
        licenseKey: z.string().trim().min(10).max(60),
        publicKey: publicKeySchema,
        deviceName: text(80),
        installId: text(60),
        // Identity of the local restaurant (tenant) the install belongs to.
        tenantKey: text(80).optional(),
        model: text(80).optional(),
        os: text(80).optional(),
        platform: z.enum(['DESKTOP', 'ANDROID']).default('DESKTOP'),
        appVersion: z
          .string()
          .regex(/^[A-Za-z0-9._-]{1,40}$/)
          .optional(),
        branchName: text(80).optional(),
        ts: z.number().int().positive(),
        proof: z.string().min(40).max(200),
      }),
      req.body,
    );
    const at = now();
    const { proof, ...signed } = input;
    // Proof of possession: the request is signed by the key being registered.
    if (
      !verifyValue(input.publicKey, { type: 'activate', ...signed }, proof) ||
      Math.abs(at.getTime() - input.ts) > timing.requestSkewMs
    ) {
      await controlAudit(db, req, {
        action: 'device.activate.bad_proof',
        outcome: 'DENIED',
        data: { installId: input.installId },
      });
      throw new AppError(
        403,
        'DEVICE_PROOF_INVALID',
        'controlSignatureInvalid',
      );
    }
    const normalized = normalizeLicenseKey(input.licenseKey);
    const license = normalized
      ? await db.controlLicense.findUnique({
          where: {
            keyHash: services.secrets.keyedHash('license-key', normalized),
          },
          include: { customer: true },
        })
      : null;
    if (
      !license ||
      license.status === 'REVOKED' ||
      license.customer.status === 'CLOSED' ||
      license.expiresAt <= at
    ) {
      await controlAudit(db, req, {
        customerId: license?.customerId ?? null,
        action: 'device.activate.rejected',
        outcome: 'DENIED',
        data: { installId: input.installId },
      });
      throw new AppError(400, 'LICENSE_KEY_INVALID', 'licenseKeyInvalid');
    }
    if (license.status === 'SUSPENDED' || license.customer.status !== 'ACTIVE')
      throw new AppError(403, 'DEVICE_BLOCKED', 'deviceBlocked');
    const fingerprint = fingerprintOf(input.publicKey);
    const result = await db.$transaction(async (tx) => {
      const existing = await tx.controlActivation.findUnique({
        where: { fingerprint },
      });
      if (existing && existing.licenseId !== license.id)
        throw new AppError(400, 'LICENSE_KEY_INVALID', 'licenseKeyInvalid');
      if (existing && existing.status === 'REPLACED')
        throw new AppError(403, 'DEVICE_BLOCKED', 'deviceBlocked');
      // Binding: the licence belongs to one local restaurant after first use.
      const customer = await tx.controlCustomer.findUniqueOrThrow({
        where: { id: license.customerId },
      });
      if (
        input.tenantKey &&
        customer.boundTenantKey &&
        customer.boundTenantKey !== input.tenantKey
      )
        throw new AppError(409, 'TENANT_MISMATCH', 'licenseInvalid');
      if (!existing) {
        const used = await tx.controlActivation.count({
          where: {
            licenseId: license.id,
            status: { in: ['ACTIVE', 'BLOCKED'] },
          },
        });
        if (used >= license.maxInstalls)
          throw new AppError(409, 'ACTIVATION_LIMIT', 'activationLimit');
      }
      if (input.tenantKey && !customer.boundTenantKey)
        await tx.controlCustomer.update({
          where: { id: customer.id },
          data: { boundTenantKey: input.tenantKey },
        });
      // A trial starts at the first server-authorised activation: from now until
      // now + trialHours, exactly (not until the end of a calendar day).
      let trialStarted = false;
      if (license.trialHours && !license.trialStartedAt) {
        const started = await tx.controlLicense.updateMany({
          where: { id: license.id, trialStartedAt: null },
          data: {
            trialStartedAt: at,
            expiresAt: new Date(at.getTime() + license.trialHours * 3_600_000),
          },
        });
        trialStarted = started.count === 1;
      }
      const data = {
        installId: input.installId,
        deviceName: input.deviceName,
        model: input.model ?? null,
        os: input.os ?? null,
        platform: input.platform,
        appVersion: input.appVersion ?? null,
        branchName: input.branchName ?? null,
        lastIp: req.ip ?? null,
      };
      const activation = existing
        ? await tx.controlActivation.update({
            where: { id: existing.id },
            data,
          })
        : await tx.controlActivation.create({
            data: {
              ...data,
              customerId: customer.id,
              licenseId: license.id,
              publicKey: input.publicKey,
              fingerprint,
            },
          });
      await controlAudit(tx, req, {
        customerId: customer.id,
        action: existing ? 'device.reactivate' : 'device.activate',
        entityType: 'device',
        entityId: activation.id,
        data: { deviceName: input.deviceName, installId: input.installId },
      });
      if (!existing)
        await recordEvent(tx, {
          type: 'device.activated',
          dedupeKey: `activated:${activation.id}`,
          customerId: customer.id,
          data: {
            deviceName: input.deviceName,
            platform: input.platform,
            appVersion: input.appVersion ?? null,
            customerName: customer.name,
          },
        });
      if (trialStarted)
        await recordEvent(tx, {
          type: 'trial.started',
          dedupeKey: `trial-started:${license.id}`,
          customerId: customer.id,
          data: {
            customerName: customer.name,
            hours: license.trialHours,
            endsAt: new Date(
              at.getTime() + license.trialHours! * 3_600_000,
            ).toISOString(),
          },
        });
      // The device holds its key now: the sealed copy is no longer needed.
      await tx.controlRegistration.updateMany({
        where: { licenseId: license.id, claimKeyEnc: { not: null } },
        data: { claimKeyEnc: null },
      });
      return { activation, customer };
    });
    // The licence as it is now (a trial that just started has its real end date).
    const current = await db.controlLicense.findUniqueOrThrow({
      where: { id: license.id },
    });
    const policy = await loadPolicy(db, license.customerId);
    const { document } = issueGrant(services, {
      customer: result.customer,
      license: current,
      activation: result.activation,
      policy,
      at,
    });
    res.status(201).json({
      activationId: result.activation.id,
      customerName: result.customer.name,
      grant: document,
      serverTime: at.toISOString(),
    });
  });

  /** Verifies the device signature, freshness and counter; returns the activation. */
  async function authenticateDevice(
    req: Request,
    type:
      | 'heartbeat'
      | 'sync'
      | 'media'
      | 'rekey'
      | 'op-result'
      | 'backup'
      | 'replicate',
  ) {
    const body = parse(envelope, req.body);
    const at = now();
    const activation = await db.controlActivation.findUnique({
      where: { id: body.activationId },
      include: { customer: true, license: true },
    });
    const valid =
      activation &&
      verifyValue(
        activation.publicKey,
        {
          type,
          activationId: body.activationId,
          seq: body.seq,
          ts: body.ts,
          payload: body.payload,
        },
        body.sig,
      ) &&
      Math.abs(at.getTime() - body.ts) <= timing.requestSkewMs;
    if (!activation || !valid) {
      await controlAudit(db, req, {
        customerId: activation?.customerId ?? null,
        action: 'device.bad_signature',
        outcome: 'DENIED',
        entityType: 'device',
        ...(activation ? { entityId: activation.id } : {}),
      });
      throw new AppError(
        403,
        'DEVICE_PROOF_INVALID',
        'controlSignatureInvalid',
      );
    }
    // Replay protection: the counter only moves forward (atomic compare-and-set).
    const advanced = await db.controlActivation.updateMany({
      where: { id: activation.id, lastSeq: { lt: BigInt(body.seq) } },
      data: { lastSeq: BigInt(body.seq) },
    });
    if (advanced.count === 0) {
      await controlAudit(db, req, {
        customerId: activation.customerId,
        action: 'device.replay',
        outcome: 'DENIED',
        entityType: 'device',
        entityId: activation.id,
      });
      throw new AppError(409, 'REPLAYED_REQUEST', 'conflict');
    }
    return { activation, body, at };
  }

  /** A key kept from the stored stats (reported only now and then). */
  const prior = (stats: unknown, key: string) =>
    stats && typeof stats === 'object' && key in stats
      ? { [key]: (stats as Record<string, unknown>)[key] }
      : {};

  const beatSchema = z.object({
    appVersion: z
      .string()
      .regex(/^[A-Za-z0-9._-]{1,40}$/)
      .optional(),
    currentUser: z.string().max(80).nullable().optional(),
    deviceName: text(80).optional(),
    // Windows computer name as it is now (updates by itself after a rename).
    hostname: text(80).optional(),
    // What the installed agent can do for the Owner.
    capabilities: z.array(z.string().max(40)).max(20).optional(),
    // The restaurant's own facts for checking a workflow before activation.
    facts: z
      .object({
        stations: z
          .array(z.object({ id: z.uuid(), name: z.string().max(80) }))
          .max(100)
          .default([]),
        printers: z
          .object({
            kitchen: z.number().int().min(0),
            receipt: z.number().int().min(0),
          })
          .optional(),
        staff: z
          .object({
            cashier: z.number().int().min(0),
            waiter: z.number().int().min(0),
            kitchen: z.number().int().min(0),
          })
          .optional(),
        tv: z.number().int().min(0).optional(),
        // Owner → Monitoring.
        printing: z
          .object({
            failed24h: z.number().int().min(0),
            unknown24h: z.number().int().min(0),
            pending: z.number().int().min(0),
          })
          .optional(),
        panels: z
          .object(
            Object.fromEntries(
              ['kitchen', 'tv', 'pos', 'waiter'].map((panel) => [
                panel,
                z
                  .object({
                    total: z.number().int().min(0),
                    online: z.number().int().min(0),
                  })
                  .optional(),
              ]),
            ),
          )
          .optional(),
        backup: z
          .object({
            lastAt: z.string().max(40).nullable(),
            ok: z.boolean().nullable(),
            lastName: z.string().max(100).nullable(),
            count: z.number().int().min(0),
            // Where the newest copy went off the computer (folder / central server).
            offsite: z
              .object({
                folder: offsiteTarget,
                central: offsiteTarget,
              })
              .optional(),
          })
          .optional(),
      })
      .optional(),
    // Outcome of the Owner's Windows-name request on the restaurant side.
    hostRename: z
      .object({
        id: z.uuid(),
        status: z.enum(['REQUESTED', 'REJECTED', 'DONE', 'FAILED']),
        message: z.string().max(200).nullable().optional(),
      })
      .optional(),
    model: text(80).nullable().optional(),
    os: text(80).nullable().optional(),
    ackCommands: z.array(z.string().max(64)).max(20).default([]),
    // Version of the branding bundle this install holds completely (media included).
    brandingVersion: z.string().max(40).optional(),
    branches: z
      .array(
        z.object({
          code: text(40),
          name: text(80),
          isActive: z.boolean().default(true),
        }),
      )
      .max(200)
      .default([]),
    terminals: z
      .array(
        z.object({
          localId: text(64),
          name: text(80),
          branchName: z.string().max(80).nullable().optional(),
          panel: z
            .enum(['CASHIER', 'KITCHEN', 'WAITER', 'OTHER'])
            .default('OTHER'),
          status: z.enum(['ACTIVE', 'REVOKED', 'PENDING']).default('ACTIVE'),
          appVersion: z.string().max(40).nullable().optional(),
          model: z.string().max(80).nullable().optional(),
          os: z.string().max(80).nullable().optional(),
          lastSeenAt: z.iso.datetime().nullable().optional(),
          lastIp: z.string().max(60).nullable().optional(),
          currentUser: z.string().max(80).nullable().optional(),
          blockedReason: z.string().max(40).nullable().optional(),
          activeMinutes: z.number().int().min(0).max(100_000_000).optional(),
        }),
      )
      .max(200)
      .default([]),
    stats: z
      .record(
        z.string(),
        z.union([z.number(), z.string(), z.boolean(), z.null()]),
      )
      .default({}),
    // Owner → Xodimlar va kirishlar (no password, PIN, hash or token ever).
    staff: z
      .array(
        z.object({
          localId: text(64),
          username: text(80),
          displayName: z.string().max(80),
          roles: z.array(z.string().max(60)).max(10).default([]),
          status: z.string().max(20),
          hasPassword: z.boolean(),
          hasPin: z.boolean(),
          lastLoginAt: z.iso.datetime().nullable(),
          lastActiveAt: z.iso.datetime().nullable(),
          lastDevice: z.string().max(80).nullable(),
          failedLogins: z.number().int().min(0).max(1_000_000),
          failedPins: z.number().int().min(0).max(1_000_000),
          lockedUntil: z.iso.datetime().nullable(),
          // 1.19.0 installs (older ones leave them out).
          restaurant: z.string().max(100).nullable().optional(),
          disabledReason: z.string().max(300).nullable().optional(),
          mustChangePassword: z.boolean().optional(),
          devices: z
            .array(
              z.object({
                id: z.string().max(64).optional(),
                name: z.string().max(80),
                kind: z.string().max(20),
                status: z.string().max(20),
                stage: z.string().max(10).nullable().optional(),
                remote: z.boolean().optional(),
                lastUsedAt: z.iso.datetime().nullable(),
                requestedAt: z.iso.datetime().nullable().optional(),
                lastIp: z.string().max(60).nullable().optional(),
              }),
            )
            .max(10)
            .default([]),
        }),
      )
      .max(300)
      .optional(),
    logins: z
      .array(
        z.object({
          uid: z.uuid(),
          at: z.iso.datetime(),
          method: z.string().max(40),
          outcome: z.string().max(20),
          reason: z.string().max(40).nullable(),
          username: z.string().max(80).nullable(),
          device: z.string().max(80).nullable(),
          ip: z.string().max(60).nullable(),
          agent: z.string().max(80).nullable(),
        }),
      )
      .max(200)
      .default([]),
    agreement: z
      .object({
        version: z.string().max(40),
        acceptedAt: z.iso.datetime(),
        acceptedBy: z.string().max(80).nullable(),
        customer: z.string().max(64).nullable(),
      })
      .optional(),
  });

  router.post('/control/device/heartbeat', beatLimiter, async (req, res) => {
    const { activation, body, at } = await authenticateDevice(req, 'heartbeat');
    const beat = parse(beatSchema, body.payload);
    const pending = Array.isArray(activation.pendingCommands)
      ? (activation.pendingCommands as { id: string }[])
      : [];
    const remaining = pending.filter(
      (command) => !beat.ackCommands.includes(command.id),
    );
    // The restaurant answered the Owner's Windows-name request.
    const request = activation.hostRename as {
      id?: string;
      status?: string;
    } | null;
    const renameOutcome =
      beat.hostRename &&
      request?.id === beat.hostRename.id &&
      request.status !== beat.hostRename.status
        ? {
            request,
            status: beat.hostRename.status,
            message: beat.hostRename.message ?? null,
          }
        : null;
    if (renameOutcome)
      await controlAudit(db, req, {
        customerId: activation.customerId,
        action: `device.hostname.rename_${renameOutcome.status.toLowerCase()}`,
        entityType: 'device',
        entityId: activation.id,
        data: { message: renameOutcome.message },
      });
    if (
      beat.hostname &&
      activation.hostname &&
      beat.hostname !== activation.hostname
    )
      await controlAudit(db, req, {
        customerId: activation.customerId,
        action: 'device.hostname.changed',
        entityType: 'device',
        entityId: activation.id,
        data: { from: activation.hostname, to: beat.hostname },
      });
    const updated = await db.$transaction(async (tx) => {
      const row = await tx.controlActivation.update({
        where: { id: activation.id },
        data: {
          lastHeartbeatAt: at,
          activeMinutes: {
            increment: activeMinutesSince(activation.lastHeartbeatAt, at),
          },
          lastIp: req.ip ?? null,
          appVersion: beat.appVersion ?? activation.appVersion,
          currentUser: beat.currentUser ?? null,
          deviceName: beat.deviceName ?? activation.deviceName,
          hostname: beat.hostname ?? activation.hostname,
          capabilities: beat.capabilities ?? activation.capabilities,
          ...(renameOutcome
            ? {
                hostRename: {
                  ...renameOutcome.request,
                  status: renameOutcome.status,
                  message: renameOutcome.message,
                  answeredAt: at.toISOString(),
                } as Prisma.InputJsonValue,
              }
            : {}),
          model: beat.model ?? activation.model,
          os: beat.os ?? activation.os,
          branchName: beat.branches[0]?.name ?? activation.branchName,
          stats: {
            ...(beat.stats as object),
            ...(beat.facts ? { facts: beat.facts } : {}),
            // The customer agreement as accepted on the restaurant server.
            ...(beat.agreement
              ? { agreement: beat.agreement }
              : beat.staff
                ? {}
                : prior(activation.stats, 'agreement')),
          } as Prisma.InputJsonValue,
          pendingCommands: remaining as unknown as Prisma.InputJsonValue,
        },
      });
      for (const branch of beat.branches)
        await tx.controlBranch.upsert({
          where: {
            customerId_code: {
              customerId: activation.customerId,
              code: branch.code,
            },
          },
          create: { customerId: activation.customerId, ...branch },
          update: {
            name: branch.name,
            isActive: branch.isActive,
            lastReportedAt: at,
          },
        });
      for (const terminal of beat.terminals) {
        const data = {
          name: terminal.name,
          branchName: terminal.branchName ?? null,
          panel: terminal.panel,
          status: terminal.status,
          appVersion: terminal.appVersion ?? null,
          model: terminal.model ?? null,
          os: terminal.os ?? null,
          lastSeenAt: terminal.lastSeenAt
            ? new Date(terminal.lastSeenAt)
            : null,
          lastIp: terminal.lastIp ?? null,
          currentUser: terminal.currentUser ?? null,
          blockedReason: terminal.blockedReason ?? null,
          ...(terminal.activeMinutes !== undefined
            ? { activeMinutes: terminal.activeMinutes }
            : {}),
        };
        await tx.controlTerminal.upsert({
          where: {
            activationId_localId: {
              activationId: activation.id,
              localId: terminal.localId,
            },
          },
          create: {
            activationId: activation.id,
            localId: terminal.localId,
            ...data,
          },
          update: data,
        });
      }
      if (beat.staff) {
        const seen = beat.staff.map((person) => person.localId);
        for (const person of beat.staff) {
          const data = {
            username: person.username,
            displayName: person.displayName,
            roles: person.roles,
            status: person.status,
            hasPassword: person.hasPassword,
            hasPin: person.hasPin,
            lastLoginAt: person.lastLoginAt
              ? new Date(person.lastLoginAt)
              : null,
            lastActiveAt: person.lastActiveAt
              ? new Date(person.lastActiveAt)
              : null,
            lastDevice: person.lastDevice,
            failedLogins: person.failedLogins,
            failedPins: person.failedPins,
            lockedUntil: person.lockedUntil
              ? new Date(person.lockedUntil)
              : null,
            devices: person.devices as Prisma.InputJsonValue,
            restaurant: person.restaurant ?? null,
            disabledReason: person.disabledReason ?? null,
            mustChangePassword: person.mustChangePassword ?? false,
            removedAt: null,
          };
          await tx.controlStaff.upsert({
            where: {
              activationId_localId: {
                activationId: activation.id,
                localId: person.localId,
              },
            },
            create: {
              activationId: activation.id,
              localId: person.localId,
              ...data,
            },
            update: data,
          });
        }
        // Deleted on the restaurant server: kept for the history, marked removed.
        await tx.controlStaff.updateMany({
          where: {
            activationId: activation.id,
            localId: { notIn: seen },
            removedAt: null,
          },
          data: { removedAt: at },
        });
      }
      if (beat.logins.length)
        await tx.controlLoginEvent.createMany({
          data: beat.logins.map((event) => ({
            activationId: activation.id,
            uid: event.uid,
            at: new Date(event.at),
            method: event.method,
            outcome: event.outcome,
            reason: event.reason,
            username: event.username,
            device: event.device,
            ip: event.ip,
            agent: event.agent,
          })),
          skipDuplicates: true,
        });
      // Sign-in history is kept for 90 days (the restaurant keeps its full audit log).
      if (beat.logins.length)
        await tx.controlLoginEvent.deleteMany({
          where: {
            activationId: activation.id,
            at: { lt: new Date(at.getTime() - 90 * 24 * 3_600_000) },
          },
        });
      return row;
    });
    const policy = await loadPolicy(db, activation.customerId);
    // Global minimum version from the newest fully rolled-out release.
    const releases = await db.controlRelease.findMany({
      where: {
        platform: activation.platform === 'ANDROID' ? 'APK' : 'EXE',
        stage: { in: ['STAGED', 'ALL'] },
      },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    const globalMin = releases
      .filter((release) => release.stage === 'ALL' && release.minVersion)
      .map((release) => release.minVersion!)
      .sort(compareVersions)
      .pop();
    if (
      globalMin &&
      (!policy.minAppVersion ||
        compareVersions(globalMin, policy.minAppVersion) > 0)
    ) {
      policy.minAppVersion = globalMin;
      policy.minVersionFrom ??= at.toISOString();
    }
    const current = updated.appVersion ?? '0.0.0';
    const candidate = releases
      .filter((release) => compareVersions(release.version, current) > 0)
      .sort((a, b) => compareVersions(b.version, a.version))
      .find((release) => {
        if (release.stage === 'ALL') return true;
        // Staged rollout: a stable bucket per installation and version.
        const bucket =
          Number.parseInt(
            createHash('sha256')
              .update(`${activation.id}:${release.version}`)
              .digest('hex')
              .slice(0, 6),
            16,
          ) % 100;
        return bucket < release.rolloutPercent;
      });
    // FastFood Terminal installer for this restaurant's terminals (1.19.0): the newest
    // released one that is not newer than the server itself (server first, then terminals).
    const terminalRelease =
      activation.platform === 'ANDROID'
        ? null
        : ((
            await db.controlRelease.findMany({
              where: { platform: 'TERMINAL', stage: { in: ['STAGED', 'ALL'] } },
              orderBy: { createdAt: 'desc' },
              take: 20,
            })
          )
            .filter(
              (release) =>
                compareVersions(release.version, current) <= 0 &&
                (release.stage === 'ALL' ||
                  Number.parseInt(
                    createHash('sha256')
                      .update(`${activation.id}:${release.version}`)
                      .digest('hex')
                      .slice(0, 6),
                    16,
                  ) %
                    100 <
                    release.rolloutPercent),
            )
            .sort((x, y) => compareVersions(y.version, x.version))[0] ?? null);
    const { document } = issueGrant(services, {
      customer: activation.customer,
      license: activation.license,
      activation: updated,
      policy,
      at,
    });
    const key = services.control?.signingKeyPem;
    if (!key) throw errors.forbidden();
    // Design and advertising for this restaurant; sent only when the install's copy differs.
    const bundle = await buildBundle(db, activation.customerId, at).catch(
      () => null,
    );
    const branding =
      bundle && bundle.v !== beat.brandingVersion ? bundle : null;
    if (bundle) {
      if (bundle.v === beat.brandingVersion)
        await db.adDelivery
          .updateMany({
            where: { activationId: activation.id, ackedAt: null },
            data: { ackedAt: at },
          })
          .catch(() => undefined);
      else
        for (const ad of bundle.ads)
          await db.adDelivery
            .upsert({
              where: {
                campaignId_activationId: {
                  campaignId: ad.id,
                  activationId: activation.id,
                },
              },
              create: {
                campaignId: ad.id,
                customerId: activation.customerId,
                activationId: activation.id,
                version: ad.version,
                sentAt: at,
              },
              update: { version: ad.version, sentAt: at, ackedAt: null },
            })
            .catch(() => undefined);
    }
    const response = signDocument(key, {
      t: 'beat',
      activationId: activation.id,
      seq: body.seq,
      serverTime: at.toISOString(),
      grant: document,
      commands: remaining,
      // The SUPER_OWNER's workflow (older installs ignore it and keep their behaviour).
      workflow: await activeWorkflow(db, activation.customerId),
      // Owner → Restoran boshqaruvi operations waiting for this restaurant.
      ops:
        activation.status === 'ACTIVE'
          ? await opsForDevice(db, activation.customerId, at)
          : [],
      // Server migration: the signed answer carries the new address of the centre.
      relocate: services.control?.relocateTo ?? null,
      branding,
      // The restaurant's balance and its latest entries (Admin → Obuna), 1.19.0.
      billing:
        activation.status === 'ACTIVE'
          ? await billingSnapshot(db, activation.customerId, at).catch(
              () => null,
            )
          : null,
      update: candidate
        ? {
            version: candidate.version,
            url: candidate.url,
            sha256: candidate.sha256,
            size: candidate.size,
            notes: candidate.notes,
            signature: candidate.signature,
            publishedAt: candidate.createdAt.toISOString(),
          }
        : null,
      // Remote access through the central address (Owner switch + business code).
      remote: {
        allowed: activation.remoteAllowed && !!activation.remoteCode,
        code: activation.remoteAllowed ? activation.remoteCode : null,
      },
      terminalUpdate: terminalRelease
        ? {
            version: terminalRelease.version,
            url: terminalRelease.url,
            sha256: terminalRelease.sha256,
            size: terminalRelease.size,
            notes: terminalRelease.notes,
            signature: terminalRelease.signature,
            publishedAt: terminalRelease.createdAt.toISOString(),
          }
        : null,
    });
    res.json({ response });
  });

  /**
   * "Device ID yangilash": only after the Owner asked for it (a reset_identity command
   * is waiting), the install proves the old key (envelope) and the new key (proof).
   * The old registration is replaced; the new one waits for the Owner's approval.
   */
  router.post('/control/device/rekey', beatLimiter, async (req, res) => {
    const { activation, body, at } = await authenticateDevice(req, 'rekey');
    const input = parse(
      z.object({
        publicKey: publicKeySchema,
        proof: z.string().min(40).max(200),
      }),
      body.payload,
    );
    const pending = Array.isArray(activation.pendingCommands)
      ? (activation.pendingCommands as { id: string; type?: string }[])
      : [];
    if (
      !pending.some((command) => command.type === 'reset_identity') ||
      (activation.status !== 'ACTIVE' && activation.status !== 'BLOCKED')
    )
      throw new AppError(409, 'REKEY_NOT_REQUESTED', 'conflict');
    if (
      !verifyValue(
        input.publicKey,
        {
          type: 'rekey',
          activationId: activation.id,
          publicKey: input.publicKey,
        },
        input.proof,
      )
    )
      throw new AppError(
        403,
        'DEVICE_PROOF_INVALID',
        'controlSignatureInvalid',
      );
    const fingerprint = fingerprintOf(input.publicKey);
    const created = await db.$transaction(async (tx) => {
      if (await tx.controlActivation.findUnique({ where: { fingerprint } }))
        throw new AppError(409, 'DEVICE_KEY_USED', 'conflict');
      await tx.controlActivation.update({
        where: { id: activation.id },
        data: { status: 'REPLACED', replacedAt: at, pendingCommands: [] },
      });
      const next = await tx.controlActivation.create({
        data: {
          customerId: activation.customerId,
          licenseId: activation.licenseId,
          installId: activation.installId,
          deviceName: activation.deviceName,
          displayName: activation.displayName,
          hostname: activation.hostname,
          model: activation.model,
          os: activation.os,
          platform: activation.platform,
          appVersion: activation.appVersion,
          branchName: activation.branchName,
          capabilities: activation.capabilities,
          publicKey: input.publicKey,
          fingerprint,
          status: 'PENDING',
          lastIp: req.ip ?? null,
        },
      });
      await controlAudit(tx, req, {
        customerId: activation.customerId,
        action: 'device.reset_id',
        entityType: 'device',
        entityId: next.id,
        data: { replaced: activation.id },
      });
      return next;
    });
    res.json({ activationId: created.id });
  });

  /** Result of an Owner operation, signed by the restaurant's device key. */
  router.post('/control/device/op-result', beatLimiter, async (req, res) => {
    const { activation, body, at } = await authenticateDevice(req, 'op-result');
    const input = parse(
      z.object({
        id: z.uuid(),
        ok: z.boolean(),
        result: z.unknown().optional(),
        error: z.string().max(100).nullable().optional(),
      }),
      body.payload,
    );
    const updated = await db.controlRemoteOp.updateMany({
      // Only this restaurant's own, unfinished operations.
      where: {
        id: input.id,
        customerId: activation.customerId,
        status: { in: ['QUEUED', 'SENT'] },
      },
      data: {
        status: input.ok ? 'DONE' : 'FAILED',
        ...(input.ok && input.result !== undefined && input.result !== null
          ? { result: input.result as Prisma.InputJsonValue }
          : {}),
        error: input.ok ? null : (input.error ?? 'FAILED'),
        doneAt: at,
      },
    });
    res.json({ ok: updated.count === 1 });
  });

  /**
   * Off-device backup copy from a restaurant computer: encrypted there with the
   * restaurant's own password (the centre cannot read it), sent in 1 MB chunks.
   * The newest KEEP complete copies per customer are kept.
   */
  router.post('/control/device/backup-chunk', beatLimiter, async (req, res) => {
    const { activation } = await authenticateDevice(req, 'backup');
    if (
      activation.status !== 'ACTIVE' ||
      activation.customer.status !== 'ACTIVE'
    )
      throw new AppError(403, 'DEVICE_BLOCKED', 'deviceBlocked');
    const input = parse(
      z.object({
        name: z.string().regex(/^fastfood-zaxira-[0-9A-Za-z-]{4,40}\.ffbk$/),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
        bytes: z
          .number()
          .int()
          .min(1)
          .max(60 * 1024 * 1024),
        total: z.number().int().min(1).max(64),
        index: z.number().int().min(0).max(63),
        data: z.string().max(1_500_000),
      }),
      (req.body as { payload?: unknown }).payload,
    );
    if (input.index >= input.total)
      throw errors.validation([{ path: 'index' }]);
    const KEEP = 2;
    const result = await db.$transaction(async (tx) => {
      let upload = await tx.controlBackupUpload.findUnique({
        where: {
          customerId_sha256: {
            customerId: activation.customerId,
            sha256: input.sha256,
          },
        },
      });
      // Already here (a repeated upload): nothing more to store.
      if (upload?.status === 'COMPLETE')
        return { complete: true, stored: false };
      upload ??= await tx.controlBackupUpload.create({
        data: {
          id: randomUUID(),
          customerId: activation.customerId,
          activationId: activation.id,
          name: input.name,
          sha256: input.sha256,
          bytes: input.bytes,
          chunks: input.total,
        },
      });
      if (upload.chunks !== input.total || upload.bytes !== input.bytes)
        throw errors.validation([{ path: 'total' }]);
      await tx.controlBackupChunk.upsert({
        where: { uploadId_index: { uploadId: upload.id, index: input.index } },
        create: {
          uploadId: upload.id,
          index: input.index,
          data: Buffer.from(input.data, 'base64'),
        },
        update: { data: Buffer.from(input.data, 'base64') },
      });
      const received = await tx.controlBackupChunk.count({
        where: { uploadId: upload.id },
      });
      if (received < upload.chunks) {
        await tx.controlBackupUpload.update({
          where: { id: upload.id },
          data: { received },
        });
        return { complete: false, stored: false };
      }
      // All parts are here: the whole file must match what the restaurant announced.
      const parts = await tx.controlBackupChunk.findMany({
        where: { uploadId: upload.id },
        orderBy: { index: 'asc' },
      });
      const whole = Buffer.concat(parts.map((part) => Buffer.from(part.data)));
      if (
        whole.length !== upload.bytes ||
        createHash('sha256').update(whole).digest('hex') !== upload.sha256
      ) {
        await tx.controlBackupUpload.delete({ where: { id: upload.id } });
        throw errors.validation([{ path: 'sha256' }]);
      }
      await tx.controlBackupUpload.update({
        where: { id: upload.id },
        data: { received, status: 'COMPLETE', completedAt: now() },
      });
      // Older copies (and unfinished ones older than a day) go.
      const complete = await tx.controlBackupUpload.findMany({
        where: { customerId: activation.customerId, status: 'COMPLETE' },
        orderBy: { completedAt: 'desc' },
        select: { id: true },
      });
      await tx.controlBackupUpload.deleteMany({
        where: {
          customerId: activation.customerId,
          OR: [
            { id: { in: complete.slice(KEEP).map((row) => row.id) } },
            {
              status: 'RECEIVING',
              createdAt: { lt: new Date(now().getTime() - 86_400_000) },
            },
          ],
        },
      });
      return { complete: true, stored: true };
    });
    if (result.stored)
      await controlAudit(db, req, {
        customerId: activation.customerId,
        action: 'device.backup_upload',
        outcome: 'SUCCESS',
        entityType: 'device',
        entityId: activation.id,
        data: { name: input.name, bytes: input.bytes },
      });
    res.json({ complete: result.complete });
  });

  /** One branding file for an install; the install verifies it against the signed bundle's sha256. */
  router.post('/control/device/media', beatLimiter, async (req, res) => {
    const { activation, body } = await authenticateDevice(req, 'media');
    const { id } = parse(z.object({ id: z.uuid() }), body.payload);
    if (
      activation.status !== 'ACTIVE' ||
      activation.license.status !== 'ACTIVE' ||
      activation.customer.status !== 'ACTIVE'
    )
      throw new AppError(403, 'DEVICE_BLOCKED', 'deviceBlocked');
    // Only files the restaurant's own bundle refers to are handed out.
    const bundle = await buildBundle(db, activation.customerId);
    if (!bundle.media.some((media) => media.id === id)) throw errors.notFound();
    const row = await db.brandingMedia.findUnique({ where: { id } });
    if (!row) throw errors.notFound();
    res.json({
      id,
      mime: row.mime,
      sha256: row.sha256,
      data: Buffer.from(row.data).toString('base64'),
    });
  });

  /** Display counters reported by an install: cumulative values, applied idempotently. */
  async function applyAdStats(customerId: string, data: unknown) {
    const parsed = z
      .object({
        campaignId: z.uuid(),
        day: z.string().regex(/^d{4}-d{2}-d{2}$/),
        panel: z.enum(AD_PANELS),
        shown: z.number().int().min(0).max(1_000_000),
        closed: z.number().int().min(0).max(1_000_000),
      })
      .safeParse(data);
    if (!parsed.success) return;
    const { campaignId, day, panel, shown, closed } = parsed.data;
    if (!(await db.adCampaign.findUnique({ where: { id: campaignId } })))
      return;
    const dayDate = new Date(`${day}T00:00:00.000Z`);
    const where = {
      campaignId_customerId_day_panel: {
        campaignId,
        customerId,
        day: dayDate,
        panel,
      },
    };
    const existing = await db.adStat.findUnique({ where });
    await db.adStat.upsert({
      where,
      create: { campaignId, customerId, day: dayDate, panel, shown, closed },
      update: {
        shown: Math.max(existing?.shown ?? 0, shown),
        closed: Math.max(existing?.closed ?? 0, closed),
      },
    });
  }

  router.post('/control/device/sync', beatLimiter, async (req, res) => {
    const { activation, body, at } = await authenticateDevice(req, 'sync');
    const { operations } = parse(
      z.object({ operations: z.array(operationSchema).min(1).max(50) }),
      body.payload,
    );
    if (
      activation.status !== 'ACTIVE' ||
      activation.license.status !== 'ACTIVE' ||
      activation.customer.status !== 'ACTIVE'
    )
      throw new AppError(403, 'DEVICE_BLOCKED', 'deviceBlocked');
    const results: { opId: string; status: string; message?: string }[] = [];
    for (const operation of operations) {
      const payloadHash = hashOf({
        type: operation.type,
        data: operation.data,
      });
      const existing = await db.controlSyncOp.findUnique({
        where: {
          customerId_opId: {
            customerId: activation.customerId,
            opId: operation.opId,
          },
        },
      });
      if (existing) {
        // Retried operations are acknowledged without being applied twice.
        if (existing.payloadHash === payloadHash)
          results.push({ opId: operation.opId, status: 'DUPLICATE' });
        else
          results.push({
            opId: operation.opId,
            status: 'CONFLICT',
            message: 'opId boshqa mazmun bilan qayta ishlatilgan',
          });
        continue;
      }
      let status: 'APPLIED' | 'CONFLICT' = 'APPLIED';
      let message: string | undefined;
      if (operation.key) {
        const sameKey = await db.controlSyncOp.findFirst({
          where: {
            customerId: activation.customerId,
            type: operation.type,
            status: 'APPLIED',
            payload: { path: ['key'], equals: operation.key },
          },
        });
        if (sameKey && sameKey.payloadHash !== payloadHash) {
          status = 'CONFLICT';
          message = 'Shu kalit uchun boshqa ma’lumot allaqachon qabul qilingan';
        } else if (sameKey) {
          await db.controlSyncOp.create({
            data: {
              customerId: activation.customerId,
              activationId: activation.id,
              opId: operation.opId,
              type: operation.type,
              payloadHash,
              payload: {
                key: operation.key,
                data: operation.data,
              } as Prisma.InputJsonValue,
              status: 'DUPLICATE',
              receivedAt: at,
            },
          });
          results.push({ opId: operation.opId, status: 'DUPLICATE' });
          continue;
        }
      }
      await db.controlSyncOp.create({
        data: {
          customerId: activation.customerId,
          activationId: activation.id,
          opId: operation.opId,
          type: operation.type,
          payloadHash,
          payload: {
            key: operation.key ?? null,
            data: operation.data,
          } as Prisma.InputJsonValue,
          status,
          ...(message ? { result: { message } } : {}),
          receivedAt: at,
        },
      });
      if (status === 'APPLIED' && operation.type === 'ad_stats')
        await applyAdStats(activation.customerId, operation.data).catch(
          () => undefined,
        );
      results.push({
        opId: operation.opId,
        status,
        ...(message ? { message } : {}),
      });
    }
    const key = services.control?.signingKeyPem;
    if (!key) throw errors.forbidden();
    res.json({
      response: signDocument(key, {
        t: 'sync',
        activationId: activation.id,
        seq: body.seq,
        serverTime: at.toISOString(),
        results,
      }),
    });
  });

  // Two-way replication of a restaurant between its Kassa server and this centre.
  const changeSchema = z.object({
    seq: z.number().int().positive(),
    tbl: z.string().regex(/^[a-z_]{1,63}$/),
    pk: z.record(z.string(), z.unknown()),
    op: z.enum(['I', 'U', 'D', 'S']),
    row: z.record(z.string(), z.unknown()).nullable(),
    delta: z.record(z.string(), z.number()).nullable(),
    changedAt: z.iso.datetime({ offset: true }),
    origin: z.string().max(40),
  });
  const replicateSchema = z.object({
    tenantId: z.uuid(),
    nodeId: z.string().max(40),
    pinKey: z
      .string()
      .regex(/^[A-Za-z0-9+/=]{40,60}$/)
      .optional(),
    changes: z.array(changeSchema).max(500),
    since: z.number().int().min(0),
  });
  router.post('/control/device/replicate', beatLimiter, async (req, res) => {
    const { activation, body, at } = await authenticateDevice(req, 'replicate');
    if (
      activation.status !== 'ACTIVE' ||
      activation.license.status !== 'ACTIVE' ||
      activation.customer.status !== 'ACTIVE'
    )
      throw new AppError(403, 'DEVICE_BLOCKED', 'deviceBlocked');
    const key = services.control?.signingKeyPem;
    if (!key) throw errors.forbidden();
    const payload = parse(replicateSchema, body.payload);
    let result;
    try {
      result = await receiveFromSpoke(
        db,
        services.secrets,
        activation.customerId,
        payload as ReplicatePayload,
      );
    } catch (error) {
      if (error instanceof ReplicationError)
        throw new AppError(409, error.code, 'conflict', {
          message: error.message,
        });
      throw error;
    }
    res.json({
      response: signDocument(key, {
        t: 'replicate',
        activationId: activation.id,
        seq: body.seq,
        serverTime: at.toISOString(),
        ...result,
      }),
    });
  });

  return router;
}
