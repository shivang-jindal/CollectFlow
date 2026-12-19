/**
 * Dunning, promise-to-pay and cash-flow forecast.
 *
 * Promise states are derived from real balances, so these tests pay invoices,
 * backdate promises in the database, and check the HTTP permissions and
 * tenant scoping around the collection log.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

import { addDaysIso, todayIso } from '@collectflow/shared';

import { createApp } from '../src/app.js';
import { collectionActions, memberships } from '../src/db/schema.js';
import { createTestContext, seedTenant, type TestContext } from './harness.js';

let context: TestContext;
let app: Express;
let owner: Awaited<ReturnType<typeof seedTenant>>;
let other: Awaited<ReturnType<typeof seedTenant>>;
let cashTenant: Awaited<ReturnType<typeof seedTenant>>;
let ownerAgent: request.Agent;
let viewerAgent: request.Agent;

const today = todayIso('UTC');

beforeAll(async () => {
  context = await createTestContext();
  app = createApp(context.services);
  owner = await seedTenant(context, { email: 'dunning-owner@test.local', organizationName: 'Dunning Co' });
  other = await seedTenant(context, { email: 'dunning-other@test.local', organizationName: 'Other Co' });
  cashTenant = await seedTenant(context, { email: 'dunning-cash@test.local', organizationName: 'Cash Co' });

  const { user: viewer } = await context.services.auth.register({
    email: 'dunning-viewer@test.local',
    password: 'a-very-long-test-password',
    displayName: 'Read Only',
  });
  await context.handle.db.insert(memberships).values({
    organizationId: owner.organization.id,
    userId: viewer.id,
    role: 'viewer',
  });

  ownerAgent = request.agent(app);
  viewerAgent = request.agent(app);
  await ownerAgent
    .post('/api/v1/auth/login')
    .send({ email: 'dunning-owner@test.local', password: 'a-very-long-test-password' });
  await viewerAgent
    .post('/api/v1/auth/login')
    .send({ email: 'dunning-viewer@test.local', password: 'a-very-long-test-password' });
});

afterAll(async () => {
  await context.close();
});

let customerCounter = 0;
async function createSentInvoice(
  tenant: Awaited<ReturnType<typeof seedTenant>>,
  options: { dueDate: string; totalMinor?: number; currency?: string },
) {
  customerCounter += 1;
  const customer = await context.services.customers.create(
    tenant.organization.id,
    tenant.user.id,
    { name: `Collection Customer ${customerCounter}`, email: `collect-${customerCounter}@test.local` },
  );
  const invoice = await context.services.invoices.create(
    tenant.organization.id,
    tenant.user.id,
    {
      customerId: customer.id,
      issueDate: addDaysIso(options.dueDate, -30),
      dueDate: options.dueDate,
      currency: options.currency ?? 'USD',
      items: [
        { description: 'Overdue work', quantity: '1', unitPriceMinor: options.totalMinor ?? 40000 },
      ],
      saveAsDraft: true,
    },
    { timezone: 'UTC' },
  );
  await context.services.invoices.markSent(
    tenant.organization.id,
    tenant.user.id,
    invoice.id,
    {},
  );
  return { customer, invoice };
}

describe('promise to pay tracking', () => {
  it('records a promise and shows it on the worklist', async () => {
    const { invoice } = await createSentInvoice(owner, {
      dueDate: addDaysIso(today, -20),
      totalMinor: 50000,
    });
    const promiseDate = addDaysIso(today, 5);
    const action = await context.services.dunning.recordAction(
      owner.organization.id,
      owner.user.id,
      invoice.id,
      {
        kind: 'promise',
        promiseAmountMinor: 20000,
        promiseDate,
        note: 'Customer will pay after payroll',
      },
      { timezone: 'UTC' },
    );
    expect(action.promiseState).toBe('open');
    expect(action.promiseDate).toBe(promiseDate);

    const queue = await context.services.dunning.queue(owner.organization.id, 'UTC', {
      stage: 'all',
      promiseState: 'all',
      limit: 100,
    });
    const item = queue.items.find((entry) => entry.invoiceId === invoice.id);
    expect(item?.openPromise?.promiseAmountMinor).toBe(20000);
    expect(item?.lastAction?.kind).toBe('promise');
    expect(queue.summary.promiseOpenCount).toBeGreaterThanOrEqual(1);

    const exported = await context.services.exports.build(
      owner.organization.id,
      'promises',
      owner.user.id,
    );
    expect(exported.filename).toContain('promises');
    expect(exported.rowCount).toBeGreaterThanOrEqual(1);
    const [header, firstRow] = exported.csv.replace(/^\uFEFF/, '').split('\r\n');
    expect(header).toContain('invoice_number');
    expect(header).toContain('state');
    expect(firstRow).toContain(item?.invoiceNumber ?? 'missing-invoice-number');
    expect(firstRow).toContain('open');
  });

  it('marks a promise kept only when the money actually arrived', async () => {
    const { customer, invoice } = await createSentInvoice(owner, {
      dueDate: addDaysIso(today, -10),
      totalMinor: 30000,
    });
    const action = await context.services.dunning.recordAction(
      owner.organization.id,
      owner.user.id,
      invoice.id,
      { kind: 'promise', promiseAmountMinor: 30000, promiseDate: addDaysIso(today, 3) },
      { timezone: 'UTC' },
    );

    await expect(
      context.services.dunning.resolveAction(
        owner.organization.id,
        owner.user.id,
        action.id,
        { resolution: 'kept' },
        { timezone: 'UTC' },
      ),
    ).rejects.toThrow(/cannot be marked kept/);

    await context.services.payments.recordManual(owner.organization.id, owner.user.id, {
      customerId: customer.id,
      amountMinor: 30000,
      currency: 'USD',
      method: 'bank_transfer',
      paidAt: today,
    });

    const kept = await context.services.dunning.promises(owner.organization.id, 'UTC', {
      state: 'kept',
      limit: 50,
    });
    expect(kept.items.some((promise) => promise.actionId === action.id)).toBe(true);
  });

  it('derives a broken promise from a past promised date, never from a stored flag', async () => {
    const { customer, invoice } = await createSentInvoice(owner, {
      dueDate: addDaysIso(today, -25),
      totalMinor: 40000,
    });
    await context.handle.db.insert(collectionActions).values({
      organizationId: owner.organization.id,
      invoiceId: invoice.id,
      customerId: customer.id,
      kind: 'promise',
      promiseAmountMinor: 10000,
      promiseDate: addDaysIso(today, -3),
      balanceAtPromiseMinor: 40000,
      createdBy: owner.user.id,
    });

    const queue = await context.services.dunning.queue(owner.organization.id, 'UTC', {
      stage: 'all',
      promiseState: 'all',
      limit: 100,
    });
    const item = queue.items.find((entry) => entry.invoiceId === invoice.id);
    expect(item?.lastPromise?.state).toBe('broken');
    expect(item?.openPromise).toBeNull();
  });

  it('refuses a promise larger than the balance or dated in the past', async () => {
    const { invoice } = await createSentInvoice(owner, {
      dueDate: addDaysIso(today, -5),
      totalMinor: 10000,
    });
    await expect(
      context.services.dunning.recordAction(
        owner.organization.id,
        owner.user.id,
        invoice.id,
        { kind: 'promise', promiseAmountMinor: 999999, promiseDate: addDaysIso(today, 2) },
        { timezone: 'UTC' },
      ),
    ).rejects.toThrow(/cannot exceed/);
    await expect(
      context.services.dunning.recordAction(
        owner.organization.id,
        owner.user.id,
        invoice.id,
        { kind: 'promise', promiseAmountMinor: 1000, promiseDate: addDaysIso(today, -1) },
        { timezone: 'UTC' },
      ),
    ).rejects.toThrow(/cannot be in the past/);
  });

  it('resolves a promise as broken and keeps the log immutable', async () => {
    const { invoice } = await createSentInvoice(owner, {
      dueDate: addDaysIso(today, -15),
      totalMinor: 25000,
    });
    const action = await context.services.dunning.recordAction(
      owner.organization.id,
      owner.user.id,
      invoice.id,
      { kind: 'promise', promiseAmountMinor: 10000, promiseDate: addDaysIso(today, 5) },
      { timezone: 'UTC' },
    );
    const resolved = await context.services.dunning.resolveAction(
      owner.organization.id,
      owner.user.id,
      action.id,
      { resolution: 'broken', note: 'Customer lost the contract' },
      { timezone: 'UTC' },
    );
    expect(resolved.resolution).toBe('broken');
    expect(resolved.resolutionNote).toBe('Customer lost the contract');

    await expect(
      context.services.dunning.resolveAction(
        owner.organization.id,
        owner.user.id,
        action.id,
        { resolution: 'cancelled' },
        { timezone: 'UTC' },
      ),
    ).rejects.toThrow(/already been resolved/);
  });
});

describe('collections API', () => {
  it('requires a session and enforces the role permission', async () => {
    const { invoice } = await createSentInvoice(owner, {
      dueDate: addDaysIso(today, -8),
      totalMinor: 5000,
    });
    const path = `/api/v1/${owner.organization.id}/dunning`;

    await request(app).get(`${path}/queue`).expect(401);

    const body = { kind: 'call', note: 'Left a voicemail' };
    await viewerAgent
      .post(`${path}/invoices/${invoice.id}/actions`)
      .send(body)
      .expect(403);
    const viewerRead = await viewerAgent.get(`${path}/queue`).expect(200);
    expect(Array.isArray(viewerRead.body.items)).toBe(true);

    const created = await ownerAgent
      .post(`${path}/invoices/${invoice.id}/actions`)
      .send(body)
      .expect(201);
    expect(created.body.action.kind).toBe('call');

    const history = await ownerAgent
      .get(`${path}/invoices/${invoice.id}/actions`)
      .expect(200);
    expect(history.body.actions).toHaveLength(1);
  });

  it('validates a promise body and hides foreign invoices', async () => {
    const { invoice } = await createSentInvoice(other, {
      dueDate: addDaysIso(today, -8),
      totalMinor: 5000,
    });
    const path = `/api/v1/${owner.organization.id}/dunning/invoices/${invoice.id}/actions`;

    const invalid = await ownerAgent.post(path).send({ kind: 'promise' }).expect(400);
    expect(invalid.body.error.code).toBe('VALIDATION_ERROR');
    expect(invalid.body.error.fields.promiseAmountMinor).toBeTruthy();

    const foreign = await ownerAgent
      .post(path)
      .send({ kind: 'call', note: 'Should not reach another tenant' })
      .expect(404);
    expect(foreign.body.error.code).toBe('NOT_FOUND');
  });
});

describe('cash-flow forecast', () => {
  it('weights an overdue invoice by its aging and separates promises', async () => {
    const { invoice } = await createSentInvoice(cashTenant, {
      dueDate: addDaysIso(today, -40),
      totalMinor: 100000,
    });
    await context.services.dunning.recordAction(
      cashTenant.organization.id,
      cashTenant.user.id,
      invoice.id,
      { kind: 'promise', promiseAmountMinor: 20000, promiseDate: addDaysIso(today, 9) },
      { timezone: 'UTC' },
    );

    const forecast = await context.services.reports.cashFlow(
      cashTenant.organization.id,
      'UTC',
      { weeks: 4 },
    );

    // 31-60 days overdue -> 75% weight on the 80,000 not promised, and the
    // promise lands in week 2 at the 80% default reliability.
    const weekOne = forecast.weeks.find((row) => row.weekStart === today && row.currency === 'USD');
    expect(weekOne?.expectedMinor).toBe(60000);
    const promiseWeek = forecast.weeks.find(
      (row) => row.weekStart === addDaysIso(today, 7) && row.currency === 'USD',
    );
    expect(promiseWeek?.promisedMinor).toBe(16000);
    expect(forecast.promiseReliability.source).toBe('default');
    expect(forecast.assumptions.length).toBeGreaterThan(0);
  });

  it('never mixes currencies and validates the horizon', async () => {
    await createSentInvoice(cashTenant, {
      dueDate: addDaysIso(today, -3),
      totalMinor: 50000,
      currency: 'EUR',
    });
    const forecast = await context.services.reports.cashFlow(
      cashTenant.organization.id,
      'UTC',
      { weeks: 2 },
    );
    expect(forecast.weeks.every((row) => row.currency === 'USD' || row.currency === 'EUR')).toBe(true);
    const usd = forecast.weeks.filter((row) => row.currency === 'USD');
    const eur = forecast.weeks.filter((row) => row.currency === 'EUR');
    expect(usd.length).toBeGreaterThan(0);
    expect(eur.length).toBeGreaterThan(0);

    await ownerAgent
      .get(`/api/v1/${owner.organization.id}/reports/cash-flow?weeks=0`)
      .expect(400);
    const response = await ownerAgent
      .get(`/api/v1/${owner.organization.id}/reports/cash-flow?weeks=2`)
      .expect(200);
    expect(response.body.horizonWeeks).toBe(2);
  });
});
