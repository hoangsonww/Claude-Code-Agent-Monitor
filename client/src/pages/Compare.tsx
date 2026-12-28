/**
 * @file Compare.tsx
 * @description Side-by-side comparison of two to four sessions. The compared ids
 * live in the URL (`/compare?ids=a,b`) so a comparison can be bookmarked or shared.
 * Everything is composed client-side from the per-session detail, stats, and cost
 * endpoints. With exactly two sessions, the second column shows its difference
 * from the first.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { useTranslation } from "react-i18next";
import { ArrowLeft, Columns2, RefreshCw, X } from "lucide-react";
import { api } from "../lib/api";
import { useDataScope } from "../lib/dataScope";
import { EmptyState } from "../components/EmptyState";
import { Skeleton } from "../components/Skeleton";
import { SessionStatusBadge } from "../components/StatusBadge";
import { fmt, fmtCost, formatDateTime, formatModelName, formatMs } from "../lib/format";
import { MAX_COMPARED_SESSIONS, formatCompareIds, parseCompareIds } from "../lib/sessionCompare";
import { effectiveSessionStatus, sessionAwaitingReason } from "../lib/types";
import type { CostResult, Session, SessionStats } from "../lib/types";

/** Tools listed in the frequency section, ranked by calls across every column. */
const MAX_TOOLS = 12;

/** Everything one column needs. `cost` is null when only the pricing call failed. */
interface ComparedSession {
  session: Session;
  stats: SessionStats;
  cost: CostResult | null;
}

/** One column: a loaded session, or null when it could not be loaded. */
interface Column {
  id: string;
  data: ComparedSession | null;
}

/** A numeric row of the comparison table. */
interface MetricRow {
  key: string;
  value: (data: ComparedSession) => number | null;
  format: (value: number) => string;
  /** True when the value is only a lower bound; it is then labelled and never compared. */
  incomplete?: (data: ComparedSession) => boolean;
}

/** Elapsed time of a session; a session that is still open counts up to now. */
function sessionDurationMs({ session }: ComparedSession): number {
  const end = session.ended_at ? new Date(session.ended_at).getTime() : Date.now();
  return Math.max(0, end - new Date(session.started_at).getTime());
}

/** Distinct models that recorded usage, falling back to the session's own model. */
function sessionModels({ session, cost }: ComparedSession): string[] {
  const used = [...new Set(cost?.breakdown.map((row) => row.model) ?? [])];
  const models = used.length > 0 ? used : session.model ? [session.model] : [];
  return models.map((model) => formatModelName(model) ?? model);
}

const METRICS: MetricRow[] = [
  {
    key: "cost",
    value: ({ cost }) => cost?.total_cost ?? null,
    format: fmtCost,
    // Usage without a pricing rule counts as $0, which would read as a saving.
    incomplete: ({ cost }) => (cost?.unpriced_models?.length ?? 0) > 0,
  },
  { key: "duration", value: sessionDurationMs, format: formatMs },
  { key: "inputTokens", value: ({ stats }) => stats.tokens.input_tokens, format: fmt },
  { key: "outputTokens", value: ({ stats }) => stats.tokens.output_tokens, format: fmt },
  { key: "cacheRead", value: ({ stats }) => stats.tokens.cache_read_tokens, format: fmt },
  { key: "cacheWrite", value: ({ stats }) => stats.tokens.cache_write_tokens, format: fmt },
  { key: "agents", value: ({ stats }) => stats.agents.total, format: fmt },
  { key: "subagents", value: ({ stats }) => stats.agents.subagent, format: fmt },
  { key: "errors", value: ({ stats }) => stats.error_count, format: fmt },
];

/** Load one column. A session outside the active data scope answers 404 and yields null. */
async function loadColumn(id: string): Promise<Column> {
  const [detail, stats, cost] = await Promise.allSettled([
    api.sessions.get(id),
    api.sessions.stats(id),
    api.pricing.sessionCost(id),
  ]);
  if (detail.status === "rejected" || stats.status === "rejected") return { id, data: null };
  return {
    id,
    data: {
      session: detail.value.session,
      stats: stats.value,
      cost: cost.status === "fulfilled" ? cost.value : null,
    },
  };
}

/** Signed change from the first column, with a percentage when the baseline is not zero. */
function Delta({
  from,
  to,
  format,
}: {
  /** Value in the first column. */
  from: number;
  /** Value in the second column. */
  to: number;
  /** Formatter of the metric, applied to the absolute change. */
  format: (value: number) => string;
}) {
  const change = to - from;
  if (change === 0) return null;
  const sign = change > 0 ? "+" : "-";
  const percent = from > 0 ? ` (${sign}${Math.round((Math.abs(change) / from) * 100)}%)` : "";
  return (
    <span className={`ml-2 text-xs ${change > 0 ? "text-amber-400" : "text-emerald-400"}`}>
      {`${sign}${format(Math.abs(change))}${percent}`}
    </span>
  );
}

/**
 * Compare page (`/compare?ids=…`): cost, duration, tokens, agents, errors, models, status, and
 * tool usage of up to four sessions in parallel columns. A session that cannot be loaded keeps its
 * column with an explanation, so one stale id never hides the others.
 */
export function Compare() {
  const { t } = useTranslation("sessions");
  const [searchParams, setSearchParams] = useSearchParams();
  const ids = useMemo(() => parseCompareIds(searchParams.get("ids")), [searchParams]);
  const [scope] = useDataScope();
  const [loadedColumns, setLoadedColumns] = useState<Column[]>([]);
  const [loading, setLoading] = useState(true);
  // Only the latest request may commit: ids and scope can change mid-flight.
  const requestRef = useRef(0);

  const load = useCallback(async () => {
    const request = ++requestRef.current;
    setLoading(true);
    const loaded = await Promise.all(ids.map(loadColumn));
    if (request !== requestRef.current) return;
    setLoadedColumns(loaded);
    setLoading(false);
    // `scope` is a dep so a data-scope change re-fetches; the api layer injects it.
  }, [ids, scope]);

  useEffect(() => {
    void load();
    return () => {
      requestRef.current += 1;
    };
  }, [load]);

  const removeSession = (id: string) => {
    setSearchParams(
      { ids: formatCompareIds(ids.filter((other) => other !== id)) },
      { replace: true }
    );
  };

  // Show only what the URL asks for: loaded columns can still belong to the previous ids.
  const columns = ids.flatMap((id) => loadedColumns.find((column) => column.id === id) ?? []);
  const [first, second] = columns;
  const baseline = columns.length === 2 && first?.data && second?.data ? first.data : null;

  const toolCounts = columns.map(
    ({ data }) => new Map(data?.stats.tools_used.map((tool) => [tool.tool_name, tool.count]) ?? [])
  );
  const toolTotals = new Map<string, number>();
  for (const counts of toolCounts) {
    for (const [name, count] of counts) toolTotals.set(name, (toolTotals.get(name) ?? 0) + count);
  }
  const tools = [...toolTotals]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_TOOLS)
    .map(([name]) => name);
  const maxToolCount = Math.max(1, ...toolCounts.flatMap((counts) => [...counts.values()]));

  const rowHeader = "px-5 py-3 text-left text-xs font-medium text-gray-500 whitespace-nowrap";
  const cell = "px-5 py-3 text-sm text-gray-300";

  return (
    <div className="animate-fade-in">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-8">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-accent/15 flex items-center justify-center">
            <Columns2 className="w-4.5 h-4.5 text-accent" />
          </div>
          <div>
            <h1 className="text-lg font-semibold text-gray-100">{t("compare.title")}</h1>
            <Link
              to="/sessions"
              className="inline-flex items-center gap-1 text-xs text-gray-500 hover:text-gray-300"
            >
              <ArrowLeft className="w-3 h-3" /> {t("detail.backToSessions")}
            </Link>
          </div>
        </div>
        {ids.length >= 2 && (
          <button type="button" onClick={() => void load()} className="btn-ghost flex-shrink-0">
            <RefreshCw className="w-4 h-4" /> {t("common:refresh")}
          </button>
        )}
      </div>

      {ids.length < 2 ? (
        <EmptyState
          icon={Columns2}
          title={t("compare.emptyTitle")}
          description={t("compare.emptyDescription", { max: MAX_COMPARED_SESSIONS })}
        />
      ) : columns.length < ids.length ? (
        <div className="card p-5 space-y-4" aria-busy="true">
          {METRICS.map((metric) => (
            <Skeleton key={metric.key} className="h-5 w-full" />
          ))}
        </div>
      ) : (
        <div className="card overflow-x-auto" aria-busy={loading}>
          <table className="w-full" style={{ minWidth: 180 + columns.length * 220 }}>
            <thead>
              <tr className="border-b border-border align-top">
                <th scope="col" className={rowHeader}>
                  {t("tableSession")}
                </th>
                {columns.map(({ id, data }) => {
                  const name = data?.session.name || `${t("defaultName")}${id.slice(0, 8)}`;
                  return (
                    <th key={id} scope="col" className="px-5 py-3 text-left font-normal">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          {data ? (
                            <Link
                              to={`/sessions/${encodeURIComponent(id)}`}
                              className="text-sm font-medium text-gray-200 hover:text-accent break-words"
                            >
                              {name}
                            </Link>
                          ) : (
                            <span className="text-sm font-medium text-gray-400">{name}</span>
                          )}
                          <p className="mt-0.5 text-[11px] text-gray-500">
                            {data
                              ? formatDateTime(data.session.started_at)
                              : t("compare.unavailable")}
                          </p>
                          {data?.session.cwd && (
                            <p className="mt-0.5 font-mono text-[11px] text-gray-600 break-all">
                              {data.session.cwd}
                            </p>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => removeSession(id)}
                          aria-label={t("compare.remove", { name })}
                          title={t("compare.remove", { name })}
                          className="shrink-0 rounded p-1 text-gray-500 hover:bg-surface-3 hover:text-gray-200"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              <tr>
                <th scope="row" className={rowHeader}>
                  {t("tableStatus")}
                </th>
                {columns.map(({ id, data }) => (
                  <td key={id} className={cell}>
                    {data ? (
                      <SessionStatusBadge
                        status={effectiveSessionStatus(data.session)}
                        reason={sessionAwaitingReason(data.session)}
                        provider={data.session.provider}
                      />
                    ) : (
                      "-"
                    )}
                  </td>
                ))}
              </tr>
              <tr>
                <th scope="row" className={rowHeader}>
                  {t("compare.models")}
                </th>
                {columns.map(({ id, data }) => (
                  <td key={id} className={cell}>
                    {(data && sessionModels(data).join(", ")) || "-"}
                  </td>
                ))}
              </tr>
              {METRICS.map((metric) => {
                const from =
                  baseline && !metric.incomplete?.(baseline) ? metric.value(baseline) : null;
                return (
                  <tr key={metric.key}>
                    <th scope="row" className={rowHeader}>
                      {t(`compare.${metric.key}`)}
                    </th>
                    {columns.map(({ id, data }, index) => {
                      const value = data ? metric.value(data) : null;
                      const incomplete = data !== null && metric.incomplete?.(data);
                      return (
                        <td key={id} className={`${cell} font-mono`}>
                          {value === null ? "-" : metric.format(value)}
                          {incomplete ? (
                            <span className="ml-2 font-sans text-xs text-amber-400">
                              {t("compare.unpriced")}
                            </span>
                          ) : (
                            index === 1 &&
                            from !== null &&
                            value !== null && (
                              <Delta from={from} to={value} format={metric.format} />
                            )
                          )}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
              {tools.length > 0 && (
                <tr>
                  <th
                    scope="colgroup"
                    colSpan={columns.length + 1}
                    className="bg-surface-2/40 px-5 py-2 text-left text-[11px] font-semibold uppercase tracking-wider text-gray-500"
                  >
                    {t("compare.toolCalls")}
                  </th>
                </tr>
              )}
              {tools.map((tool) => (
                <tr key={tool}>
                  <th scope="row" className={`${rowHeader} font-mono`}>
                    {tool}
                  </th>
                  {columns.map(({ id, data }, index) => {
                    const count = toolCounts[index]?.get(tool) ?? 0;
                    return (
                      <td key={id} className={`${cell} font-mono`}>
                        {data ? (
                          <div className="flex items-center gap-3">
                            <span className="w-12 shrink-0">{fmt(count)}</span>
                            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-surface-3/60">
                              <div
                                className="h-full rounded-full bg-accent"
                                style={{ width: `${(count / maxToolCount) * 100}%` }}
                              />
                            </div>
                          </div>
                        ) : (
                          "-"
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
