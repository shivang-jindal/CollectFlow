import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';

import { DataTable, StatusBadge } from '../components/patterns';
import { Badge, Button, buttonClass, Card, EmptyState, ErrorState, Field, Input, PageHeader } from '../components/ui';
import { api, apiDownload, ApiError } from '../lib/api';
import { addDaysIso, formatDate, formatMoney, todayIso } from '../lib/format';
import { usePermission } from '../lib/session';

interface CustomerDetail {
  customer: {
    id: string;
    name: string;
    legalName: string | null;
    email: string | null;
    phone: string | null;
    taxIdentifier: string | null;
    status: 'active' | 'archived';
    currency: string | null;
    notes: string | null;
    reminderOptOut: boolean;
    billingAddress: Record<string, string> | null;
    createdAt: string;
  };
  invoices: Array<{
    id: string;
    invoiceNumber: string;
    status: string;
    issueDate: string;
    dueDate: string | null;
    currency: string;
    totalMinor: number;
    paidMinor: number;
    balanceMinor: number;
  }>;
  payments: Array<{
    id: string;
    amountMinor: number;
    currency: string;
    method: string;
    status: string;
    source: string;
    paidAt: string;
    reference: string | null;
  }>;
  outstandingByCurrency: Array<{ currency: string; amountMinor: number }>;
  timeline: Array<{ id: string; action: string; createdAt: string }>;
}

interface CustomerStatement {
  range: { from: string; to: string };
  openingByCurrency: Array<{ currency: string; amountMinor: number }>;
  closingByCurrency: Array<{ currency: string; amountMinor: number }>;
  totalsByCurrency: Array<{
    currency: string;
    invoicedMinor: number;
    paidMinor: number;
    adjustedMinor: number;
  }>;
  entries: Array<{
    id: string;
    type: 'invoice' | 'payment' | 'adjustment';
    date: string;
    description: string;
    reference: string | null;
    currency: string;
    debitMinor: number;
    creditMinor: number;
    invoiceId?: string;
    paymentId?: string;
  }>;
  excluded: { voidInvoices: number; draftInvoices: number };
  notes: string[];
}

export function CustomerDetailPage() {
  const { organizationId, customerId } = useParams();
  const canExport = usePermission('report.export');
  const [from, setFrom] = useState(addDaysIso(todayIso(), -90));
  const [to, setTo] = useState(todayIso());
  const [applied, setApplied] = useState({ from: addDaysIso(todayIso(), -90), to: todayIso() });
  const [statementError, setStatementError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);

  const query = useQuery({
    queryKey: ['customer', organizationId, customerId],
    queryFn: () => api.get<CustomerDetail>(`/${organizationId}/customers/${customerId}`),
    enabled: Boolean(organizationId && customerId),
  });

  const statement = useQuery({
    queryKey: ['customer-statement', organizationId, customerId, applied.from, applied.to],
    queryFn: () =>
      api.get<CustomerStatement>(
        `/${organizationId}/customers/${customerId}/statement?from=${applied.from}&to=${applied.to}`,
      ),
    enabled: Boolean(organizationId && customerId),
  });

  const rangeInvalid = from > to;

  const downloadStatement = () => {
    setStatementError(null);
    setDownloading(true);
    void apiDownload(
      `/${organizationId}/customers/${customerId}/statement.csv?from=${applied.from}&to=${applied.to}`,
      'statement.csv',
    )
      .catch((error: unknown) =>
        setStatementError(
          error instanceof ApiError ? error.message : 'The statement could not be downloaded.',
        ),
      )
      .finally(() => setDownloading(false));
  };

  if (query.isLoading) {
    return (
      <>
        <PageHeader title="Customer" />
        <Card>
          <div className="h-32 animate-pulse rounded bg-surface-sunken" />
        </Card>
      </>
    );
  }

  if (query.error || !query.data) {
    return (
      <>
        <PageHeader title="Customer" />
        <ErrorState message="This customer could not be loaded." onRetry={() => void query.refetch()} />
      </>
    );
  }

  const data = query.data;

  return (
    <>
      <PageHeader
        breadcrumb={
          <Link to={`/${organizationId}/customers`} className="no-underline">
            Customers
          </Link>
        }
        title={
          <span className="flex flex-wrap items-center gap-2">
            {data.customer.name}
            {data.customer.status === 'archived' ? <Badge>Archived</Badge> : null}
          </span>
        }
        description={data.customer.legalName ?? undefined}
        actions={
          <Link to={`/${organizationId}/invoices/new`} className={buttonClass({ variant: 'primary' })}>
            New invoice
          </Link>
        }
      />

      <div className="grid gap-4 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-2">
          <Card title="Invoices">
            <DataTable
              caption={`Invoices for ${data.customer.name}`}
              rows={data.invoices}
              getRowKey={(row) => row.id}
              rowHref={(row) => `/${organizationId}/invoices/${row.id}`}
              rowLabel={(row) => row.invoiceNumber}
              columns={[
                {
                  key: 'number',
                  header: 'Invoice',
                  render: (row) => (
                    <Link to={`/${organizationId}/invoices/${row.id}`} className="font-medium no-underline">
                      {row.invoiceNumber}
                    </Link>
                  ),
                },
                { key: 'issueDate', header: 'Issued', render: (row) => formatDate(row.issueDate) },
                { key: 'dueDate', header: 'Due', render: (row) => formatDate(row.dueDate) },
                {
                  key: 'balance',
                  header: 'Balance',
                  align: 'right',
                  render: (row) => <span className="tabular">{formatMoney(row.balanceMinor, row.currency)}</span>,
                },
                { key: 'status', header: 'Status', render: (row) => <StatusBadge status={row.status} /> },
              ]}
              empty={<EmptyState title="No invoices yet" description="Create the first invoice for this customer." />}
            />
          </Card>

          <Card title="Payments">
            <DataTable
              caption={`Payments for ${data.customer.name}`}
              rows={data.payments}
              getRowKey={(row) => row.id}
              columns={[
                { key: 'paidAt', header: 'Paid on', render: (row) => formatDate(row.paidAt) },
                {
                  key: 'method',
                  header: 'Method',
                  render: (row) => (
                    <span className="capitalize">
                      {row.method.replace(/_/g, ' ')}
                      {row.source === 'manual' ? (
                        <span className="ml-1 text-xs text-ink-subtle">(manual)</span>
                      ) : null}
                    </span>
                  ),
                },
                {
                  key: 'amount',
                  header: 'Amount',
                  align: 'right',
                  render: (row) => <span className="tabular">{formatMoney(row.amountMinor, row.currency)}</span>,
                },
                {
                  key: 'status',
                  header: 'Status',
                  render: (row) => (
                    <Badge tone={row.status === 'recorded' ? 'success' : 'warning'}>
                      {row.status.replace(/_/g, ' ')}
                    </Badge>
                  ),
                },
              ]}
              empty={
                <EmptyState
                  title="No payments recorded"
                  description="Record a bank transfer, cash or cheque payment once you have received it."
                />
              }
            />
          </Card>

          <Card
            title="Statement"
            description="Charges and credits in date order, with an opening and closing balance per currency."
            actions={
              canExport ? (
                <Button size="sm" loading={downloading} onClick={downloadStatement}>
                  Download CSV
                </Button>
              ) : null
            }
          >
            <div className="mb-4 flex flex-wrap items-end gap-3">
              <Field label="From">
                {({ id }) => (
                  <Input id={id} type="date" max={to} value={from} onChange={(event) => setFrom(event.target.value)} />
                )}
              </Field>
              <Field label="To" error={rangeInvalid ? 'The start date cannot be after the end date.' : undefined}>
                {({ id, invalid }) => (
                  <Input
                    id={id}
                    invalid={invalid || rangeInvalid}
                    type="date"
                    min={from}
                    value={to}
                    onChange={(event) => setTo(event.target.value)}
                  />
                )}
              </Field>
              <Button
                variant="secondary"
                disabled={rangeInvalid || (from === applied.from && to === applied.to)}
                onClick={() => setApplied({ from, to })}
              >
                {statement.isFetching ? 'Generating…' : 'Generate'}
              </Button>
            </div>

            {statementError ? (
              <p role="alert" className="mb-3 rounded-lg border border-danger/30 bg-danger-soft px-3 py-2 text-[13px] text-danger">
                {statementError}
              </p>
            ) : null}

            {statement.error ? (
              <ErrorState
                message="The statement could not be loaded."
                onRetry={() => void statement.refetch()}
              />
            ) : (
              <>
                <div className="mb-4 grid gap-3 sm:grid-cols-2">
                  <BalanceList
                    label={`Opening balance (${formatDate(applied.from)})`}
                    amounts={statement.data?.openingByCurrency ?? []}
                  />
                  <BalanceList
                    label={`Closing balance (${formatDate(applied.to)})`}
                    amounts={statement.data?.closingByCurrency ?? []}
                  />
                </div>

                <DataTable
                  caption={`Statement entries for ${data.customer.name}`}
                  loading={statement.isLoading}
                  rows={statement.data?.entries ?? []}
                  getRowKey={(row) => row.id}
                  columns={[
                    { key: 'date', header: 'Date', render: (row) => formatDate(row.date) },
                    {
                      key: 'description',
                      header: 'Description',
                      render: (row) => (
                        <span className="capitalize">
                          {row.type} <span className="text-ink-subtle">·</span>{' '}
                          <span className="normal-case">{row.description}</span>
                        </span>
                      ),
                    },
                    {
                      key: 'charge',
                      header: 'Charge',
                      align: 'right',
                      render: (row) =>
                        row.debitMinor ? (
                          <span className="tabular">{formatMoney(row.debitMinor, row.currency)}</span>
                        ) : (
                          '—'
                        ),
                    },
                    {
                      key: 'payment',
                      header: 'Payment',
                      align: 'right',
                      render: (row) =>
                        row.creditMinor ? (
                          <span className="tabular">{formatMoney(row.creditMinor, row.currency)}</span>
                        ) : (
                          '—'
                        ),
                    },
                  ]}
                  empty={
                    <EmptyState
                      title="No activity in this period"
                      description="Widen the date range to see invoices and payments."
                    />
                  }
                />

                {statement.data ? (
                  <p className="mt-3 text-xs text-ink-subtle">
                    {statement.data.excluded.voidInvoices} void and{' '}
                    {statement.data.excluded.draftInvoices} draft invoice(s) are excluded from every
                    figure. Amounts are never converted between currencies.
                  </p>
                ) : null}
              </>
            )}
          </Card>
        </div>

        <div className="space-y-4">
          <Card title="Outstanding balance">
            {data.outstandingByCurrency.length === 0 ? (
              <p className="text-[13px] text-ink-subtle">Nothing outstanding for this customer.</p>
            ) : (
              <ul className="space-y-1">
                {data.outstandingByCurrency.map((entry) => (
                  <li key={entry.currency} className="tabular text-lg font-semibold text-ink">
                    {formatMoney(entry.amountMinor, entry.currency)}
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card title="Details">
            <dl className="space-y-2 text-[13px]">
              <Detail term="Email" value={data.customer.email ?? 'Not provided'} />
              <Detail term="Phone" value={data.customer.phone ?? 'Not provided'} />
              <Detail term="Tax identifier" value={data.customer.taxIdentifier ?? 'Not provided'} />
              <Detail
                term="Billing address"
                value={
                  data.customer.billingAddress
                    ? Object.values(data.customer.billingAddress).join(', ')
                    : 'Not provided'
                }
              />
              <Detail term="Reminders" value={data.customer.reminderOptOut ? 'Opted out' : 'Enabled'} />
              <Detail term="Customer since" value={formatDate(data.customer.createdAt)} />
              {data.customer.notes ? <Detail term="Internal notes" value={data.customer.notes} /> : null}
            </dl>
          </Card>

          <Card title="Activity">
            {data.timeline.length === 0 ? (
              <p className="text-[13px] text-ink-subtle">No recorded activity yet.</p>
            ) : (
              <ol className="space-y-2">
                {data.timeline.map((event) => (
                  <li key={event.id} className="text-[13px]">
                    <span className="capitalize text-ink">{event.action.replace(/[._]/g, ' ')}</span>
                    <span className="ml-2 text-xs text-ink-subtle">{formatDate(event.createdAt)}</span>
                  </li>
                ))}
              </ol>
            )}
          </Card>
        </div>
      </div>
    </>
  );
}

function Detail({ term, value }: { term: string; value: string }) {
  return (
    <div>
      <dt className="text-xs text-ink-subtle">{term}</dt>
      <dd className="text-ink">{value}</dd>
    </div>
  );
}

function BalanceList({
  label,
  amounts,
}: {
  label: string;
  amounts: Array<{ currency: string; amountMinor: number }>;
}) {
  return (
    <div className="rounded-lg border border-line bg-surface-sunken px-3 py-2">
      <p className="text-xs text-ink-subtle">{label}</p>
      {amounts.length === 0 ? (
        <p className="text-[13px] text-ink-subtle">No balance</p>
      ) : (
        <ul className="space-y-0.5">
          {amounts.map((amount) => (
            <li key={amount.currency} className="tabular text-lg font-semibold text-ink">
              {formatMoney(amount.amountMinor, amount.currency)}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}