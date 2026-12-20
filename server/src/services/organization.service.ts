/**
 * Organizations, membership, invitations and per-organization settings
 * (Part A / A5, Part B / B10).
 */

import { and, eq, isNull } from 'drizzle-orm';

import { isValidTimeZone, type Role } from '@collectflow/shared';

import type { AppDatabase } from '../db/client.js';
import {
  auditEvents,
  emailTemplates,
  invitations,
  memberships,
  organizationSettings,
  organizations,
  reminderRules,
  invoiceSequences,
  users,
} from '../db/schema.js';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../errors.js';
import { randomToken, sha256Hex } from '../lib/crypto.js';
import { slugify, uniqueSlug } from '../lib/util.js';
import type { AuditService } from './audit.service.js';

const TRANSFER_PHRASE = 'TRANSFER OWNERSHIP';

export interface OrganizationRecord {
  id: string;
  name: string;
  slug: string;
  countryCode: string;
  timezone: string;
  baseCurrency: string;
  logoUrl: string | null;
  addressLine1: string | null;
  addressLine2: string | null;
  city: string | null;
  region: string | null;
  postalCode: string | null;
  taxIdentifier: string | null;
  createdAt: string;
}

export interface MemberRecord {
  id: string;
  userId: string;
  email: string;
  displayName: string;
  role: Role;
  status: string;
  createdAt: string;
}

export interface InvoiceSettingsPatch {
  invoicePrefix: string;
  nextNumber: number;
  defaultTerms: string | null;
  defaultPaymentInstructions: string | null;
  defaultNotes: string | null;
  defaultDueDays: number;
  taxLabel: string;
  taxRateBasisPoints: number;
  allowManualPayments: boolean;
  allowIssueDateAfterDueDate: boolean;
  quietHoursStart: string | null;
  quietHoursEnd: string | null;
  remindersPaused: boolean;
}

export class OrganizationService {
  constructor(
    private readonly db: AppDatabase,
    private readonly audit: AuditService,
  ) {}

  async create(input: {
    name: string;
    countryCode: string;
    timezone: string;
    baseCurrency: string;
    ownerId: string;
    requestId?: string | null;
    ipAddress?: string | null;
  }): Promise<OrganizationRecord> {
    if (!isValidTimeZone(input.timezone)) {
      throw badRequest('Choose a valid IANA timezone, for example Europe/Berlin.', {
        timezone: ['Unknown timezone'],
      });
    }

    return this.db.transaction(async (tx) => {
      const baseSlug = slugify(input.name);
      const slug = await uniqueSlug(baseSlug, async (candidate) => {
        const rows = await tx
          .select({ id: organizations.id })
          .from(organizations)
          .where(eq(organizations.slug, candidate))
          .limit(1);
        return rows.length > 0;
      });

      const inserted = await tx
        .insert(organizations)
        .values({
          name: input.name.trim(),
          slug,
          countryCode: input.countryCode,
          timezone: input.timezone,
          baseCurrency: input.baseCurrency,
        })
        .returning();

      const organization = inserted[0]!;
      await tx.insert(memberships).values({
        organizationId: organization.id,
        userId: input.ownerId,
        role: 'owner',
        status: 'active',
      });
      await tx.insert(organizationSettings).values({ organizationId: organization.id });
      await tx.insert(invoiceSequences).values({ organizationId: organization.id });
      await tx.insert(auditEvents).values({
        organizationId: organization.id,
        actorUserId: input.ownerId,
        action: 'organization.created',
        entityType: 'organization',
        entityId: organization.id,
        requestId: input.requestId ?? null,
        ipAddress: input.ipAddress ?? null,
      });
      return toRecord(organization);
    });
  }

  async requireMembership(organizationId: string, userId: string): Promise<MemberRecord> {
    const rows = await this.db
      .select({
        membershipId: memberships.id,
        userId: memberships.userId,
        role: memberships.role,
        status: memberships.status,
        createdAt: memberships.createdAt,
        email: users.email,
        displayName: users.displayName,
      })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(and(eq(memberships.organizationId, organizationId), eq(memberships.userId, userId)))
      .limit(1);

    const row = rows[0];
    if (!row || row.status !== 'active') {
      // Same response as a non-existent organization: no cross-tenant probing.
      throw notFound('Organization');
    }
    return {
      id: row.membershipId,
      userId: row.userId,
      email: row.email,
      displayName: row.displayName,
      role: row.role as Role,
      status: row.status,
      createdAt: row.createdAt.toISOString(),
    };
  }

  async listMembers(organizationId: string): Promise<MemberRecord[]> {
    const rows = await this.db
      .select({
        membershipId: memberships.id,
        userId: memberships.userId,
        role: memberships.role,
        status: memberships.status,
        createdAt: memberships.createdAt,
        email: users.email,
        displayName: users.displayName,
      })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(eq(memberships.organizationId, organizationId))
      .orderBy(memberships.createdAt);

    return rows.map((row) => ({
      id: row.membershipId,
      userId: row.userId,
      email: row.email,
      displayName: row.displayName,
      role: row.role as Role,
      status: row.status,
      createdAt: row.createdAt.toISOString(),
    }));
  }

  async get(organizationId: string): Promise<OrganizationRecord> {
    const rows = await this.db
      .select()
      .from(organizations)
      .where(and(eq(organizations.id, organizationId), isNull(organizations.deletedAt)))
      .limit(1);
    const row = rows[0];
    if (!row) throw notFound('Organization');
    return toRecord(row);
  }

  async update(
    organizationId: string,
    actorUserId: string,
    patch: Partial<{
      name: string;
      countryCode: string;
      timezone: string;
      logoUrl: string | null;
      addressLine1: string | null;
      addressLine2: string | null;
      city: string | null;
      region: string | null;
      postalCode: string | null;
      taxIdentifier: string | null;
    }>,
  ): Promise<OrganizationRecord> {
    if (patch.timezone && !isValidTimeZone(patch.timezone)) {
      throw badRequest('Choose a valid IANA timezone.', { timezone: ['Unknown timezone'] });
    }
    const updated = await this.db
      .update(organizations)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(organizations.id, organizationId))
      .returning();
    if (!updated[0]) throw notFound('Organization');
    await this.audit.record({
      organizationId,
      actorUserId,
      action: 'organization.updated',
      entityType: 'organization',
      entityId: organizationId,
      metadata: { fields: Object.keys(patch) },
    });
    return toRecord(updated[0]);
  }

  async updateSettings(
    organizationId: string,
    actorUserId: string,
    patch: Partial<InvoiceSettingsPatch>,
  ) {
    await this.requireMembership(organizationId, actorUserId);
    const updated = await this.db
      .insert(organizationSettings)
      .values({ organizationId, ...patch, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: organizationSettings.organizationId,
        set: { ...patch, updatedAt: new Date() },
      })
      .returning();
    await this.audit.record({
      organizationId,
      actorUserId,
      action: 'settings.invoices.updated',
      entityType: 'organization',
      entityId: organizationId,
      metadata: { fields: Object.keys(patch) },
    });
    return updated[0]!;
  }

  async getSettings(organizationId: string) {
    const rows = await this.db
      .select()
      .from(organizationSettings)
      .where(eq(organizationSettings.organizationId, organizationId))
      .limit(1);
    return rows[0] ?? null;
  }

  /* ---------------------------------------------------------------------- */
  /* Invitations                                                            */
  /* ---------------------------------------------------------------------- */

  async invite(input: {
    organizationId: string;
    email: string;
    role: Role;
    invitedBy: string;
    actorRole: Role;
  }): Promise<{ token: string; expiresAt: Date; invitationId: string }> {
    if (input.actorRole !== 'owner' && input.actorRole !== 'admin') {
      throw forbidden('Only an owner or admin can invite members.');
    }
    if (input.role === 'owner') {
      throw unprocessable('Ownership is transferred, not invited. Use Transfer ownership.');
    }
    const email = input.email.trim().toLowerCase();

    const existingMember = await this.db
      .select({ id: memberships.id })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(and(eq(memberships.organizationId, input.organizationId), eq(users.email, email)))
      .limit(1);
    if (existingMember[0]) throw conflict('That person is already a member of this organization.');

    const token = randomToken(32);
    const expiresAt = new Date(Date.now() + 7 * 24 * 3_600_000);
    const inserted = await this.db
      .insert(invitations)
      .values({
        organizationId: input.organizationId,
        email,
        role: input.role,
        tokenHash: sha256Hex(token),
        expiresAt,
        invitedBy: input.invitedBy,
      })
      .returning({ id: invitations.id });

    await this.audit.record({
      organizationId: input.organizationId,
      actorUserId: input.invitedBy,
      action: 'member.invited',
      entityType: 'invitation',
      entityId: inserted[0]!.id,
      metadata: { role: input.role },
    });
    return { token, expiresAt, invitationId: inserted[0]!.id };
  }

  async listInvitations(organizationId: string) {
    const rows = await this.db
      .select({
        id: invitations.id,
        email: invitations.email,
        role: invitations.role,
        expiresAt: invitations.expiresAt,
        acceptedAt: invitations.acceptedAt,
        revokedAt: invitations.revokedAt,
        createdAt: invitations.createdAt,
      })
      .from(invitations)
      .where(and(eq(invitations.organizationId, organizationId), isNull(invitations.acceptedAt)))
      .orderBy(invitations.createdAt);
    return rows.map((row) => ({
      ...row,
      expiresAt: row.expiresAt.toISOString(),
      acceptedAt: row.acceptedAt?.toISOString() ?? null,
      revokedAt: row.revokedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      state: row.revokedAt ? 'revoked' : row.expiresAt.getTime() < Date.now() ? 'expired' : 'pending',
    }));
  }

  async revokeInvitation(organizationId: string, invitationId: string, actorUserId: string) {
    const updated = await this.db
      .update(invitations)
      .set({ revokedAt: new Date() })
      .where(and(eq(invitations.id, invitationId), eq(invitations.organizationId, organizationId)))
      .returning({ id: invitations.id });
    if (!updated[0]) throw notFound('Invitation');
    await this.audit.record({
      organizationId,
      actorUserId,
      action: 'member.invitation_revoked',
      entityType: 'invitation',
      entityId: invitationId,
    });
  }

  async acceptInvitation(token: string, userId: string): Promise<OrganizationRecord> {
    const rows = await this.db
      .select()
      .from(invitations)
      .where(and(eq(invitations.tokenHash, sha256Hex(token)), isNull(invitations.acceptedAt)))
      .limit(1);
    const invitation = rows[0];
    if (!invitation) throw badRequest('This invitation link is invalid or has already been used.');
    if (invitation.expiresAt.getTime() <= Date.now()) {
      throw badRequest('This invitation link has expired. Ask for a new invitation.');
    }

    return this.db.transaction(async (tx) => {
      const claimed = await tx
        .update(invitations)
        .set({ acceptedAt: new Date() })
        .where(and(eq(invitations.id, invitation.id), isNull(invitations.acceptedAt)))
        .returning({ id: invitations.id });
      if (!claimed[0]) throw conflict('This invitation has already been used.');

      const existing = await tx
        .select({ id: memberships.id })
        .from(memberships)
        .where(
          and(
            eq(memberships.organizationId, invitation.organizationId),
            eq(memberships.userId, userId),
          ),
        )
        .limit(1);

      if (!existing[0]) {
        await tx.insert(memberships).values({
          organizationId: invitation.organizationId,
          userId,
          role: invitation.role,
          status: 'active',
          invitedBy: invitation.invitedBy,
        });
      }
      await tx.insert(auditEvents).values({
        organizationId: invitation.organizationId,
        actorUserId: userId,
        action: 'member.invitation_accepted',
        entityType: 'organization',
        entityId: invitation.organizationId,
      });
      const orgRows = await tx
        .select()
        .from(organizations)
        .where(eq(organizations.id, invitation.organizationId))
        .limit(1);
      return toRecord(orgRows[0]!);
    });
  }

  /* ---------------------------------------------------------------------- */
  /* Roles                                                                  */
  /* ---------------------------------------------------------------------- */

  async changeMemberRole(input: {
    organizationId: string;
    membershipId: string;
    actorUserId: string;
    actorRole: Role;
    role: Role;
  }): Promise<MemberRecord> {
    if (input.actorRole !== 'owner' && input.actorRole !== 'admin') {
      throw forbidden('Only an owner or admin can change roles.');
    }
    const members = await this.listMembers(input.organizationId);
    const target = members.find((member) => member.id === input.membershipId);
    if (!target) throw notFound('Member');

    if (target.role === 'owner') {
      throw unprocessable(
        'An organization must always have an owner. Use Transfer ownership instead of changing the owner role.',
      );
    }
    if (input.role === 'owner') {
      throw unprocessable('Use the audited ownership transfer workflow.');
    }

    const updated = await this.db
      .update(memberships)
      .set({ role: input.role, updatedAt: new Date() })
      .where(
        and(eq(memberships.id, input.membershipId), eq(memberships.organizationId, input.organizationId)),
      )
      .returning({ id: memberships.id });
    if (!updated[0]) throw notFound('Member');

    await this.audit.record({
      organizationId: input.organizationId,
      actorUserId: input.actorUserId,
      action: 'member.role_changed',
      entityType: 'membership',
      entityId: input.membershipId,
      metadata: { from: target.role, to: input.role },
    });
    return { ...target, role: input.role };
  }

  async removeMember(input: {
    organizationId: string;
    membershipId: string;
    actorUserId: string;
    actorRole: Role;
  }): Promise<void> {
    if (input.actorRole !== 'owner' && input.actorRole !== 'admin') {
      throw forbidden('Only an owner or admin can remove members.');
    }
    const members = await this.listMembers(input.organizationId);
    const target = members.find((member) => member.id === input.membershipId);
    if (!target) throw notFound('Member');
    if (target.role === 'owner') {
      throw unprocessable('The owner cannot be removed. Transfer ownership first.');
    }
    if (target.userId === input.actorUserId) {
      throw unprocessable('You cannot remove your own membership. Ask another owner or admin.');
    }

    await this.db
      .delete(memberships)
      .where(
        and(eq(memberships.id, input.membershipId), eq(memberships.organizationId, input.organizationId)),
      );
    await this.audit.record({
      organizationId: input.organizationId,
      actorUserId: input.actorUserId,
      action: 'member.removed',
      entityType: 'membership',
      entityId: input.membershipId,
      metadata: { email: target.email },
    });
  }

  /** Audited ownership transfer (Part A / A5). Requires the typed phrase. */
  async transferOwnership(input: {
    organizationId: string;
    membershipId: string;
    actorUserId: string;
    confirmation: string;
  }): Promise<MemberRecord> {
    if (input.confirmation !== TRANSFER_PHRASE) {
      throw unprocessable(`Type ${TRANSFER_PHRASE} exactly to confirm the ownership transfer.`, {
        confirmation: ['Confirmation phrase does not match'],
      });
    }
    const members = await this.listMembers(input.organizationId);
    const actor = members.find((member) => member.userId === input.actorUserId);
    if (!actor || actor.role !== 'owner') {
      throw forbidden('Only the current owner can transfer ownership.');
    }
    const target = members.find((member) => member.id === input.membershipId);
    if (!target) throw notFound('Member');
    if (target.id === actor.id) {
      throw unprocessable('You already own this organization.');
    }

    return this.db.transaction(async (tx) => {
      await tx
        .update(memberships)
        .set({ role: 'owner', updatedAt: new Date() })
        .where(eq(memberships.id, target.id));
      await tx
        .update(memberships)
        .set({ role: 'admin', updatedAt: new Date() })
        .where(eq(memberships.id, actor.id));
      await tx.insert(auditEvents).values({
        organizationId: input.organizationId,
        actorUserId: input.actorUserId,
        action: 'organization.ownership_transferred',
        entityType: 'organization',
        entityId: input.organizationId,
        metadata: { fromUserId: actor.userId, toUserId: target.userId },
      });
      return { ...target, role: 'owner' as Role };
    });
  }

  /* ---------------------------------------------------------------------- */
  /* Templates & reminders                                                 */
  /* ---------------------------------------------------------------------- */

  async listEmailTemplates(organizationId: string) {
    return this.db.select().from(emailTemplates).where(eq(emailTemplates.organizationId, organizationId));
  }

  async ensureDefaultReminderRules(organizationId: string): Promise<void> {
    const existing = await this.db
      .select({ id: reminderRules.id })
      .from(reminderRules)
      .where(eq(reminderRules.organizationId, organizationId))
      .limit(1);
    if (existing[0]) return;

    // Rules inherit the organization's quiet hours so the column is the single
    // source of truth for when reminders may be queued.
    const settings = await this.getSettings(organizationId);
    const quietHours =
      settings?.quietHoursStart && settings?.quietHoursEnd
        ? { start: settings.quietHoursStart, end: settings.quietHoursEnd }
        : null;

    await this.db.insert(reminderRules).values([
      {
        organizationId,
        name: 'Before due',
        offsetDays: 3,
        direction: 'before',
        enabled: false,
        templateId: 'reminder_due_soon',
        quietHours,
      },
      {
        organizationId,
        name: 'On due date',
        offsetDays: 0,
        direction: 'on',
        enabled: false,
        templateId: 'reminder_due_today',
        quietHours,
      },
      {
        organizationId,
        name: 'After due (7 days)',
        offsetDays: 7,
        direction: 'after',
        enabled: false,
        templateId: 'reminder_overdue',
        quietHours,
      },
      {
        organizationId,
        name: 'After due (14 days)',
        offsetDays: 14,
        direction: 'after',
        enabled: false,
        templateId: 'reminder_overdue',
        quietHours,
      },
    ]);
  }

  async listReminderRules(organizationId: string) {
    return this.db
      .select()
      .from(reminderRules)
      .where(eq(reminderRules.organizationId, organizationId))
      .orderBy(reminderRules.offsetDays);
  }

  /**
   * Add one reminder rule to the schedule. The offset is a magnitude and
   * `direction` decides which side of the due date it fires on, matching what
   * the reminders screen shows. Rules inherit the organization's quiet hours.
   */
  async createReminderRule(
    organizationId: string,
    actorUserId: string,
    input: {
      name: string;
      offsetDays: number;
      direction: 'before' | 'on' | 'after';
      templateId: string;
      enabled?: boolean;
    },
  ) {
    const organization = (
      await this.db.select().from(organizations).where(eq(organizations.id, organizationId)).limit(1)
    )[0];
    if (!organization) throw notFound('Organization');

    const existing = await this.listReminderRules(organizationId);
    if (existing.length >= 20) {
      throw conflict('This organization has reached its 20 reminder-rule limit.');
    }

    const settings = await this.getSettings(organizationId);
    const quietHours =
      settings?.quietHoursStart && settings?.quietHoursEnd
        ? { start: settings.quietHoursStart, end: settings.quietHoursEnd }
        : null;

    const inserted = (
      await this.db
        .insert(reminderRules)
        .values({
          organizationId,
          name: input.name,
          offsetDays: input.direction === 'on' ? 0 : Math.abs(input.offsetDays),
          direction: input.direction,
          enabled: input.enabled ?? true,
          templateId: input.templateId,
          quietHours,
        })
        .returning()
    )[0];
    if (!inserted) throw conflict('The reminder rule could not be created.');

    await this.audit.record({
      organizationId,
      actorUserId,
      action: 'settings.reminders.rule_created',
      entityType: 'organization',
      entityId: organizationId,
      metadata: {
        ruleId: inserted.id,
        name: inserted.name,
        direction: inserted.direction,
        offsetDays: inserted.offsetDays,
      },
    });
    return this.listReminderRules(organizationId);
  }

  async updateReminderRules(
    organizationId: string,
    actorUserId: string,
    rules: Array<{ id: string; enabled: boolean; offsetDays?: number; name?: string }>,
  ) {
    for (const rule of rules) {
      await this.db
        .update(reminderRules)
        .set({
          enabled: rule.enabled,
          ...(rule.offsetDays !== undefined ? { offsetDays: rule.offsetDays } : {}),
          ...(rule.name !== undefined ? { name: rule.name } : {}),
          updatedAt: new Date(),
        })
        .where(and(eq(reminderRules.id, rule.id), eq(reminderRules.organizationId, organizationId)));
    }
    await this.audit.record({
      organizationId,
      actorUserId,
      action: 'settings.reminders.updated',
      entityType: 'organization',
      entityId: organizationId,
      metadata: { rules },
    });
    return this.listReminderRules(organizationId);
  }
}

export function toRecord(row: typeof organizations.$inferSelect): OrganizationRecord {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    countryCode: row.countryCode,
    timezone: row.timezone,
    baseCurrency: row.baseCurrency,
    logoUrl: row.logoUrl,
    addressLine1: row.addressLine1,
    addressLine2: row.addressLine2,
    city: row.city,
    region: row.region,
    postalCode: row.postalCode,
    taxIdentifier: row.taxIdentifier,
    createdAt: row.createdAt.toISOString(),
  };
}