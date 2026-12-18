/**
 * Dunning and promise-to-pay tracking.
 *
 * The collection log is append-only. A promise to pay is one row in that log;
 * whether it is open, kept, broken or cancelled is DERIVED from the current
 * invoice balance and today's date (organization timezone), so the tracker can
 * never claim a promise was kept while money is still outstanding.
 *
 * Every amount is grouped per currency and never converted.
 */

import { and, desc, eq, inArray, sql } from 'drizzle-orm';

import {
  COLLECTION_ACTION_KIND_LABELS,
  DUNNING_STAGE_LABELS,
  daysBetweenIso,
  dunningStageFor,
  groupByCurrency,
  todayIso,
  type CollectionActionKind,
  type CollectionPromiseResolution,
  type CollectionPromiseState,
  type DunningStage,
} from '@collectflow/shared';

import type { AppDatabase } from '../db/client.js';
import { allocatedForInvoiceTable } from '../db/balance-sql.js';
import { collectionActions, customers, invoices } from '../db/schema.js';
import { notFound, unprocessable } from '../errors.js';
import type { AuditService } from './audit.service.js';

const OPEN_STATUSES = ['sent', 'partially_paid'];

export interface PromiseView {
  actionId: string;
  invoiceId: string;
  invoiceNumber: string;
  customerId: string;
  customerName: string;
  currency: string;
  promiseAmountMinor: number;
  promiseDate: string;
  balanceAtPromiseMinor: number;
  currentBalanceMinor: number;
  state: CollectionPromiseState;
  /** Negative once the promised date has passed. */
  daysUntilDue: number;
  resolutionNote: string | null;
  createdAt: string;
}

export interface CollectionActionView {
  id: string;
  invoiceId: string;
  kind: CollectionActionKind;
  kindLabel: string;
  note: string | null;
  promiseAmountMinor: number | null;
  promiseDate: string | null;
  balanceAtPromiseMinor: number | null;
  /** Null for actions that are not promises. */
  promiseState: CollectionPromiseState | null;
  resolution: CollectionPromiseResolution | null;
  resolutionNote: string | null;
  resolvedAt: string | null;
  createdAt: string;
}

export interface DunningQueueItem {
  invoiceId: string;
  invoiceNumber: string;
  customerId: string;
  customerName: string;
  customerEmail: string | null;
  currency: string;
  status: string;
  dueDate: string;
  daysOverdue: number;
  totalMinor: number;
  balanceMinor: number;
  stage: DunningStage;
  stageLabel: string;
  lastAction: {
    id: string;
    kind: CollectionActionKind;
    kindLabel: string;
    note: string | null;
    createdAt: string;
  } | null;
  /** The most recent still-open promise, if any. */
  openPromise: PromiseView | null;
  /** The most recent promise of any state, for context. */
  lastPromise: PromiseView | null;
  contactedDaysAgo: number | null;
}

export interface DunningQueue {
  asOf: string;
  summary: {
    overdueInvoiceCount: number;
    overdueByCurrency: Array<{ currency: string; amountMinor: number }>;
    promiseOpenCount: number;
    promiseBrokenCount: number;
    promiseDueThisWeekCount: number;
    uncontactedCount: number;
    oldestDueDate: string | null;
  };
  items: DunningQueueItem[];
  definitions: Record<string, string>;
}

export interface CollectionActionInput {
  kind: CollectionActionKind;
  note?: string | null;
  promiseAmountMinor?: number;
  promiseDate?: string;
}

type ActionRow = typeof collectionActions.$inferSelect;

export class DunningService {
  constructor(
    private readonly db: AppDatabase,
    private readonly audit: AuditService,
  ) {}

  /* ---------------------------------------------------------------------- */
  /* Reads                                                                  */
  /* ---------------------------------------------------------------------- */

  async queue(
    organizationId: string,
    timezone: string,
    query: {
      currency?: string;
      stage: 'all' | DunningStage;
      promiseState: 'all' | 'open' | 'broken' | 'kept';
      limit: number;
    },
  ): Promise<DunningQueue> {
    const today = todayIso(timezone);
    const balanceExpr = sql<number>`(${invoices.totalMinor} - coalesce(${allocatedForInvoiceTable(organizationId)}, 0))::bigint`;

    const invoiceRows = await this.db
      .select({
        invoiceId: invoices.id,
        invoiceNumber: invoices.invoiceNumber,
        customerId: customers.id,
        customerName: customers.name,
        customerEmail: customers.email,
        currency: invoices.currency,
        status: invoices.status,
        dueDate: invoices.dueDate,
        totalMinor: invoices.totalMinor,
        balance: balanceExpr,
      })
      .from(invoices)
      .innerJoin(customers, eq(customers.id, invoices.customerId))
      .where(
        and(
          eq(invoices.organizationId, organizationId),
          inArray(invoices.status, OPEN_STATUSES),
          sql`${invoices.dueDate} is not null and ${invoices.dueDate} < ${today}`,
        ),
      );

    const overdue = invoiceRows
      .map((row) => ({
        ...row,
        dueDate: toDate(row.dueDate!),
        balanceMinor: Number(row.balance),
      }))
      .filter((row) => row.balanceMinor > 0);

    const actionsByInvoice = await this.actionsForInvoices(
      organizationId,
      overdue.map((row) => row.invoiceId),
      today,
    );

    let items: DunningQueueItem[] = overdue.map((row) => {
      const actions = actionsByInvoice.get(row.invoiceId) ?? [];
      const promises = actions
        .map((action): PromiseView | null => {
          if (action.promiseState === null || !action.promiseDate) return null;
          return {
            actionId: action.id,
            invoiceId: row.invoiceId,
            invoiceNumber: row.invoiceNumber,
            customerId: row.customerId,
            customerName: row.customerName,
            currency: row.currency,
            promiseAmountMinor: action.promiseAmountMinor ?? 0,
            promiseDate: action.promiseDate,
            balanceAtPromiseMinor: action.balanceAtPromiseMinor ?? 0,
            currentBalanceMinor: row.balanceMinor,
            state: action.promiseState,
            daysUntilDue: daysBetweenIso(today, action.promiseDate),
            resolutionNote: action.resolutionNote,
            createdAt: action.createdAt,
          };
        })
        .filter((promise): promise is PromiseView => promise !== null);
      const openPromise = promises.find((promise) => promise.state === 'open') ?? null;
      const lastPromise = promises[0] ?? null;
      const last = actions[0];
      const daysOverdue = Math.max(0, daysBetweenIso(row.dueDate, today));
      const stage = dunningStageFor(daysOverdue);
      return {
        invoiceId: row.invoiceId,
        invoiceNumber: row.invoiceNumber,
        customerId: row.customerId,
        customerName: row.customerName,
        customerEmail: row.customerEmail,
        currency: row.currency,
        status: row.status,
        dueDate: row.dueDate,
        daysOverdue,
        totalMinor: Number(row.totalMinor),
        balanceMinor: row.balanceMinor,
        stage,
        stageLabel: DUNNING_STAGE_LABELS[stage],
        lastAction: last
          ? {
              id: last.id,
              kind: last.kind,
              kindLabel: last.kindLabel,
              note: last.note,
              createdAt: last.createdAt,
            }
          : null,
        openPromise,
        lastPromise,
        contactedDaysAgo: last
          ? Math.max(0, daysBetweenIso(last.createdAt.slice(0, 10), today))
          : null,
      };
    });

    if (query.currency) items = items.filter((item) => item.currency === query.currency);
    if (query.stage !== 'all') items = items.filter((item) => item.stage === query.stage);
    if (query.promiseState !== 'all') {
      items = items.filter((item) => item.lastPromise?.state === query.promiseState);
    }

    items.sort(
      (a, b) => b.daysOverdue - a.daysOverdue || b.balanceMinor - a.balanceMinor,
    );
    const limited = items.slice(0, query.limit);

    // Summary figures cover every overdue invoice, not only the filtered page.
    const allPromises = [...actionsByInvoice.values()]
      .flat()
      .filter((action) => action.promiseState !== null);
    const openPromises = allPromises.filter((action) => action.promiseState === 'open');
    const brokenPromises = allPromises.filter((action) => action.promiseState === 'broken');
    const dueThisWeek = openPromises.filter(
      (action) => action.promiseDate !== null && daysBetweenIso(today, action.promiseDate) <= 7,
    );

    return {
      asOf: today,
      summary: {
        overdueInvoiceCount: overdue.length,
        overdueByCurrency: groupByCurrency(
          overdue.map((row) => ({ currency: row.currency, amountMinor: row.balanceMinor })),
        ),
        promiseOpenCount: openPromises.length,
        promiseBrokenCount: brokenPromises.length,
        promiseDueThisWeekCount: dueThisWeek.length,
        uncontactedCount: items.filter((item) => !item.lastAction).length,
        oldestDueDate:
          overdue.length > 0
            ? overdue.map((row) => row.dueDate).sort((a, b) => (a < b ? -1 : 1))[0]!
            : null,
      },
      items: limited,
      definitions: {
        stage:
          'Derived from days past due: 1-6 reminder, 7-13 follow up, 14-29 firm reminder, 30-59 escalation, 60+ collections.',
        promiseState:
          'A promise is kept when the invoice balance has dropped by the promised amount (or reached zero), broken once its date passes unpaid, and cancelled only when someone closes it explicitly.',
        currencies:
          'Amounts are grouped per currency. CollectFlow stores no exchange rates, so currencies are never added together.',
      },
    };
  }

  async promises(
    organizationId: string,
    timezone: string,
    query: { state: 'open' | 'kept' | 'broken' | 'cancelled' | 'all'; limit: number },
  ): Promise<{ asOf: string; items: PromiseView[]; counts: Record<CollectionPromiseState, number> }> {
    const today = todayIso(timezone);
    const balanceExpr = sql<number>`(${invoices.totalMinor} - coalesce(${allocatedForInvoiceTable(organizationId)}, 0))::bigint`;

    const rows = await this.db
      .select({
        action: collectionActions,
        invoiceNumber: invoices.invoiceNumber,
        currency: invoices.currency,
        customerName: customers.name,
        balance: balanceExpr,
      })
      .from(collectionActions)
      .innerJoin(invoices, eq(invoices.id, collectionActions.invoiceId))
      .innerJoin(customers, eq(customers.id, collectionActions.customerId))
      .where(
        and(
          eq(collectionActions.organizationId, organizationId),
          eq(collectionActions.kind, 'promise'),
        ),
      )
      .orderBy(desc(collectionActions.createdAt));

    const items = rows
      .map((row) =>
        promiseView(row.action, {
          invoiceNumber: row.invoiceNumber,
          currency: row.currency,
          customerName: row.customerName,
          balance: Number(row.balance),
          today,
        }),
      )
      .filter((promise) => query.state === 'all' || promise.state === query.state)
      .slice(0, query.limit);

    const counts: Record<CollectionPromiseState, number> = { open: 0, kept: 0, broken: 0, cancelled: 0 };
    for (const row of rows) {
      counts[
        promiseView(row.action, {
          invoiceNumber: row.invoiceNumber,
          currency: row.currency,
          customerName: row.customerName,
          balance: Number(row.balance),
          today,
        }).state
      ] += 1;
    }

    return { asOf: today, items, counts };
  }

  async listActions(
    organizationId: string,
    invoiceId: string,
    timezone: string,
  ): Promise<{ invoiceId: string; actions: CollectionActionView[] }> {
    const today = todayIso(timezone);
    const balanceExpr = sql<number>`(${invoices.totalMinor} - coalesce(${allocatedForInvoiceTable(organizationId)}, 0))::bigint`;
    const [invoice] = await this.db
      .select({ id: invoices.id, balance: balanceExpr })
      .from(invoices)
      .where(and(eq(invoices.organizationId, organizationId), eq(invoices.id, invoiceId)));
    if (!invoice) throw notFound('Invoice');

    const rows = await this.db
      .select()
      .from(collectionActions)
      .where(
        and(
          eq(collectionActions.organizationId, organizationId),
          eq(collectionActions.invoiceId, invoiceId),
        ),
      )
      .orderBy(desc(collectionActions.createdAt));

    return {
      invoiceId,
      actions: rows.map((row) => actionView(row, Number(invoice.balance), today)),
    };
  }

  /* ---------------------------------------------------------------------- */
  /* Writes                                                                 */
  /* ---------------------------------------------------------------------- */

  async recordAction(
    organizationId: string,
    userId: string,
    invoiceId: string,
    input: CollectionActionInput,
    options: { timezone: string; requestId?: string | null; ipAddress?: string | null },
  ): Promise<CollectionActionView> {
    const today = todayIso(options.timezone);
    const balanceExpr = sql<number>`(${invoices.totalMinor} - coalesce(${allocatedForInvoiceTable(organizationId)}, 0))::bigint`;

    const [invoice] = await this.db
      .select({
        id: invoices.id,
        customerId: invoices.customerId,
        status: invoices.status,
        balance: balanceExpr,
      })
      .from(invoices)
      .where(and(eq(invoices.organizationId, organizationId), eq(invoices.id, invoiceId)));
    if (!invoice) throw notFound('Invoice');

    const balance = Number(invoice.balance);
    if (!OPEN_STATUSES.includes(invoice.status) || balance <= 0) {
      throw unprocessable(
        'Only an invoice that is sent (or partially paid) and still has a balance can enter collections.',
      );
    }

    const note = input.note?.trim() ? input.note.trim() : null;
    if (input.kind === 'note' && !note) {
      throw unprocessable('Write the note.', { note: ['Write the note'] });
    }

    let promiseAmount: number | null = null;
    let promiseDate: string | null = null;
    if (input.kind === 'promise') {
      promiseAmount = input.promiseAmountMinor ?? 0;
      promiseDate = input.promiseDate ?? null;
      if (!promiseDate || promiseAmount <= 0) {
        throw unprocessable('A promise needs an amount and a date.', {
          ...(promiseAmount > 0 ? {} : { promiseAmountMinor: ['Enter the promised amount'] }),
          ...(promiseDate ? {} : { promiseDate: ['Enter the promised date'] }),
        });
      }
      if (promiseDate < today) {
        throw unprocessable('The promised date cannot be in the past.', {
          promiseDate: ['Choose today or a later date'],
        });
      }
      if (promiseAmount > balance) {
        throw unprocessable('The promised amount cannot exceed the invoice balance.', {
          promiseAmountMinor: ['Enter at most the current balance'],
        });
      }
    }

    const [created] = await this.db
      .insert(collectionActions)
      .values({
        organizationId,
        invoiceId,
        customerId: invoice.customerId,
        kind: input.kind,
        promiseAmountMinor: promiseAmount,
        promiseDate,
        balanceAtPromiseMinor: input.kind === 'promise' ? balance : null,
        note,
        createdBy: userId,
      })
      .returning();
    if (!created) throw new Error('The collection action was not stored.');

    await this.audit.record({
      organizationId,
      actorUserId: userId,
      action: 'collection.action_recorded',
      entityType: 'invoice',
      entityId: invoiceId,
      metadata: {
        actionId: created.id,
        kind: input.kind,
        ...(promiseAmount !== null ? { promiseAmountMinor: promiseAmount } : {}),
        ...(promiseDate ? { promiseDate } : {}),
      },
      requestId: options.requestId ?? null,
      ipAddress: options.ipAddress ?? null,
    });

    return actionView(created, balance, today);
  }

  async resolveAction(
    organizationId: string,
    userId: string,
    actionId: string,
    input: { resolution: CollectionPromiseResolution; note?: string | null },
    options: { timezone: string; requestId?: string | null; ipAddress?: string | null },
  ): Promise<CollectionActionView> {
    const today = todayIso(options.timezone);
    const balanceExpr = sql<number>`(${invoices.totalMinor} - coalesce(${allocatedForInvoiceTable(organizationId)}, 0))::bigint`;

    const [row] = await this.db
      .select({ action: collectionActions, balance: balanceExpr })
      .from(collectionActions)
      .innerJoin(invoices, eq(invoices.id, collectionActions.invoiceId))
      .where(
        and(
          eq(collectionActions.organizationId, organizationId),
          eq(collectionActions.id, actionId),
        ),
      );
    if (!row) throw notFound('Promise');
    const action = row.action;
    if (action.kind !== 'promise') throw unprocessable('Only a promise to pay can be resolved.');
    if (action.resolution) throw unprocessable('This promise has already been resolved.');

    const balance = Number(row.balance);
    const derived = promiseStateOf(action, balance, today);
    if (input.resolution === 'kept' && derived !== 'kept') {
      throw unprocessable(
        'The invoice balance has not dropped by the promised amount, so this promise cannot be marked kept. Mark it broken or cancel it instead.',
      );
    }

    const [updated] = await this.db
      .update(collectionActions)
      .set({
        resolution: input.resolution,
        resolutionNote: input.note?.trim() ? input.note.trim() : null,
        resolvedAt: new Date(),
        resolvedBy: userId,
      })
      .where(eq(collectionActions.id, actionId))
      .returning();
    if (!updated) throw new Error('The promise was not updated.');

    await this.audit.record({
      organizationId,
      actorUserId: userId,
      action: 'collection.promise_resolved',
      entityType: 'invoice',
      entityId: action.invoiceId,
      metadata: { actionId, resolution: input.resolution },
      requestId: options.requestId ?? null,
      ipAddress: options.ipAddress ?? null,
    });

    return actionView(updated, balance, today);
  }

  /* ---------------------------------------------------------------------- */
  /* Helpers                                                                */
  /* ---------------------------------------------------------------------- */

  private async actionsForInvoices(
    organizationId: string,
    invoiceIds: string[],
    today: string,
  ): Promise<Map<string, CollectionActionView[]>> {
    const result = new Map<string, CollectionActionView[]>();
    if (invoiceIds.length === 0) return result;

    const balanceExpr = sql<number>`(${invoices.totalMinor} - coalesce(${allocatedForInvoiceTable(organizationId)}, 0))::bigint`;
    const rows = await this.db
      .select({ action: collectionActions, balance: balanceExpr })
      .from(collectionActions)
      .innerJoin(invoices, eq(invoices.id, collectionActions.invoiceId))
      .where(
        and(
          eq(collectionActions.organizationId, organizationId),
          inArray(collectionActions.invoiceId, invoiceIds),
        ),
      )
      .orderBy(desc(collectionActions.createdAt));

    for (const row of rows) {
      const list = result.get(row.action.invoiceId) ?? [];
      list.push(actionView(row.action, Number(row.balance), today));
      result.set(row.action.invoiceId, list);
    }
    return result;
  }
}

function toDate(value: Date | string): string {
  if (typeof value === 'string') return value.slice(0, 10);
  return value.toISOString().slice(0, 10);
}

function promiseStateOf(action: ActionRow, balance: number, today: string): CollectionPromiseState {
  if (action.resolution) return action.resolution as CollectionPromiseResolution;
  if (balance <= 0) return 'kept';
  const promised = action.promiseAmountMinor ?? 0;
  const balanceAtPromise = action.balanceAtPromiseMinor ?? balance;
  if (balance <= balanceAtPromise - promised) return 'kept';
  if (action.promiseDate && toDate(action.promiseDate) < today) return 'broken';
  return 'open';
}

function promiseView(
  action: ActionRow,
  context: { invoiceNumber: string; currency: string; customerName: string; balance: number; today: string },
): PromiseView {
  const state = promiseStateOf(action, context.balance, context.today);
  const promiseDate = toDate(action.promiseDate!);
  return {
    actionId: action.id,
    invoiceId: action.invoiceId,
    invoiceNumber: context.invoiceNumber,
    customerId: action.customerId,
    customerName: context.customerName,
    currency: context.currency,
    promiseAmountMinor: action.promiseAmountMinor ?? 0,
    promiseDate,
    balanceAtPromiseMinor: action.balanceAtPromiseMinor ?? 0,
    currentBalanceMinor: context.balance,
    state,
    daysUntilDue: daysBetweenIso(context.today, promiseDate),
    resolutionNote: action.resolutionNote,
    createdAt: action.createdAt.toISOString(),
  };
}

function actionView(action: ActionRow, balance: number, today: string): CollectionActionView {
  const isPromise = action.kind === 'promise';
  return {
    id: action.id,
    invoiceId: action.invoiceId,
    kind: action.kind as CollectionActionKind,
    kindLabel:
      COLLECTION_ACTION_KIND_LABELS[action.kind as CollectionActionKind] ?? action.kind,
    note: action.note,
    promiseAmountMinor: action.promiseAmountMinor,
    promiseDate: action.promiseDate ? toDate(action.promiseDate) : null,
    balanceAtPromiseMinor: action.balanceAtPromiseMinor,
    promiseState: isPromise ? promiseStateOf(action, balance, today) : null,
    resolution: (action.resolution as CollectionPromiseResolution | null) ?? null,
    resolutionNote: action.resolutionNote,
    resolvedAt: action.resolvedAt ? action.resolvedAt.toISOString() : null,
    createdAt: action.createdAt.toISOString(),
  };
}
