/**
 * Reminder scheduling semantics.
 *
 * A rule's `direction` is what the UI promises ("3 days before the due date"),
 * so the materialised target date must follow it. The scheduling service is
 * exercised against the real embedded PostgreSQL, not a mocked store.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { addDaysIso, todayIso } from '@collectflow/shared';

import { organizationSettings, reminderRules } from '../src/db/schema.js';
import { createTestContext, seedTenant, type TestContext } from './harness.js';

let context: TestContext;
let tenant: Awaited<ReturnType<typeof seedTenant>>;

beforeAll(async () => {
  context = await createTestContext();
  tenant = await seedTenant(context, {
    email: 'reminders@test.local',
    organizationName: 'Reminder Co',
  });
  await context.services.organizations.ensureDefaultReminderRules(tenant.organization.id);
  // Reminders are paused until an owner turns them on.
  await context.handle.db
    .update(organizationSettings)
    .set({ remindersPaused: false })
    .where(eq(organizationSettings.organizationId, tenant.organization.id));
});

afterAll(async () => {
  await context.close();
});

let invoiceCounter = 0;
async function createSentInvoice(dueDate: string) {
  invoiceCounter += 1;
  const customer = await context.services.customers.create(
    tenant.organization.id,
    tenant.user.id,
    { name: `Reminder Customer ${invoiceCounter}`, email: `reminder-customer-${invoiceCounter}@test.local` },
  );
  const invoice = await context.services.invoices.create(
    tenant.organization.id,
    tenant.user.id,
    {
      customerId: customer.id,
      issueDate: addDaysIso(dueDate, -30),
      dueDate,
      currency: 'USD',
      items: [{ description: 'Reminder work', quantity: '1', unitPriceMinor: 25000 }],
      saveAsDraft: true,
    },
    { timezone: 'UTC' },
  );
  await context.services.invoices.markSent(tenant.organization.id, tenant.user.id, invoice.id, {});
  return invoice;
}

describe('reminder scheduling', () => {
  it('schedules a before-due rule before the due date, not after it', async () => {
    const dueDate = addDaysIso(todayIso('UTC'), 10);
    await createSentInvoice(dueDate);

    const rules = await context.handle.db
      .select()
      .from(reminderRules)
      .where(eq(reminderRules.organizationId, tenant.organization.id));
    const before = rules.find((rule) => rule.direction === 'before');
    expect(before).toBeDefined();
    if (!before) return;

    await context.handle.db
      .update(reminderRules)
      .set({ enabled: true })
      .where(eq(reminderRules.id, before.id));

    const result = await context.services.reminders.scheduleDueReminders(
      tenant.organization.id,
      { runAfter: new Date() },
    );

    const candidate = result.candidates.find((item) => item.ruleId === before.id);
    expect(candidate).toBeDefined();
    expect(candidate?.targetDate).toBe(addDaysIso(dueDate, -before.offsetDays));
  });

  it('creates a custom rule and schedules it on the side of the due date it names', async () => {
    const dueDate = addDaysIso(todayIso('UTC'), 12);
    const invoice = await createSentInvoice(dueDate);

    await context.services.organizations.createReminderRule(
      tenant.organization.id,
      tenant.user.id,
      {
        name: 'Two days before due',
        offsetDays: 2,
        direction: 'before',
        templateId: 'reminder_due_soon',
      },
    );

    const rules = await context.handle.db
      .select()
      .from(reminderRules)
      .where(eq(reminderRules.organizationId, tenant.organization.id));
    const custom = rules.find((rule) => rule.name === 'Two days before due');
    expect(custom).toBeDefined();
    if (!custom) return;
    expect(custom.enabled).toBe(true);

    const result = await context.services.reminders.scheduleDueReminders(
      tenant.organization.id,
      { runAfter: new Date() },
    );
    const candidate = result.candidates.find(
      (item) => item.ruleId === custom.id && item.invoiceId === invoice.id,
    );
    expect(candidate?.targetDate).toBe(addDaysIso(dueDate, -2));
  });
});
