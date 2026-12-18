/**
 * Collections worklist and promise-to-pay tracker.
 *
 * Every figure comes from the API, which derives promise states from the real
 * invoice balance. Nothing here is optimistic: the button that would claim a
 * promise was kept is only enabled when the server would accept it too.
 */

import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import {
  COLLECTION_ACTION_KINDS,
  COLLECTION_ACTION_KIND_LABELS,
  DUNNING_STAGE_LABELS,
  parseToMinor,
  type CollectionActionKind,
  type CollectionPromiseState,
  type DunningStage,
} from '@collectflow/shared';

import { Modal } from '../components/Modal';
import { CurrencyAmounts, DataTable, MetricCard } from '../components/patterns';
import { useToast } from '../components/Toast';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorState,
  Field,
  Input,
  PageHeader,
  Select,
  Skeleton,
  Textarea,
  type BadgeTone,
} from '../components/ui';
import { api, ApiError } from '../lib/api';
import { formatDate, formatMoney, todayIso } from '../lib/format';
import { usePermission } from '../lib/session';

interface PromiseView {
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
  daysUntilDue: number;
  resolutionNote: string | null;
  createdAt: string;
}

interface QueueItem {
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
  openPromise: PromiseView | null;
  lastPromise: PromiseView | null;
  contactedDaysAgo: number | null;
}

interface DunningQueue {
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
  items: QueueItem[];
  definitions: Record<string, string>;
}

interface PromisesResponse {
  asOf: string;
  items: PromiseView[];
  counts: Record<CollectionPromiseState, number>;
}

const PROMISE_TONES: Record<CollectionPromiseState, { tone: BadgeTone; label: string }> = {
  open: { tone: 'warning', label: 'Open' },
  kept: { tone: 'success', label: 'Kept' },
  broken: { tone: 'danger', label: 'Broken' },
  cancelled: { tone: 'neutral', label: 'Cancelled' },
};

const STAGE_TONES: Record<DunningStage, BadgeTone> = {
  reminder: 'info',
  follow_up: 'warning',
  firm: 'warning',
  escalation: 'danger',
  collections: 'danger',
};

interface ActionForm {
  kind: CollectionActionKind;
  note: string;
  amount: string;
  date: string;
}

const EMPTY_FORM: ActionForm = { kind: 'call', note: '', amount: '', date: '' };

export function CollectionsPage() {
  const { organizationId } = useParams();
  const queryClient = useQueryClient();
  const toast = useToast();
  const canEdit = usePermission('invoice.edit');

  const [tab, setTab] = useState<'worklist' | 'promises'>('worklist');
  const [stage, setStage] = useState<'all' | DunningStage>('all');
  const [promiseState, setPromiseState] = useState<'all' | 'open' | 'broken' | 'kept'>('all');
  const [promiseFilter, setPromiseFilter] = useState<'open' | 'kept' | 'broken' | 'cancelled'>('open');
  const [target, setTarget] = useState<QueueItem | null>(null);
  const [form, setForm] = useState<ActionForm>(EMPTY_FORM);
  const [formError, setFormError] = useState<string | null>(null);

  const queue = useQuery({
    queryKey: ['dunning-queue', organizationId, stage, promiseState],
    queryFn: () =>
      api.get<DunningQueue>(
        `/${organizationId}/dunning/queue?stage=${stage}&promiseState=${promiseState}`,
      ),
    enabled: Boolean(organizationId),
  });

  const promises = useQuery({
    queryKey: ['dunning-promises', organizationId, promiseFilter],
    queryFn: () =>
      api.get<PromisesResponse>(`/${organizationId}/dunning/promises?state=${promiseFilter}`),
    enabled: Boolean(organizationId) && tab === 'promises',
  });

  const invalidate = async () => {
    await queryClient.invalidateQueries();
  };

  const recordAction = useMutation({
    mutationFn: async () => {
      if (!target) throw new Error('No invoice selected.');
      const body: Record<string, unknown> = {
        kind: form.kind,
        ...(form.note.trim() ? { note: form.note.trim() } : {}),
      };
      if (form.kind === 'promise') {
        const amountMinor = parseToMinor(form.amount, target.currency);
        if (amountMinor === null || amountMinor <= 0) {
          throw new ApiError(400, null, 'Enter the promised amount as a number, for example 1250.00.');
        }
        if (!form.date) throw new ApiError(400, null, 'Choose the date the customer promised to pay by.');
        body.promiseAmountMinor = amountMinor;
        body.promiseDate = form.date;
      }
      await api.post(`/${organizationId}/dunning/invoices/${target.invoiceId}/actions`, body);
    },
    onSuccess: async () => {
      await invalidate();
      toast.success('Collection action recorded.');
      setTarget(null);
      setForm(EMPTY_FORM);
      setFormError(null);
    },
    onError: (error: unknown) => {
      setFormError(error instanceof Error ? error.message : 'The action could not be recorded.');
    },
  });

  const resolvePromise = useMutation({
    mutationFn: (input: { actionId: string; resolution: 'kept' | 'broken' | 'cancelled' }) =>
      api.patch(`/${organizationId}/dunning/actions/${input.actionId}`, {
        resolution: input.resolution,
      }),
    onSuccess: async () => {
      await invalidate();
      toast.success('Promise updated.');
    },
    onError: (error: unknown) =>
      toast.error(error instanceof ApiError ? error.message : 'The promise could not be updated.'),
  });

  const openActionDialog = (item: QueueItem) => {
    setTarget(item);
    setForm({ ...EMPTY_FORM, date: todayIso() });
    setFormError(null);
  };

  const summary = queue.data?.summary;
  const items = queue.data?.items ?? [];

  return (
    <>
      <PageHeader
        title="Collections"
        description="Work the overdue book: log every contact, track promises to pay, and see which promises actually turned into money."
      />

      {queue.isLoading ? (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {Array.from({ length: 4 }, (_, index) => (
            <Skeleton key={index} className="h-24" />
          ))}
        </div>
      ) : queue.error || !queue.data ? (
        <ErrorState
          message="The collections worklist could not be loaded."
          onRetry={() => void queue.refetch()}
        />
      ) : (
        <>
          <div className="mb-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <MetricCard
              label="Overdue"
              value={<CurrencyAmounts amounts={summary?.overdueByCurrency ?? []} format={formatMoney} emptyLabel="Nothing overdue" />}
              hint={`${summary?.overdueInvoiceCount ?? 0} invoice(s) · oldest due ${formatDate(summary?.oldestDueDate)}`}
            />
            <MetricCard
              label="Open promises"
              value={String(summary?.promiseOpenCount ?? 0)}
              hint={`${summary?.promiseDueThisWeekCount ?? 0} due within 7 days`}
            />
            <MetricCard
              label="Broken promises"
              value={String(summary?.promiseBrokenCount ?? 0)}
              hint="Past their promised date with money still outstanding"
            />
            <MetricCard
              label="Never contacted"
              value={String(summary?.uncontactedCount ?? 0)}
              hint="Overdue invoices with no logged action"
            />
          </div>

          <div className="mb-4 flex gap-1 rounded-lg border border-line bg-surface-raised p-1" role="tablist" aria-label="Collections view">
            {(['worklist', 'promises'] as const).map((key) => (
              <button
                key={key}
                role="tab"
                type="button"
                aria-selected={tab === key}
                className={`flex-1 rounded-md px-3 py-1.5 text-[13px] font-medium ${
                  tab === key ? 'bg-accent text-on-accent' : 'text-ink-muted hover:bg-surface-sunken'
                }`}
                onClick={() => setTab(key)}
              >
                {key === 'worklist' ? 'Worklist' : 'Promises to pay'}
              </button>
            ))}
          </div>

          {tab === 'worklist' ? (
            <Card
              title="Overdue worklist"
              description={`As of ${queue.data.asOf}. Stage is derived from how overdue each invoice is.`}
              actions={
                <div className="flex flex-wrap gap-2">
                  <Select
                    aria-label="Filter by stage"
                    value={stage}
                    onChange={(event) => setStage(event.target.value as 'all' | DunningStage)}
                    className="w-auto"
                  >
                    <option value="all">All stages</option>
                    {Object.entries(DUNNING_STAGE_LABELS).map(([key, label]) => (
                      <option key={key} value={key}>
                        {label}
                      </option>
                    ))}
                  </Select>
                  <Select
                    aria-label="Filter by promise state"
                    value={promiseState}
                    onChange={(event) =>
                      setPromiseState(event.target.value as 'all' | 'open' | 'broken' | 'kept')
                    }
                    className="w-auto"
                  >
                    <option value="all">Any promise state</option>
                    <option value="open">Open promise</option>
                    <option value="broken">Broken promise</option>
                    <option value="kept">Kept promise</option>
                  </Select>
                </div>
              }
              bodyClassName="p-0"
            >
              <DataTable
                caption="Overdue invoices and their collection status"
                rows={items}
                getRowKey={(row) => row.invoiceId}
                columns={[
                  {
                    key: 'invoice',
                    header: 'Invoice',
                    render: (row) => (
                      <Link to={`/${organizationId}/invoices/${row.invoiceId}`} className="font-medium">
                        {row.invoiceNumber}
                      </Link>
                    ),
                  },
                  {
                    key: 'customer',
                    header: 'Customer',
                    render: (row) => (
                      <div>
                        <p>{row.customerName}</p>
                        {row.customerEmail ? (
                          <p className="text-xs text-ink-subtle">{row.customerEmail}</p>
                        ) : null}
                      </div>
                    ),
                  },
                  {
                    key: 'overdue',
                    header: 'Overdue',
                    render: (row) => (
                      <div>
                        <p className="tabular font-medium">{row.daysOverdue} day(s)</p>
                        <p className="text-xs text-ink-subtle">due {formatDate(row.dueDate)}</p>
                      </div>
                    ),
                  },
                  {
                    key: 'balance',
                    header: 'Balance',
                    align: 'right',
                    render: (row) => (
                      <span className="tabular font-medium">{formatMoney(row.balanceMinor, row.currency)}</span>
                    ),
                  },
                  {
                    key: 'stage',
                    header: 'Stage',
                    render: (row) => (
                      <Badge tone={STAGE_TONES[row.stage]}>{row.stageLabel.split(' (')[0]}</Badge>
                    ),
                  },
                  {
                    key: 'contact',
                    header: 'Last contact',
                    render: (row) =>
                      row.lastAction ? (
                        <div>
                          <p>{row.lastAction.kindLabel}</p>
                          <p className="text-xs text-ink-subtle">
                            {row.contactedDaysAgo === 0 ? 'today' : `${row.contactedDaysAgo} day(s) ago`}
                          </p>
                        </div>
                      ) : (
                        <span className="text-ink-subtle">Never</span>
                      ),
                  },
                  {
                    key: 'promise',
                    header: 'Promise',
                    render: (row) =>
                      row.openPromise ? (
                        <div>
                          <p className="tabular font-medium">
                            {formatMoney(row.openPromise.promiseAmountMinor, row.currency)}
                          </p>
                          <p className="text-xs text-ink-subtle">
                            by {formatDate(row.openPromise.promiseDate)}
                          </p>
                        </div>
                      ) : row.lastPromise ? (
                        <Badge tone={PROMISE_TONES[row.lastPromise.state].tone}>
                          {PROMISE_TONES[row.lastPromise.state].label}
                        </Badge>
                      ) : (
                        <span className="text-ink-subtle">None</span>
                      ),
                  },
                  {
                    key: 'action',
                    header: '',
                    align: 'right',
                    render: (row) => (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={!canEdit}
                        title={canEdit ? undefined : 'Your role cannot record collection actions.'}
                        onClick={() => openActionDialog(row)}
                      >
                        Log action
                      </Button>
                    ),
                  },
                ]}
                empty={
                  <EmptyState
                    title="Nothing overdue"
                    description="Every sent invoice is either paid or not yet due. New overdue invoices appear here automatically."
                  />
                }
              />
            </Card>
          ) : (
            <Card
              title="Promises to pay"
              description="A promise is kept when the balance really dropped by the promised amount, broken once its date passes, and cancelled only on purpose."
              actions={
                <Select
                  aria-label="Filter promises"
                  value={promiseFilter}
                  onChange={(event) =>
                    setPromiseFilter(event.target.value as 'open' | 'kept' | 'broken' | 'cancelled')
                  }
                  className="w-auto"
                >
                  <option value="open">Open</option>
                  <option value="broken">Broken</option>
                  <option value="kept">Kept</option>
                  <option value="cancelled">Cancelled</option>
                </Select>
              }
              bodyClassName="p-0"
            >
              {promises.isLoading ? (
                <Skeleton className="m-4 h-32" />
              ) : promises.error || !promises.data ? (
                <div className="p-4">
                  <ErrorState
                    message="The promise list could not be loaded."
                    onRetry={() => void promises.refetch()}
                  />
                </div>
              ) : (
                <DataTable
                  caption="Promises to pay"
                  rows={promises.data.items}
                  getRowKey={(row) => row.actionId}
                  columns={[
                    {
                      key: 'invoice',
                      header: 'Invoice',
                      render: (row) => (
                        <Link to={`/${organizationId}/invoices/${row.invoiceId}`} className="font-medium">
                          {row.invoiceNumber}
                        </Link>
                      ),
                    },
                    { key: 'customer', header: 'Customer', render: (row) => row.customerName },
                    {
                      key: 'amount',
                      header: 'Promised',
                      align: 'right',
                      render: (row) => (
                        <span className="tabular">{formatMoney(row.promiseAmountMinor, row.currency)}</span>
                      ),
                    },
                    {
                      key: 'date',
                      header: 'Promised date',
                      render: (row) => (
                        <div>
                          <p>{formatDate(row.promiseDate)}</p>
                          <p className="text-xs text-ink-subtle">
                            {row.state === 'open'
                              ? row.daysUntilDue === 0
                                ? 'due today'
                                : `${row.daysUntilDue} day(s) left`
                              : row.state}
                          </p>
                        </div>
                      ),
                    },
                    {
                      key: 'balance',
                      header: 'Balance now',
                      align: 'right',
                      render: (row) => (
                        <span className="tabular">{formatMoney(row.currentBalanceMinor, row.currency)}</span>
                      ),
                    },
                    {
                      key: 'state',
                      header: 'State',
                      render: (row) => (
                        <Badge tone={PROMISE_TONES[row.state].tone}>{PROMISE_TONES[row.state].label}</Badge>
                      ),
                    },
                    {
                      key: 'actions',
                      header: '',
                      align: 'right',
                      render: (row) =>
                        row.state === 'open' ? (
                          <div className="flex justify-end gap-1.5">
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={!canEdit}
                              onClick={() =>
                                resolvePromise.mutate({ actionId: row.actionId, resolution: 'broken' })
                              }
                            >
                              Mark broken
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={!canEdit}
                              onClick={() =>
                                resolvePromise.mutate({ actionId: row.actionId, resolution: 'cancelled' })
                              }
                            >
                              Cancel
                            </Button>
                          </div>
                        ) : (
                          <span className="text-xs text-ink-subtle">{row.resolutionNote ?? ''}</span>
                        ),
                    },
                  ]}
                  empty={
                    <EmptyState
                      title="No promises in this state"
                      description="Promises are recorded from the worklist with “Log action → Promise to pay”."
                    />
                  }
                />
              )}
            </Card>
          )}
        </>
      )}

      <Modal
        open={target !== null}
        onClose={() => setTarget(null)}
        title="Log a collection action"
        description={
          target
            ? `${target.invoiceNumber} · ${target.customerName} · ${formatMoney(target.balanceMinor, target.currency)} outstanding`
            : undefined
        }
        footer={
          <>
            <Button variant="ghost" onClick={() => setTarget(null)} disabled={recordAction.isPending}>
              Cancel
            </Button>
            <Button
              variant="primary"
              loading={recordAction.isPending}
              onClick={() => {
                setFormError(null);
                recordAction.mutate();
              }}
            >
              Record action
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <Field label="Action">
            {({ id }) => (
              <Select
                id={id}
                value={form.kind}
                onChange={(event) => setForm((value) => ({ ...value, kind: event.target.value as CollectionActionKind }))}
              >
                {COLLECTION_ACTION_KINDS.map((kind) => (
                  <option key={kind} value={kind}>
                    {COLLECTION_ACTION_KIND_LABELS[kind]}
                  </option>
                ))}
              </Select>
            )}
          </Field>

          {form.kind === 'promise' ? (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={`Promised amount (${target?.currency ?? ''})`} required>
                {({ id }) => (
                  <Input
                    id={id}
                    inputMode="decimal"
                    placeholder="0.00"
                    value={form.amount}
                    onChange={(event) => setForm((value) => ({ ...value, amount: event.target.value }))}
                  />
                )}
              </Field>
              <Field label="Promised date" required>
                {({ id }) => (
                  <Input
                    id={id}
                    type="date"
                    min={todayIso()}
                    value={form.date}
                    onChange={(event) => setForm((value) => ({ ...value, date: event.target.value }))}
                  />
                )}
              </Field>
            </div>
          ) : null}

          <Field label="Note" hint={form.kind === 'note' ? 'Required for a note.' : 'Optional context for the next person.'}>
            {({ id }) => (
              <Textarea
                id={id}
                rows={3}
                maxLength={2000}
                value={form.note}
                onChange={(event) => setForm((value) => ({ ...value, note: event.target.value }))}
              />
            )}
          </Field>

          {formError ? (
            <p role="alert" className="rounded-lg border border-danger/30 bg-danger-soft px-3 py-2 text-[13px] text-danger">
              {formError}
            </p>
          ) : null}
        </div>
      </Modal>
    </>
  );
}
