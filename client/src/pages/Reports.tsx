import type { KeyboardEvent } from 'react';
import { useState } from 'react';
import { useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';

import { BarChart, DataTable, DefinitionList, ProportionBars } from '../components/patterns';
import { Button, Card, EmptyState, ErrorState, Field, Input, PageHeader, TableSkeleton } from '../components/ui';
import { api, apiDownload, ApiError } from '../lib/api';
import { addDaysIso, formatMoney, todayIso } from '../lib/format';
import { usePermission } from '../lib/session';

interface ReceivablesReport {
  asOf: string;
  totalsByCurrency: Array<{ currency: string; amountMinor: number }>;
  buckets: Array<{
    bucket: string;
    label: string;
    currency: string | null;
    amountMinor: number;
    invoiceCount: number;
  }>;
  byCustomer: Array<{
    customerId: string;
    customerName: string;
    currency: string;
    amountMinor: number;
    oldestDueDate: string | null;
  }>;
  excluded: { voidInvoices: number };
}

interface CollectionsReport {
  range: { from: string; to: string };
  byMonth: Array<{ month: string; currency: string; amountMinor: number; count: number }>;
  byMethod: Array<{ method: string; currency: string; amountMinor: number; count: number }>;
  invoiceStatusCounts: Array<{ status: string; count: number }>;
  customerBalances: Array<{ customerId: string; customerName: string; currency: string; outstandingMinor: number }>;
  notes: string[];
}

export function ReportsPage() {
  const { organizationId } = useParams();
  const canExport = usePermission('report.export');
  const [tab, setTab] = useState<'receivables' | 'collections'>('receivables');
  const [from, setFrom] = useState(addDaysIso(todayIso(), -180));
  const [to, setTo] = useState(todayIso());
  const [exportError, setExportError] = useState<string | null>(null);
  const [exporting, setExporting] = useState<'invoices' | 'aging' | null>(null);

  const runExport = (dataset: 'invoices' | 'aging', fileName: string) => {
    setExportError(null);
    setExporting(dataset);
    void apiDownload(`/${organizationId}/exports`, fileName, 'POST', { dataset, filters: {} })
      .catch((error: unknown) =>
        setExportError(error instanceof ApiError ? error.message : 'The export could not be generated.'),
      )
      .finally(() => setExporting(null));
  };

  const receivables = useQuery({
    queryKey: ['receivables', organizationId],
    queryFn: () => api.get<ReceivablesReport>(`/${organizationId}/reports/receivables`),
    enabled: Boolean(organizationId) && tab === 'receivables',
  });

  const rangeInvalid = from > to;

  const collections = useQuery({
    queryKey: ['collections', organizationId, from, to],
    queryFn: () => api.get<CollectionsReport>(`/${organizationId}/reports/collections?from=${from}&to=${to}`),
    enabled: Boolean(organizationId) && tab === 'collections' && !rangeInvalid,
  });

  const tabs = ['receivables', 'collections'] as const;

  const onTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    const index = tabs.indexOf(tab);
    const next = tabs[(index + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length]!;
    setTab(next);
    document.getElementById(`report-tab-${next}`)?.focus();
  };

  const receivableCurrencies = new Set(
    (receivables.data?.buckets ?? [])
      .map((bucket) => bucket.currency)
      .filter((currency): currency is string => Boolean(currency)),
  );

  return (
    <>
      <PageHeader
        title="Reports"
        description="Every figure comes from persisted records. Void invoices are excluded and currencies are never mixed."
        actions={
          canExport ? (
            <div className="flex flex-wrap gap-2">
              <Button
                loading={exporting === 'invoices'}
                disabled={exporting !== null}
                onClick={() => runExport('invoices', 'invoices.csv')}
              >
                Export invoices CSV
              </Button>
              <Button
                variant="secondary"
                loading={exporting === 'aging'}
                disabled={exporting !== null}
                onClick={() => runExport('aging', 'aging.csv')}
              >
                Export aging CSV
              </Button>
            </div>
          ) : null
        }
      />

      {exportError ? (
        <p role="alert" className="mb-4 rounded-lg border border-danger/30 bg-danger-soft px-3 py-2 text-[13px] text-danger">
          {exportError}
        </p>
      ) : null}

      <div
        className="mb-4 flex gap-1 rounded-lg border border-line bg-surface-raised p-1"
        role="tablist"
        aria-label="Report type"
        onKeyDown={onTabKeyDown}
      >
        {tabs.map((key) => (
          <button
            key={key}
            id={`report-tab-${key}`}
            role="tab"
            type="button"
            aria-selected={tab === key}
            aria-controls={`report-panel-${key}`}
            tabIndex={tab === key ? 0 : -1}
            className={`flex-1 rounded-md px-3 py-1.5 text-[13px] font-medium ${
              tab === key ? 'bg-accent text-on-accent' : 'text-ink-muted hover:bg-surface-sunken'
            }`}
            onClick={() => setTab(key)}
          >
            {key === 'receivables' ? 'Accounts receivable' : 'Collections'}
          </button>
        ))}
      </div>

      <div role="tabpanel" id={`report-panel-${tab}`} aria-labelledby={`report-tab-${tab}`}>
      {tab === 'receivables' ? (
        receivables.isLoading ? (
          <Card>
            <TableSkeleton rows={5} columns={4} />
          </Card>
        ) : receivables.error || !receivables.data ? (
          <ErrorState message="The receivables report could not be loaded." onRetry={() => void receivables.refetch()} />
        ) : (
          <div className="space-y-4">
            <Card
            title="Aging"
            description={`As of ${receivables.data.asOf}. Buckets are calculated from each invoice due date and reported per currency.`}
          >
            {receivableCurrencies.size > 1 ? (
              <p className="mb-3 rounded-lg border border-line bg-surface-sunken px-3 py-2 text-[13px] text-ink-muted">
                This report mixes {receivableCurrencies.size} currencies. CollectFlow stores no exchange rates,
                so amounts are never converted or added together.
              </p>
            ) : null}
              <ProportionBars
                data={receivables.data.buckets
                  .filter((bucket) => bucket.currency !== null)
                  .map((bucket) => ({
                    label: `${bucket.label} (${bucket.invoiceCount})`,
                    amountMinor: bucket.amountMinor,
                    currency: bucket.currency ?? 'USD',
                    detail:
                      receivableCurrencies.size > 1
                        ? 'Proportions are per currency; they are not comparable across currencies.'
                        : undefined,
                  }))}
                format={formatMoney}
              />
              <div className="mt-4 border-t border-line pt-3 text-[13px] text-ink-muted">
                {receivables.data.totalsByCurrency.length === 0 ? (
                  'Nothing is outstanding right now.'
                ) : (
                  <ul className="flex flex-wrap gap-4">
                    {receivables.data.totalsByCurrency.map((entry) => (
                      <li key={entry.currency}>
                        Total outstanding:{' '}
                        <strong className="tabular text-ink">{formatMoney(entry.amountMinor, entry.currency)}</strong>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </Card>

            <Card title="Balance by customer">
              <DataTable
                caption="Outstanding balance by customer"
                rows={receivables.data.byCustomer}
                getRowKey={(row) => `${row.customerId}-${row.currency}`}
                columns={[
                  { key: 'customer', header: 'Customer', render: (row) => row.customerName },
                  {
                    key: 'currency',
                    header: 'Currency',
                    render: (row) => row.currency,
                  },
                  {
                    key: 'amount',
                    header: 'Outstanding',
                    align: 'right',
                    render: (row) => <span className="tabular font-medium">{formatMoney(row.amountMinor, row.currency)}</span>,
                  },
                  {
                    key: 'oldest',
                    header: 'Oldest due',
                    render: (row) => row.oldestDueDate ?? 'No due date',
                  },
                ]}
                empty={
                  <EmptyState
                    title="Nothing outstanding"
                    description="No sent or partially paid invoice has an open balance."
                  />
                }
              />
            </Card>

            <Card title="How this report is built">
              <DefinitionList
                items={[
                  {
                    term: 'Included invoices',
                    description: 'Only invoices with status sent or partially paid, and a balance greater than zero.',
                  },
                  {
                    term: 'Excluded',
                    description: `${receivables.data.excluded.voidInvoices} void invoice(s) are excluded from every total.`,
                  },
                  {
                    term: 'Currency handling',
                    description:
                      'Amounts are grouped per currency. CollectFlow stores no exchange rates, so currencies are never converted or added together.',
                  },
                ]}
              />
            </Card>
          </div>
        )
      ) : (
        <div className="space-y-4">
          <Card title="Period">
            <div className="flex flex-wrap items-end gap-3">
              <Field label="From">
                {({ id }) => <Input id={id} type="date" max={to} value={from} onChange={(event) => setFrom(event.target.value)} />}
              </Field>
              <Field
                label="To"
                error={rangeInvalid ? 'The end date must be on or after the start date.' : undefined}
              >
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
            </div>
          </Card>

          {rangeInvalid ? (
            <Card>
              <EmptyState
                title="The date range is invalid"
                description="The start date must be on or before the end date."
                action={
                  <Button
                    variant="secondary"
                    onClick={() => {
                      setFrom(to);
                      setTo(from);
                    }}
                  >
                    Swap dates
                  </Button>
                }
              />
            </Card>
          ) : collections.isLoading ? (
            <Card>
              <TableSkeleton rows={5} columns={3} />
            </Card>
          ) : collections.error || !collections.data ? (
            <ErrorState message="The collections report could not be loaded." onRetry={() => void collections.refetch()} />
          ) : (
            <>
              <Card title="Collected per month">
                <BarChart
                  label="Payments collected per month"
                  data={collections.data.byMonth.map((row) => ({
                    label: row.month,
                    valueMinor: row.amountMinor,
                    currency: row.currency,
                    meta: `${row.count} payment(s)`,
                  }))}
                  format={formatMoney}
                  emptyMessage="No payments were recorded in this period."
                />
              </Card>

              <Card title="Payment methods">
                <DataTable
                  caption="Payments by method"
                  rows={collections.data.byMethod}
                  getRowKey={(row) => `${row.method}-${row.currency}`}
                  columns={[
                    { key: 'method', header: 'Method', render: (row) => <span className="capitalize">{row.method.replace(/_/g, ' ')}</span> },
                    { key: 'count', header: 'Payments', align: 'right', render: (row) => String(row.count) },
                    {
                      key: 'amount',
                      header: 'Amount',
                      align: 'right',
                      render: (row) => <span className="tabular">{formatMoney(row.amountMinor, row.currency)}</span>,
                    },
                  ]}
                  empty={<EmptyState title="No payments in this period" description="Widen the date range to see activity." />}
                />
              </Card>

              <Card title="Notes">
                <ul className="list-disc space-y-1 pl-5 text-[13px] text-ink-muted">
                  {collections.data.notes.map((note) => (
                    <li key={note}>{note}</li>
                  ))}
                </ul>
              </Card>
            </>
          )}
        </div>
      )}
      </div>
    </>
  );
}