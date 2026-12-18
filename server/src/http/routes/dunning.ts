/**
 * Dunning worklist, collection log and promise-to-pay routes.
 *
 * Reading is open to every member of the organization (viewers included);
 * recording or resolving a collection action requires `invoice.edit`, the same
 * permission that governs other invoice-level writes.
 */

import { Router } from 'express';
import { z } from 'zod';

import {
  collectionActionSchema,
  dunningPromisesQuerySchema,
  dunningQueueQuerySchema,
  idParamSchema,
  resolveCollectionActionSchema,
} from '@collectflow/shared';

import type { Services } from '../../container.js';
import { asyncHandler, requirePermission } from '../middleware.js';
import { validate } from '../validate.js';

const invoiceParams = z.object({
  organizationId: idParamSchema.shape.id,
  invoiceId: idParamSchema.shape.id,
});

const actionParams = z.object({
  organizationId: idParamSchema.shape.id,
  actionId: idParamSchema.shape.id,
});

export function dunningRouter(services: Services): Router {
  const router = Router({ mergeParams: true });

  router.get(
    '/queue',
    validate({ query: dunningQueueQuerySchema }),
    asyncHandler(async (req, res) => {
      res.json(
        await services.dunning.queue(
          req.organization!.id,
          req.organization!.timezone,
          req.query as unknown as {
            currency?: string;
            stage: 'all' | 'reminder' | 'follow_up' | 'firm' | 'escalation' | 'collections';
            promiseState: 'all' | 'open' | 'broken' | 'kept';
            limit: number;
          },
        ),
      );
    }),
  );

  router.get(
    '/promises',
    validate({ query: dunningPromisesQuerySchema }),
    asyncHandler(async (req, res) => {
      res.json(
        await services.dunning.promises(
          req.organization!.id,
          req.organization!.timezone,
          req.query as unknown as {
            state: 'open' | 'kept' | 'broken' | 'cancelled' | 'all';
            limit: number;
          },
        ),
      );
    }),
  );

  router.get(
    '/invoices/:invoiceId/actions',
    validate({ params: invoiceParams }),
    asyncHandler(async (req, res) => {
      res.json(
        await services.dunning.listActions(
          req.organization!.id,
          req.params.invoiceId as string,
          req.organization!.timezone,
        ),
      );
    }),
  );

  router.post(
    '/invoices/:invoiceId/actions',
    requirePermission('invoice.edit'),
    validate({ params: invoiceParams, body: collectionActionSchema }),
    asyncHandler(async (req, res) => {
      const action = await services.dunning.recordAction(
        req.organization!.id,
        req.principal!.user.id,
        req.params.invoiceId as string,
        req.body as {
          kind: 'reminder' | 'call' | 'email' | 'escalation' | 'promise' | 'note';
          note?: string | null;
          promiseAmountMinor?: number;
          promiseDate?: string;
        },
        {
          timezone: req.organization!.timezone,
          requestId: req.requestId,
          ipAddress: req.clientIp,
        },
      );
      res.status(201).json({ action });
    }),
  );

  router.patch(
    '/actions/:actionId',
    requirePermission('invoice.edit'),
    validate({ params: actionParams, body: resolveCollectionActionSchema }),
    asyncHandler(async (req, res) => {
      const action = await services.dunning.resolveAction(
        req.organization!.id,
        req.principal!.user.id,
        req.params.actionId as string,
        req.body as { resolution: 'kept' | 'broken' | 'cancelled'; note?: string | null },
        {
          timezone: req.organization!.timezone,
          requestId: req.requestId,
          ipAddress: req.clientIp,
        },
      );
      res.json({ action });
    }),
  );

  return router;
}
