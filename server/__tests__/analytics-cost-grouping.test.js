/**
 * @file Pricing the grouped token usage behind GET /api/analytics costs the same as pricing every
 * token_usage row: across providers, rate modifiers, date-effective intro rates and data scopes,
 * and for the malformed rows an import can hold: code execution that web requests make free even
 * when another row's counts offset them, negative counters, and 1h cache writes above the total.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

process.env.DASHBOARD_DB_PATH = ":memory:";

const { db } = require("../db");
const { calculateProviderCost } = require("../routes/pricing");
const { readPricingRules } = require("../lib/pricing-rules");
const { tokenUsageForPricing } = require("../lib/scoped-stats");

const insertSession = db.prepare(
  "INSERT INTO sessions (id, name, status, started_at, provider, source) VALUES (?, ?, 'completed', ?, ?, ?)"
);
const insertUsage = db.prepare(
  `INSERT INTO token_usage (
     session_id, model, speed, inference_geo, service_tier, context_size,
     input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens,
     web_search_requests, web_fetch_requests, code_execution_requests, baseline_input
   ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
);

let sessionCount = 0;
function session(startedAt, provider, source, usage) {
  const id = `cost-grouping-${++sessionCount}`;
  insertSession.run(id, id, startedAt, provider, source);
  for (const u of usage) {
    insertUsage.run(
      id,
      u.model,
      u.speed || "standard",
      u.geo || "global",
      u.tier || "standard",
      u.context || "short",
      u.input ?? 120000,
      u.output ?? 8000,
      u.cacheRead ?? 300000,
      u.cacheWrite ?? 40000,
      u.cacheWrite1h ?? 10000,
      u.webSearch || 0,
      u.webFetch || 0,
      u.codeExecution || 0,
      u.baseline || 0
    );
  }
}

// Claude Sonnet 5 on both sides of its intro-rate end date, with rate modifiers,
// and several sessions per day so rows share a pricing key.
for (const day of ["2026-08-30", "2026-08-31", "2026-09-01", "2026-09-02"]) {
  for (let i = 0; i < 3; i++) {
    session(`${day}T0${i}:00:00.000Z`, "claude", i % 2 ? "mac" : "local", [
      { model: "claude-sonnet-5-20260801", input: 100000 + i * 777 },
      { model: "claude-sonnet-5-20260801", speed: "fast", geo: "us", baseline: 5000 },
      { model: "claude-opus-5-5-20261101", tier: "batch", output: 9100 + i },
    ]);
  }
}

// Code execution beyond the free allowance on one row, and on rows of the same
// pricing key whose web search or fetch requests make it free.
session("2026-09-03T00:00:00.000Z", "claude", "local", [
  { model: "claude-opus-5-5-20261101", codeExecution: 20000 },
]);
session("2026-09-03T01:00:00.000Z", "claude", "local", [
  { model: "claude-opus-5-5-20261101", codeExecution: 15000, webSearch: 4 },
]);
session("2026-09-03T02:00:00.000Z", "claude", "mac", [
  { model: "claude-opus-5-5-20261101", codeExecution: 5000, webFetch: 2 },
]);

// A malformed row whose 1h cache writes exceed its total, beside a normal one of
// the same pricing key: the cost functions clamp the 5m remainder per row.
session("2026-09-04T00:00:00.000Z", "claude", "local", [
  { model: "claude-sonnet-5-20260801", cacheWrite: 0, cacheWrite1h: 1000000 },
]);
session("2026-09-04T01:00:00.000Z", "claude", "local", [
  { model: "claude-sonnet-5-20260801", cacheWrite: 1000000, cacheWrite1h: 0 },
]);
// Codex and Cursor price the recorded cache-write total as it is, which only shows with a rate
// card that charges for cache writes.
db.prepare(
  `INSERT INTO gpt_model_pricing (model_pattern, display_name, short_input_per_mtok,
     short_cached_input_per_mtok, short_cache_write_per_mtok, short_output_per_mtok)
   VALUES ('gpt-cache-write-test%', 'GPT cache-write test', 1, 0.1, 2, 8)`
).run();
db.prepare(
  `INSERT INTO cursor_model_pricing (model_pattern, display_name, input_per_mtok,
     cache_write_per_mtok, cache_read_per_mtok, output_per_mtok)
   VALUES ('cursor-cache-write-test%', 'Cursor cache-write test', 1, 3, 0.1, 8)`
).run();
for (const [provider, model] of [
  ["codex", "gpt-cache-write-test-1"],
  ["cursor", "cursor-cache-write-test-1"],
]) {
  session("2026-09-01T06:00:00.000Z", provider, "local", [
    { model, cacheWrite: 0, cacheWrite1h: 1000000 },
  ]);
  session("2026-09-01T07:00:00.000Z", provider, "local", [
    { model, cacheWrite: 1000000, cacheWrite1h: 0 },
  ]);
}

// Rows of one pricing key whose web counts offset each other: each row's web request
// makes its own code execution free, though the summed web counts are zero.
session("2026-09-03T03:00:00.000Z", "claude", "local", [
  { model: "claude-opus-5-5-20261101", codeExecution: 10000, webSearch: 1, webFetch: -1 },
]);
session("2026-09-03T04:00:00.000Z", "claude", "local", [
  { model: "claude-opus-5-5-20261101", codeExecution: 10000, webSearch: -1, webFetch: 1 },
]);
// A negative code-execution count is charged as none, not netted against another row.
session("2026-09-03T05:00:00.000Z", "claude", "local", [
  { model: "claude-opus-5-5-20261101", codeExecution: -5000 },
]);

for (let i = 0; i < 4; i++) {
  session(`2026-09-0${i + 1}T03:00:00.000Z`, "codex", "local", [
    { model: "gpt-5-2026-08-07", context: i % 2 ? "long" : "short" },
    { model: "gpt-5-mini-2026-08-07" },
  ]);
  session(`2026-09-0${i + 1}T04:00:00.000Z`, "cursor", "mac", [{ model: "grok-4.7-fast-2026" }]);
}
session("2026-09-04T05:00:00.000Z", "claude", "local", [{ model: "unpriced-model-x" }]);

// GET /api/analytics priced these rows one per token_usage row before grouping.
function perRowUsage(where, params) {
  return db
    .prepare(
      `SELECT tu.*, s.provider, DATE(s.started_at) as date
       FROM token_usage tu JOIN sessions s ON s.id = tu.session_id ${where}`
    )
    .all(...params);
}

function price(rows) {
  const { rules, gptRules, cursorRules } = readPricingRules(db);
  return calculateProviderCost(rows, rules, gptRules, cursorRules);
}

describe("analytics cost grouping", () => {
  for (const [label, sources, providers, where, params] of [
    ["unscoped", null, null, "", []],
    [
      "provider scope",
      null,
      ["codex", "cursor"],
      "WHERE s.provider IN (?, ?)",
      ["codex", "cursor"],
    ],
    ["source scope", ["mac"], null, "WHERE s.source IN (?)", ["mac"]],
  ]) {
    it(`prices grouped usage the same as each row (${label})`, () => {
      const rows = perRowUsage(where, params);
      const grouped = tokenUsageForPricing(db, sources, providers);
      assert.ok(grouped.length <= rows.length, `${grouped.length} groups for ${rows.length} rows`);
      const expected = price(rows);
      const actual = price(grouped);
      assert.equal(actual.total_cost, expected.total_cost);
      assert.deepEqual(actual.feature_costs, expected.feature_costs);
    });
  }

  it("groups rows that share a pricing key, including code execution beyond the free allowance", () => {
    const rows = perRowUsage("", []);
    assert.ok(tokenUsageForPricing(db, null, null).length < rows.length);
    const { feature_costs } = price(rows);
    assert.ok(feature_costs.code_execution_cost > 0, JSON.stringify(feature_costs));
  });
});
