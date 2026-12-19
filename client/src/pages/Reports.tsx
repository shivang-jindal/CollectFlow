import type { KeyboardEvent } from 'react';
import { useState } from 'react';
import { useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';

import { BarChart, CurrencyAmounts, DataTable, DefinitionList, ProportionBars } from '../components/patterns';
import { Button, Card, EmptyState, ErrorState, Field, Input, PageHeader, Select, TableSkeleton } from '../components/ui';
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
  const [tab, setTab] = useState<'receivables' | 'collections' | 'cashFlow'>('receivables');
  const [from, setFrom] = useState(addDaysIso(todayIso(), -180));
  const [to, setTo] = useState(todayIso());
  const [exportError, setExportError] = useState<string | null>(null);
  const [exporting, setExporting] = useState<'invoices' | 'aging' | 'promises' | null>(null);

  const runExport = (dataset: 'invoices' | 'aging' | 'promises', fileName: string) => {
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

  const tabs = ['receivables', 'collections', 'cashFlow'] as const;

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
              <Button
                variant="secondary"
                loading={exporting === 'promises'}
                disabled={exporting !== null}
                onClick={() => runExport('promises', 'promises.csv')}
              >
                Export promises CSV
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
            {key === 'receivables' ? 'Accounts receivable' : key === 'collections' ? 'Collections' : 'Cash flow'}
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
      ) : tab === 'collections' ? (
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
      ) : (
        <CashFlowPanel organizationId={organizationId ?? ''} />
      )}
      </div>
    </>
  );
}

interface CashFlowForecast {
  asOf: string;
  horizonWeeks: number;
  weeks: Array<{
    weekStart: string;
    weekEnd: string;
    currency: string;
    expectedMinor: number;
    promisedMinor: number;
    invoiceCount: number;
  }>;
  beyondHorizonByCurrency: Array<{ currency: string; amountMinor: number }>;
  openByCurrency: Array<{ currency: string; amountMinor: number }>;
  atRiskByCurrency: Array<{ currency: string; amountMinor: number }>;
  promiseReliability: { rate: number; kept: number; broken: number; source: 'history' | 'default' };
  customerLateness: Array<{
    customerId: string;
    customerName: string;
    medianDaysLate: number;
    settledInvoices: number;
  }>;
  assumptions: string[];
}

function shortDay(iso: string): string {
  const date = new Date(`${iso}T00:00:00Z`);
  return new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: 'short', timeZone: 'UTC' }).format(date);
}

function CashFlowPanel({ organizationId }: { organizationId: string }) {
  const [weeks, setWeeks] = useState(8);

  const forecast = useQuery({
    queryKey: ['cash-flow', organizationId, weeks],
    queryFn: () => api.get<CashFlowForecast>(`/${organizationId}/reports/cash-flow?weeks=${weeks}`),
    enabled: Boolean(organizationId),
  });

  if (forecast.isLoading) {
    return (
      <Card>
        <TableSkeleton rows={5} columns={3} />
      </Card>
    );
  }
  if (forecast.error || !forecast.data) {
    return (
      <ErrorState
        message="The cash-flow forecast could not be loaded."
        onRetry={() => void forecast.refetch()}
      />
    );
  }

  const data = forecast.data;
  const currencies = [...new Set(data.weeks.map((row) => row.currency))].sort();
  const reliability = data.promiseReliability;

  return (
    <div className="space-y-4">
      <Card
        title="Expected cash inflow"
        description={`Forecast from open invoices as of ${data.asOf}. Each invoice is weighted by its aging and placed in the week it is expected to be paid.`}
        actions={
          <Field label="Horizon" className="w-40">
            {({ id }) => (
              <Select id={id} value={weeks} onChange={(event) => setWeeks(Number(event.target.value))}>
                <option value={4}>4 weeks</option>
                <option value={8}>8 weeks</option>
                <option value={12}>12 weeks</option>
                <option value={26}>26 weeks</option>
              </Select>
            )}
          </Field>
        }
      >
        <div className="mb-4 grid gap-4 sm:grid-cols-3">
          <div>
            <p className="text-[13px] font-medium text-ink-muted">Open balance</p>
            <CurrencyAmounts amounts={data.openByCurrency} format={formatMoney} emptyLabel="Nothing open" />
          </div>
          <div>
            <p className="text-[13px] font-medium text-ink-muted">90+ days overdue (at risk)</p>
            <CurrencyAmounts amounts={data.atRiskByCurrency} format={formatMoney} emptyLabel="Nothing at risk" />
          </div>
          <div>
            <p className="text-[13px] font-medium text-ink-muted">Promise reliability</p>
            <p className="tabular text-lg font-semibold text-ink">{Math.round(reliability.rate * 100)}%</p>
            <p className="text-xs text-ink-subtle">
              {reliability.source === 'history'
                ? `${reliability.kept} kept of ${reliability.kept + reliability.broken} resolved`
                : 'Default until three promises are resolved'}
            </p>
          </div>
        </div>

        {currencies.length === 0 ? (
          <EmptyState
            title="No open invoices to forecast"
            description="Send an invoice and its expected payment appears here, grouped by currency."
          />
        ) : (
          <div className="space-y-6">
            {currencies.map((currency) => {
              const rows = data.weeks.filter((row) => row.currency === currency);
              return (
                <div key={currency}>
                  <h3 className="mb-2">
                    {currency}
                    {data.beyondHorizonByCurrency
                      .filter((entry) => entry.currency === currency)
                      .map((entry) => (
                        <span key={entry.currency} className="ml-2 text-xs font-normal text-ink-subtle">
                          {formatMoney(entry.amountMinor, currency)} expected after the horizon
                        </span>
                      ))}
                  </h3>
                  <BarChart
                    label={`Expected cash inflow per week in ${currency}`}
                    data={rows.map((row) => ({
                      label: `${shortDay(row.weekStart)} – ${shortDay(row.weekEnd)}`,
                      valueMinor: row.expectedMinor,
                      currency,
                      ...(row.promisedMinor > 0
                        ? { meta: `${formatMoney(row.promisedMinor, currency)} promised` }
                        : {}),
                    }))}
                    format={formatMoney}
                    emptyMessage="No expected inflow in this horizon."
                  />
                </div>
              );
            })}
          </div>
        )}
      </Card>

      {data.customerLateness.length > 0 ? (
        <Card title="Customer payment behaviour" description="Median days after the due date each customer actually paid.">
          <DataTable
            caption="Customer payment lateness"
            rows={data.customerLateness}
            getRowKey={(row) => row.customerId}
            columns={[
              { key: 'name', header: 'Customer', render: (row) => row.customerName },
              {
                key: 'late',
                header: 'Median lateness',
                align: 'right',
                render: (row) => (
                  <span className="tabular">
                    {row.medianDaysLate > 0 ? `+${row.medianDaysLate}` : row.medianDaysLate} day(s)
                  </span>
                ),
              },
              { key: 'settled', header: 'Paid invoices used', align: 'right', render: (row) => String(row.settledInvoices) },
            ]}
          />
        </Card>
      ) : null}

      <Card title="How this forecast is built">
        <ul className="list-disc space-y-1 pl-5 text-[13px] text-ink-muted">
          {data.assumptions.map((assumption) => (
            <li key={assumption}>{assumption}</li>
          ))}
        </ul>
      </Card>
    </div>
  );
}