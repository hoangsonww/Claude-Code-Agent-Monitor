/**
 * @file Sets up the Express server, base-path-aware API routes, WebSocket, production client,
 * and non-blocking Claude/Cursor/Codex synchronizers and maintenance jobs.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

if (!process.env.NODE_ENV) process.env.NODE_ENV = "production";

// Load .env file (simple key=value, no external dependency needed)
require("./lib/dotenv").loadDotEnv();

const express = require("express");
const cors = require("cors");
const path = require("path");
const fs = require("fs");
const http = require("http");
const swaggerUi = require("swagger-ui-express");
const { initWebSocket } = require("./websocket");
const { injectBaseUrlIntoHtml, normalizeBaseUrl, stripBaseUrl } = require("./lib/base-url");
const { probeDashboardHealth } = require("./lib/health-probe");
const { createOpenApiSpec } = require("./openapi");
const { redocBundlePath, renderRedocHtml } = require("./lib/redoc");
const {
  writeServerInfo,
  removeServerInfo,
  peersSharingDataDir,
  hasExclusiveDataDirOwnership,
} = require("./lib/server-info");
const { getDataDir } = require("./lib/claude-home");
const {
  resolveHost,
  isLoopbackHostname,
  corsOptions,
  hostGuard,
  tokenGuard,
  hookGuard,
  remotePushGuard,
  getDashboardToken,
} = require("./lib/security");

const sessionsRouter = require("./routes/sessions");
const agentsRouter = require("./routes/agents");
const eventsRouter = require("./routes/events");
const statsRouter = require("./routes/stats");
const hooksRouter = require("./routes/hooks");
const analyticsRouter = require("./routes/analytics");
const pricingRouter = require("./routes/pricing");
const settingsRouter = require("./routes/settings");
const workflowsRouter = require("./routes/workflows");
const pushRouter = require("./routes/push");
const importRouter = require("./routes/import");
const updatesRouter = require("./routes/updates");
const ccConfigRouter = require("./routes/cc-config");
const codexConfigRouter = require("./routes/codex-config");
const runRouter = require("./routes/run");
const alertsRouter = require("./routes/alerts");
const webhooksRouter = require("./routes/webhooks");
const remoteSourcesRouter = require("./routes/remote-sources");
const metricsRouter = require("./routes/metrics");

const APP_VERSION = (() => {
  try {
    return require("../package.json").version || "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

// API reference pages are served by Express even in development, while the
// dashboard favicon normally comes from Vite's public directory. Keep one
// explicit server route so Swagger and ReDoc always share the app identity.
const DASHBOARD_FAVICON_PATH = path.join(__dirname, "..", "client", "public", "favicon.svg");

function createApp() {
  const app = express();
  const openApiSpec = createOpenApiSpec();
  const baseUrl = normalizeBaseUrl(process.env.DASHBOARD_BASE_URL);

  // Make every HTTP surface (API, static assets, and SPA routes) live under
  // the configured reverse-proxy prefix while keeping route definitions local.
  if (baseUrl) {
    app.use((req, res, next) => {
      const requestPath = req.url.split("?", 1)[0];
      const pathWithoutPrefix = stripBaseUrl(requestPath, baseUrl);
      // Local Claude/Codex hook handlers still target the loopback `/api/hooks`
      // endpoint discovered from the server registry; keep that ingestion path
      // working while the browser-facing API moves below the configured prefix.
      if (pathWithoutPrefix === null) {
        if (requestPath === "/api/hooks" || requestPath.startsWith("/api/hooks/")) return next();
        return res.status(404).end();
      }
      req.url = `${pathWithoutPrefix}${req.url.slice(req.url.split("?", 1)[0].length)}`;
      next();
    });
  }

  // Security hardening (GHSA-gr74-4xfh-6jw9): loopback-only CORS, a Host-header
  // allowlist (anti DNS-rebinding), and an optional bearer-token gate on /api/*.
  app.use(cors(corsOptions()));
  app.use(hostGuard);
  // Authenticate before buffering transcript chunks from this public-internet route. Chunks are
  // base64 inside JSON (up to ~5.4 MB), so this one path then gets a larger parser. body-parser
  // skips a request it already parsed, leaving the global 1 MB limit below unchanged elsewhere.
  app.use("/api/hooks/ingest-transcript", remotePushGuard, express.json({ limit: "8mb" }));
  app.use(express.json({ limit: "1mb" }));
  app.use("/api", tokenGuard);
  app.use("/api/hooks", hookGuard);

  app.use("/api/sessions", sessionsRouter);
  app.use("/api/agents", agentsRouter);
  app.use("/api/events", eventsRouter);
  app.use("/api/stats", statsRouter);
  app.use("/api/hooks", hooksRouter);
  app.use("/api/analytics", analyticsRouter);
  app.use("/api/pricing", pricingRouter);
  app.use("/api/settings", settingsRouter);
  app.use("/api/workflows", workflowsRouter);
  app.use("/api/push", pushRouter);
  app.use("/api/import", importRouter);
  app.use("/api/updates", updatesRouter);
  app.use("/api/cc-config", ccConfigRouter);
  app.use("/api/codex-config", codexConfigRouter);
  app.use("/api/run", runRouter);
  app.use("/api/alerts", alertsRouter);
  app.use("/api/webhooks", webhooksRouter);
  app.use("/api/remote-sources", remoteSourcesRouter);
  app.use("/api/metrics", metricsRouter);
  app.get("/favicon.svg", (_req, res) => {
    res.type("image/svg+xml").sendFile(DASHBOARD_FAVICON_PATH);
  });
  app.get("/api/openapi.json", (_req, res) => {
    res.json(openApiSpec);
  });
  app.use(
    "/api/docs",
    swaggerUi.serve,
    swaggerUi.setup(openApiSpec, {
      customSiteTitle: "Agent Dashboard API Docs",
      customfavIcon: `${baseUrl}/favicon.svg`,
    })
  );

  // ReDoc — a read-optimized, three-panel rendering of the same OpenAPI spec
  // (complements Swagger UI's interactive console at /api/docs). The bundle is
  // served from node_modules, never a CDN, so the reference works offline.
  app.get("/api/redoc/redoc.standalone.js", (_req, res) => {
    res.sendFile(redocBundlePath(), (err) => {
      if (err && !res.headersSent) res.status(500).end();
    });
  });
  app.get("/api/redoc", (_req, res) => {
    res
      .type("html")
      .send(
        renderRedocHtml(
          `${baseUrl}/api/openapi.json`,
          `${baseUrl}/api/redoc/redoc.standalone.js`,
          "Agent Dashboard API Reference",
          `${baseUrl}/favicon.svg`
        )
      );
  });

  app.get("/api/health", (_req, res) => {
    res.json({ status: "ok", version: APP_VERSION, timestamp: new Date().toISOString() });
  });

  // Keep async API failures machine-readable without exposing SQL or stacks.
  app.use("/api", (error, _req, res, next) => {
    if (res.headersSent) return next(error);
    const requested = error?.status ?? error?.statusCode;
    const status =
      Number.isInteger(requested) && requested >= 400 && requested < 600 ? requested : 500;
    const code =
      status === 503 ? "SERVICE_UNAVAILABLE" : status >= 500 ? "INTERNAL_ERROR" : "REQUEST_FAILED";
    const message =
      status === 503
        ? "Data temporarily unavailable"
        : status >= 500
          ? "Internal server error"
          : "Request failed";
    res.status(status).json({ error: { code, message } });
  });

  return app;
}

function configureProductionClient(app, clientDist, baseUrl) {
  const clientIndexPath = path.join(clientDist, "index.html");

  function readClientIndex() {
    return fs.readFileSync(clientIndexPath, "utf8");
  }

  function sendClientIndex(res) {
    res.setHeader("Cache-Control", "no-cache, must-revalidate");
    try {
      res.type("html").send(injectBaseUrlIntoHtml(readClientIndex(), baseUrl));
    } catch (error) {
      if (error?.code === "ENOENT") {
        res.status(404).type("text").send("Dashboard client is not built.");
        return;
      }
      throw error;
    }
  }

  // The app shell contains runtime base-path placeholders. Prevent the static
  // middleware from returning index.html before the injection handler runs.
  // Cache policy designed to survive client rebuilds without forcing a hard
  // refresh:
  //   - Hashed bundles under /assets/ never change for a given URL, so cache
  //     them aggressively (immutable).
  //   - index.html, /sw.js, and /manifest.json *are* the cache-bust signal,
  //     so they must revalidate every load — without this the browser's
  //     heuristic cache happily serves a stale index.html that references
  //     asset hashes that no longer exist on disk.
  // express.static still serves an explicitly requested /index.html when
  // `index: false` is set, so route it through the injector before static.
  app.get("/index.html", (_req, res) => sendClientIndex(res));
  app.use(
    express.static(clientDist, {
      index: false,
      etag: true,
      lastModified: true,
      setHeaders(res, filePath) {
        if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
          return;
        }
        const base = path.basename(filePath);
        if (base === "index.html" || base === "sw.js" || base === "manifest.json") {
          res.setHeader("Cache-Control", "no-cache, must-revalidate");
          return;
        }
        // Other static files (favicon, og-image, etc.): short revalidation
        // window — long enough to be friendly, short enough to recover from
        // a typo without telling users to hard-refresh.
        res.setHeader("Cache-Control", "public, max-age=300, must-revalidate");
      },
    })
  );
  // API handlers (including Swagger and ReDoc) are registered above. Never
  // let an unrecognised `/api/*` request fall through to the React shell:
  // otherwise a typo or stale reference asset can mount the dashboard's
  // first-run overlay over API documentation instead of returning a useful
  // API-shaped 404 response.
  app.use("/api", (req, res) => {
    res.status(404).json({
      error: {
        code: "ENOTFOUND",
        message: `API route not found: ${req.method} ${req.originalUrl}`,
      },
    });
  });
  app.get("*", (_req, res) => {
    sendClientIndex(res);
  });
}

function startServer(app, port) {
  const server = http.createServer(app);
  const baseUrl = normalizeBaseUrl(process.env.DASHBOARD_BASE_URL);
  initWebSocket(server, baseUrl);

  const isProduction = process.env.NODE_ENV === "production";
  if (isProduction) {
    const clientDist = path.join(__dirname, "..", "client", "dist");
    configureProductionClient(app, clientDist, baseUrl);
  }

  // Bind to loopback by default so the dashboard is not network-reachable out
  // of the box (GHSA-gr74-4xfh-6jw9). Operators opt into a wider bind with
  // DASHBOARD_HOST=0.0.0.0 — and are warned to set DASHBOARD_TOKEN when they do.
  const host = resolveHost();
  const boundLoopback = isLoopbackHostname(host);

  return new Promise((resolve) => {
    server.listen(port, host, () => {
      // Publish the live port so the Claude Code hook handler can find this
      // server even when it bound a non-default port (the desktop app falls
      // back off 4820 when that port is already taken).
      writeServerInfo(port);
      const sharedDbPeers = peersSharingDataDir();
      if (sharedDbPeers.length > 0) {
        const peerPorts = sharedDbPeers.map((p) => p.port).join(", ");
        const ingestPort = Math.min(port, ...sharedDbPeers.map((p) => p.port));
        console.warn(
          `⚠️  Another dashboard is running on port(s) ${peerPorts} using the same database ` +
            `(${getDataDir()}). Hooks ingest through port ${ingestPort} only to avoid duplicate events. ` +
            `Stop extra instances if you do not need them.`
        );
      }
      const mode = isProduction ? "production" : "development";
      const shown = boundLoopback ? "localhost" : host;
      console.log(`Agent Dashboard server running on http://${shown}:${port}${baseUrl} (${mode})`);
      if (!boundLoopback) {
        console.warn(
          `⚠️  Dashboard bound to ${host} — reachable from the network. ` +
            (getDashboardToken()
              ? "DASHBOARD_TOKEN is set (API + WebSocket require it)."
              : "Set DASHBOARD_TOKEN to require auth, or it is OPEN to anyone who can reach this port.")
        );
      }
      if (!isProduction) {
        console.log(`Client dev server expected at http://localhost:5173`);
      }
      resolve(server);
    });
  });
}

/**
 * One-time bootstrap import of legacy Claude Code sessions from `~/.claude/`.
 *
 * Runs at most once per data directory, tracked by a `.legacy-import.done`
 * marker file written next to the database. A marker — rather than an "is the
 * DB empty?" check — is essential: the desktop app captures a live session via
 * hooks before the user ever thinks about history, so an emptiness check would
 * see a non-empty DB and skip the backfill forever, leaving every pre-existing
 * session missing from the dashboard. The import itself is idempotent
 * (per-session dedup), so running it against a DB that already holds some
 * sessions simply adds the missing ones.
 *
 * Fire-and-forget — the server does not await it. It lives in its own function
 * (rather than inline in the `require.main` block, where it used to sit) so
 * embedded hosts that call `startBackgroundServices()` — notably the desktop
 * app — get the same first-launch backfill instead of an empty dashboard.
 */
function autoImportLegacySessions() {
  try {
    const fs = require("fs");
    const dbModule = require("./db");
    const markerPath = path.join(path.dirname(dbModule.DB_PATH), ".legacy-import.done");
    if (fs.existsSync(markerPath)) return;

    const { importAllSessions, backfillCompactions } = require("../scripts/import-history");
    importAllSessions(dbModule)
      .then(({ imported, errors }) => {
        if (imported > 0) console.log(`Imported ${imported} legacy sessions from ~/.claude/`);
        if (errors > 0) console.log(`${errors} session files had errors during import`);
      })
      .then(() => backfillCompactions(dbModule))
      .then(({ backfilled }) => {
        if (backfilled > 0)
          console.log(`Backfilled ${backfilled} compaction events from ~/.claude/`);
      })
      // Backfill Workflow-tool run journals (issue #167) for all imported
      // sessions. Inner agents emit no hooks, so this on-disk scan is the only
      // way historical workflows surface.
      .then(() => require("./lib/workflow-ingest").ingestAllWorkflows(dbModule))
      .then(({ workflows }) => {
        if (workflows > 0) console.log(`Backfilled ${workflows} workflow run(s) from ~/.claude/`);
      })
      // Write the marker only after the import completes, so a crash mid-import
      // retries on the next start instead of being skipped forever.
      .then(() => {
        try {
          fs.writeFileSync(markerPath, `${new Date().toISOString()}\n`);
        } catch {
          /* non-fatal — worst case the (idempotent) import re-runs next start */
        }
      })
      .catch(() => {});
  } catch (err) {
    console.warn("legacy session auto-import failed:", err.message);
  }
}

/**
 * One-time repair of token totals that predate complete transcript accounting:
 * per-record inflation from issue #293 and omitted same-model subagents from
 * issue #345.
 *
 * Why this cannot be left to live fixes alone: `replaceTokenUsage` is a
 * monotonic high-water mark, so when a corrected parser produces a LOWER total,
 * the difference is folded into `baseline_*` and the effective number never
 * drops. A completed session missing subagent usage may also never emit another
 * hook. Re-reading every stored transcript heals both cases.
 *
 * Guards, in order:
 *   - a `.token-repair-v2.done` marker next to the database, written only after
 *     a completed pass, so a crash mid-repair retries instead of being skipped;
 *   - `DASHBOARD_TOKEN_REPAIR=0` opts out entirely;
 *   - skipped (without writing the marker) while another dashboard shares this
 *     data directory, since two concurrent repairs would race each other;
 *   - deferred off the boot path so a large corpus never delays the UI.
 *
 * The sweep clears and rewrites non-workflow `token_usage` rows, so it first
 * copies the table to `token_usage_pre_repair_v2` — one snapshot, kept so the
 * pre-repair numbers stay recoverable with plain SQL. It is safe to drop.
 *
 * A hook that lands mid-repair can lose one write (the sweep parses outside its
 * transaction), but that self-heals: with baselines zeroed, the very next event
 * for that session re-parses the whole transcript and `replaceTokenUsage`
 * writes the true total.
 */
function repairInflatedTokenTotals() {
  try {
    const fs = require("fs");
    if (process.env.DASHBOARD_TOKEN_REPAIR === "0") return;

    const dbModule = require("./db");
    const markerPath = path.join(path.dirname(dbModule.DB_PATH), ".token-repair-v2.done");
    if (fs.existsSync(markerPath)) return;

    // Another dashboard on the same database would race this sweep. Skip
    // WITHOUT the marker so the instance that ends up alone still repairs.
    let peers = [];
    try {
      peers = peersSharingDataDir() || [];
    } catch {
      /* discovery is best-effort; treat an unreadable peer list as "alone" */
    }
    if (peers.length > 0) {
      console.log("Token repair deferred: another dashboard shares this database.");
      return;
    }

    const timer = setTimeout(async () => {
      try {
        // This specific DDL copies token rows and never changes events or
        // their triggers. Admit a trusted counter BEFORE it inside the same
        // write transaction, so external DDL cannot be silently blessed.
        dbModule.db.transaction(() => {
          const { trustedGlobalEventCount } = require("./lib/global-event-count");
          const trustedBeforeSnapshot = trustedGlobalEventCount(dbModule.db) !== null;
          dbModule.db.exec(
            "CREATE TABLE IF NOT EXISTS token_usage_pre_repair_v2 AS SELECT * FROM token_usage"
          );
          if (trustedBeforeSnapshot)
            dbModule.db
              .prepare("UPDATE monitor_event_count SET schema_version = ? WHERE singleton = 1")
              .run(dbModule.db.pragma("schema_version", { simple: true }));
        })();
        const { reconcileTokens } = require("../scripts/import-history");
        const result = await reconcileTokens(dbModule, { all: true, resetBaselines: true });
        if (result.sessionsTouched > 0) {
          console.log(
            `Repaired token totals for ${result.sessionsTouched} session(s) ` +
              `(issues #293 and #345). Pre-repair values kept in token_usage_pre_repair_v2.`
          );
        }
        try {
          fs.writeFileSync(markerPath, `${new Date().toISOString()}\n`);
        } catch {
          /* non-fatal — the (idempotent) repair simply re-runs next start */
        }
      } catch (err) {
        console.warn("token total repair failed:", err.message);
      }
    }, 8_000);
    if (timer.unref) timer.unref();
  } catch (err) {
    console.warn("token total repair could not start:", err.message);
  }
}

function ensureCursorUsageHooks() {
  try {
    const { isInsideContainer } = require("../scripts/install-hooks");
    if (isInsideContainer() || process.env.NODE_TEST_CONTEXT) {
      return;
    }
    const { installCursorHooks } = require("../scripts/install-cursor-hooks");
    const result = installCursorHooks({ silent: true });
    if (result.ok) console.log("Cursor usage hooks configured.");
    else console.warn("Cursor usage hooks could not be configured:", result.output?.join(" "));
  } catch (error) {
    console.warn("Cursor usage hooks could not be configured:", error.message);
  }
}

async function repairCursorHistory() {
  try {
    const dbModule = require("./db");
    const { repairHistoricalCursorData } = require("./lib/cursor-turn-usage");
    const result = await repairHistoricalCursorData(dbModule);
    if (result.repaired && (result.merged || result.removed || result.usage)) {
      console.log(
        `[cursor] repaired ${result.usage} usage snapshot(s), merged ${result.merged} ` +
          `resume shell(s), and removed ${result.removed} duplicate/internal event(s)`
      );
    }
  } catch (error) {
    console.warn("Cursor history repair failed:", error.message);
  }
}

/**
 * Start the background services the dashboard relies on once the HTTP server
 * is listening: a one-time legacy-session import, the upstream update
 * scheduler, the Claude Code config watcher, and a one-time reconciliation of
 * orphaned run rows.
 *
 * Exported so alternative hosts can bring up the same services the standalone
 * `node server/index.js` path does. The desktop Electron shell `require()`s
 * this module instead of running it as the main entry, so the
 * `require.main === module` block below never executes for it.
 */
function startBackgroundServices() {
  // Cursor completion hooks are merge-safe and preserve unrelated commands.
  // Repairing before the first sync keeps provisional /resume cards out of the
  // initial list and backfills historical token snapshots exactly once.
  ensureCursorUsageHooks();
  void repairCursorHistory();

  // One-time legacy-session backfill (a no-op once its marker file exists).
  autoImportLegacySessions();

  // One-time repair of historical token totals affected by the old parser or
  // omitted same-model subagents (issues #293 and #345). Marker-gated and
  // deferred; see the function for why live fixes cannot heal every old row.
  repairInflatedTokenTotals();

  // Boot liveness reap. When the user quit Claude Code while the dashboard
  // was DOWN, the SessionEnd hook was lost and only the process probe can
  // tell the session is dead — without this, such sessions sit in Waiting
  // until a watchdog tick. Two passes, both fail-safe and off the startup
  // critical path:
  //   1. Immediately (next tick): reaps dead sessions ALREADY in the DB from
  //      a previous dashboard run — the common "app was up, app stopped,
  //      session quit, app starts" flow — so they never render as Waiting at
  //      all.
  //   2. ~5 s later: reaps sessions the startup project sync just IMPORTED
  //      (rows that didn't exist at boot). The 15 s watchdog remains the
  //      safety net for anything later (kill -9 / crashes fire no SessionEnd
  //      either), and its probe is skipped whenever no active session
  //      qualifies, so the steady-state cost is nil.
  // Both boot passes run with ignoreIdleGate: at boot the probe alone is the
  // truth — a session quit even ONE second before launch must clear
  // immediately, not after the LIVENESS_IDLE_SECONDS gate ages out (the gate
  // exists to protect long-running steady-state work on watchdog ticks, and
  // there is no in-flight work at boot).
  {
    const bootReap = async (label) => {
      try {
        const { livenessReapAsync } = require("./routes/hooks");
        await livenessReapAsync({ ignoreIdleGate: true });
        await livenessReapAsync({ ignoreIdleGate: true, provider: "codex" });
      } catch (err) {
        console.warn(`${label} liveness reap failed:`, err?.message || err);
      }
    };
    setImmediate(() => bootReap("boot"));
    const t = setTimeout(() => bootReap("post-import"), 5_000);
    if (t.unref) t.unref();
  }

  // Backfill per-agent token metadata onto subagent rows that predate per-agent
  // cost tracking, so their cards show their own cost instead of nothing. Runs
  // deferred and non-blocking; self-limiting (rows with a tokens key are
  // skipped), and metadata-only (never touches session token_usage).
  {
    const dbModule = require("./db");
    const { backfillSubagentTokenMetadata } = require("../scripts/import-history");
    const t = setTimeout(() => {
      Promise.resolve()
        .then(() => backfillSubagentTokenMetadata(dbModule))
        .then((r) => {
          if (r && r.stamped > 0)
            console.log(
              `Backfilled per-agent token cost for ${r.stamped} subagent(s) across ${r.sessions} session(s)`
            );
        })
        .catch((err) => console.warn("subagent token backfill failed:", err?.message || err));
    }, 500);
    if (t.unref) t.unref();
  }

  const { startUpdateScheduler } = require("./update-scheduler");
  const { broadcast } = require("./websocket");
  startUpdateScheduler({ broadcast });
  try {
    const { startCcWatcher } = require("./lib/cc-watcher");
    startCcWatcher({ broadcast });
  } catch (err) {
    console.warn("cc-watcher failed to start:", err.message);
  }
  try {
    const { startCodexConfigWatcher } = require("./lib/codex-config-watcher");
    startCodexConfigWatcher({ broadcast });
  } catch (err) {
    console.warn("codex-config-watcher failed to start:", err.message);
  }
  // Near-real-time Workflow-tool run ingestion. The run journal is written when
  // a workflow finishes — which may not coincide with a hook — so a fast,
  // change-fingerprinted poll over active sessions keeps the UI fresh without
  // waiting for the next Stop or the slow maintenance sweep.
  try {
    startWorkflowPoll(broadcast);
  } catch (err) {
    console.warn("workflow poll failed to start:", err.message);
  }
  // Continuous discovery of sessions under ~/.claude/projects. The one-time
  // legacy backfill above runs only once (marker-gated), so a project added
  // later whose sessions never flow through hooks would otherwise stay invisible
  // until a manual rescan. This incremental, mtime-fingerprinted poll keeps the
  // default folder in sync without re-parsing unchanged files.
  try {
    startSessionSync(broadcast);
  } catch (err) {
    console.warn("session sync failed to start:", err.message);
  }
  // Transcript snapshot retention (issue #358): compresses snapshots whose
  // original was pruned by Claude Code/Cursor and applies the opt-in
  // DASHBOARD_SNAPSHOT_MAX_AGE_DAYS / _MAX_BYTES caps. First pass ~2 min after
  // boot, then every 6 h; unref'd, single-flight, never fatal.
  try {
    const { startSnapshotMaintenance } = require("./lib/snapshot-retention");
    startSnapshotMaintenance(require("./db").db);
  } catch (err) {
    console.warn("snapshot maintenance failed to start:", err.message);
  }
  // Cursor emits Claude-compatible live hooks, but its durable session history
  // lives under ~/.cursor. A dedicated importer fills metadata that those hooks
  // omit and snapshots transcripts before Cursor's own cleanup removes them.
  try {
    startCursorSessionSync(broadcast);
  } catch (err) {
    console.warn("Cursor session sync failed to start:", err.message);
  }
  // Google Antigravity CLI (agy) keeps its history under ~/.gemini/antigravity
  // (conversation index + per-conversation transcript JSONL with token counts).
  try {
    startAgySessionSync(broadcast);
  } catch (err) {
    console.warn("Antigravity session sync failed to start:", err.message);
  }
  // Codex rollouts are append-only JSONL files under ~/.codex/sessions. Hooks
  // nudge this path immediately; this watcher + short poll closes the gap when
  // a hook is unavailable, untrusted, or fired while the dashboard was down.
  try {
    startCodexSessionSync(broadcast);
  } catch (err) {
    console.warn("Codex session sync failed to start:", err.message);
  }
  // A new Codex TUI has no provider session id until its first prompt. Keep a
  // process-only card in memory for that brief window. Durable rollout/state
  // ingestion remains unchanged and takes over as soon as Codex exposes an id.
  try {
    const { startCodexProcessOverlay } = require("./lib/codex-process-overlay");
    startCodexProcessOverlay({ broadcast });
  } catch (err) {
    console.warn("Codex startup overlay failed to start:", err.message);
  }
  // Pull Claude Code history from enabled remote (SSH) sources on an interval so
  // usage collected on other machines shows up here in near real time. Off by
  // default cost-wise: the loop only does work when the user has configured at
  // least one enabled source. Disable entirely with DASHBOARD_REMOTE_SYNC_MS=0.
  try {
    startRemoteSourceSync(broadcast);
  } catch (err) {
    console.warn("remote source sync failed to start:", err.message);
  }
  // Flip any dashboard_runs rows the previous process left flagged
  // running/spawning — those handles died with the previous server, so
  // there's no way to attach to them anymore. Marking them abandoned
  // keeps the Run history honest and unblocks Resume on conversation rows.
  try {
    const { reconcileOrphans } = require("./lib/dashboard-runs");
    const reconciled = reconcileOrphans();
    if (reconciled > 0) {
      console.log(`[runs] reconciled ${reconciled} orphan run(s) → abandoned`);
    }
  } catch (err) {
    console.warn("dashboard-runs reconciliation failed:", err.message);
  }
}

/**
 * Import Google Antigravity CLI (agy) conversations. agy has no Claude-style
 * lifecycle hooks the dashboard can install, so its durable history under
 * ~/.gemini/antigravity is polled (cheap: unchanged transcripts are skipped by
 * fingerprint). DASHBOARD_AGY_SYNC_MS=0 disables the timer (tests call tick()).
 */
function startAgySessionSync(broadcast, options = {}) {
  const POLL_MS = process.env.DASHBOARD_AGY_SYNC_MS
    ? Number(process.env.DASHBOARD_AGY_SYNC_MS)
    : 5_000;
  const dbModule = options.dbModule || require("./db");
  const { syncAgySessions } = require("./lib/agy-ingest");
  let running = false;
  let timer = null;

  const tick = () => {
    if (running) return Promise.resolve([]);
    running = true;
    return syncAgySessions(dbModule, {
      onSession(result) {
        if (!result.session) return;
        broadcast(result.created ? "session_created" : "session_updated", result.session);
        for (const agent of dbModule.stmts.listAgentsBySession.all(result.session.id)) {
          broadcast(result.created ? "agent_created" : "agent_updated", agent);
        }
        for (const event of result.events || []) broadcast("new_event", event);
      },
      onError(conversationId, err) {
        // One unreadable conversation must not hide silently or stop the sweep.
        console.warn(
          `Antigravity sync skipped conversation ${conversationId}:`,
          err?.message || err
        );
      },
    })
      .catch((err) => {
        console.warn("Antigravity session sync tick failed:", err?.message || err);
        return [];
      })
      .finally(() => {
        running = false;
      });
  };

  if (POLL_MS > 0) {
    timer = setInterval(tick, POLL_MS);
    if (timer.unref) timer.unref();
    const boot = setTimeout(tick, 0);
    if (boot.unref) boot.unref();
  }
  return {
    tick,
    close() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

/**
 * Keep Cursor's native chat and transcript trees in sync. Cursor writes chat
 * metadata at CLI startup and prompt history on submit, before its transcript
 * exists; filesystem watchers make those changes visible immediately. A short
 * poll remains a safety net for missed/coalesced filesystem notifications.
 */
function startCursorSessionSync(broadcast, options = {}) {
  const POLL_MS = process.env.DASHBOARD_CURSOR_SYNC_MS
    ? Number(process.env.DASHBOARD_CURSOR_SYNC_MS)
    : 5_000;
  const fs = require("fs");
  const path = require("path");
  const dbModule = options.dbModule || require("./db");
  const { getCursorChatsDir, getCursorHome, getCursorProjectsDir } = require("./lib/cursor-home");
  const { syncCursorSessions } = require("./lib/cursor-ingest");
  let running = false;
  let queued = false;
  let closed = false;
  let debounce = null;
  let pollTimer = null;
  let bootTimer = null;
  const watchers = new Map();

  const tick = () => {
    if (closed) return Promise.resolve();
    if (running) {
      queued = true;
      return Promise.resolve();
    }
    running = true;
    return syncCursorSessions(dbModule, {
      onSession(result) {
        if (!result.session) return;
        broadcast(result.created ? "session_created" : "session_updated", result.session);
        for (const agent of dbModule.stmts.listAgentsBySession.all(result.session.id)) {
          broadcast(result.created ? "agent_created" : "agent_updated", agent);
        }
        for (const event of result.events || []) broadcast("new_event", event);
      },
    })
      .catch((err) => console.warn("Cursor session sync tick failed:", err?.message || err))
      .finally(() => {
        running = false;
        if (queued && !closed) {
          queued = false;
          tick();
        }
      });
  };

  function scheduleTick() {
    if (closed || debounce) return;
    debounce = setTimeout(() => {
      debounce = null;
      refreshWatchers();
      tick();
    }, 100);
    if (debounce.unref) debounce.unref();
  }

  function addWatcher(dir, recursive = false) {
    if (watchers.has(dir) || !fs.existsSync(dir)) return;
    try {
      const watcher = fs.watch(dir, { recursive }, scheduleTick);
      watcher.on("error", () => {
        watcher.close();
        watchers.delete(dir);
      });
      if (watcher.unref) watcher.unref();
      watchers.set(dir, watcher);
    } catch {
      // Cursor may rotate a directory between discovery and watch setup. The
      // home watcher or periodic poll will retry without affecting the server.
    }
  }

  function walkDirectories(root, depth) {
    if (depth < 0 || !fs.existsSync(root)) return;
    addWatcher(root);
    if (depth === 0) return;
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) walkDirectories(path.join(root, entry.name), depth - 1);
    }
  }

  function refreshWatchers() {
    if (closed) return;
    const cursorHome = getCursorHome();
    const chatsDir = getCursorChatsDir();
    const projectsDir = getCursorProjectsDir();
    addWatcher(cursorHome);
    const recursiveOk = process.platform === "darwin" || process.platform === "win32";
    if (recursiveOk) {
      addWatcher(chatsDir, true);
      addWatcher(projectsDir, true);
    } else {
      // Linux does not support recursive fs.watch. Chat depth covers
      // workspace/session files; project depth covers transcript/subagents.
      walkDirectories(chatsDir, 2);
      walkDirectories(projectsDir, 4);
    }
  }

  refreshWatchers();
  bootTimer = setTimeout(tick, options.bootDelayMs ?? 100);
  if (bootTimer.unref) bootTimer.unref();
  if (Number.isFinite(POLL_MS) && POLL_MS > 0) {
    pollTimer = setInterval(tick, POLL_MS);
    if (pollTimer.unref) pollTimer.unref();
  }

  return {
    tick,
    close() {
      closed = true;
      if (bootTimer) clearTimeout(bootTimer);
      if (pollTimer) clearInterval(pollTimer);
      if (debounce) clearTimeout(debounce);
      for (const watcher of watchers.values()) watcher.close();
      watchers.clear();
    },
  };
}

/**
 * Periodic pull of Claude Code history from enabled remote (SSH) sources. Each
 * tick rsyncs every enabled source's `~/.claude/projects` into a sandboxed
 * staging dir and feeds it through the shared importer (see
 * server/lib/remote-sync.js), so remote usage appears here in near real time.
 * A first pass runs shortly after boot; thereafter every DASHBOARD_REMOTE_SYNC_MS
 * (default 15s). Set the interval to 0 to disable. Unref'd so it never blocks
 * shutdown; overlapping ticks queue one follow-up sweep (same as local sync).
 */
function startRemoteSourceSync(broadcast) {
  const dbModule = require("./db");
  const { startInterruptedSyncRecovery, syncAllEnabled } = require("./lib/remote-sync");
  startInterruptedSyncRecovery(dbModule, { canRecover: hasExclusiveDataDirOwnership });
  const POLL_MS = process.env.DASHBOARD_REMOTE_SYNC_MS
    ? Number(process.env.DASHBOARD_REMOTE_SYNC_MS)
    : 15_000;
  if (!Number.isFinite(POLL_MS) || POLL_MS <= 0) return;

  let running = false;
  let queued = false;

  const tick = () => {
    if (running) {
      queued = true;
      return;
    }
    // Cheap gate: skip all SSH work unless the user has an enabled source.
    let count = 0;
    try {
      count = dbModule.stmts.listEnabledRemoteSources.all().length;
    } catch {
      return;
    }
    if (count === 0) return;
    running = true;
    Promise.resolve()
      .then(() => syncAllEnabled(dbModule, { broadcast }))
      .catch((err) => console.warn("remote source sync tick failed:", err?.message || err))
      .finally(() => {
        running = false;
        if (queued) {
          queued = false;
          tick();
        }
      });
  };

  // First pass 2s after boot (let local import settle), then interval.
  const boot = setTimeout(tick, 2_000);
  if (boot.unref) boot.unref();
  const timer = setInterval(tick, POLL_MS);
  if (timer.unref) timer.unref();
}

/**
 * Fast, change-fingerprinted poll that ingests Workflow-tool run journals for
 * active sessions in near real time. Inner agent() calls emit no hooks and the
 * journal lands at workflow completion, so this fills the gap between disk
 * writes and the next hook/sweep. Skips sessions whose workflow artifacts are
 * unchanged since the last ingest (cheap mtime fingerprint). Unref'd so it
 * never blocks shutdown; disable with DASHBOARD_WORKFLOW_POLL_MS=0.
 */
function startWorkflowPoll(broadcast) {
  const POLL_MS = process.env.DASHBOARD_WORKFLOW_POLL_MS
    ? Number(process.env.DASHBOARD_WORKFLOW_POLL_MS)
    : 12_000;
  if (!Number.isFinite(POLL_MS) || POLL_MS <= 0) return;

  const dbModule = require("./db");
  const { ingestWorkflowsForSession, workflowsMaxMtime } = require("./lib/workflow-ingest");
  const lastSeen = new Map(); // sessionId → newest workflow-artifact mtime ingested

  const timer = setInterval(() => {
    let active;
    try {
      active = dbModule.db
        .prepare(
          "SELECT id, transcript_path AS tp FROM sessions WHERE status = 'active' AND transcript_path IS NOT NULL ORDER BY updated_at DESC LIMIT 50"
        )
        .all();
    } catch {
      return;
    }
    for (const row of active) {
      if (!row.tp) continue;
      let mtime = 0;
      try {
        mtime = workflowsMaxMtime(row.tp);
      } catch {
        mtime = 0;
      }
      if (mtime === 0 || lastSeen.get(row.id) === mtime) continue; // none / unchanged
      lastSeen.set(row.id, mtime);
      ingestWorkflowsForSession(dbModule, { id: row.id, transcript_path: row.tp })
        .then((changed) => {
          if (!changed || changed.length === 0) return;
          for (const wf of changed) broadcast("workflow_upserted", wf);
          const sess = dbModule.stmts.getSession.get(row.id); // nudge cost refresh
          if (sess) broadcast("session_updated", sess);
        })
        .catch(() => {});
    }
  }, POLL_MS);
  if (timer.unref) timer.unref();
}

/**
 * Keep Codex rollout transcripts current with a debounced filesystem watcher
 * plus a small safety-net poll. Codex hooks call the same incremental ingestor,
 * so repeated notifications are harmless: its durable byte cursor means an
 * unchanged file performs no token/event writes and emits no websocket frames.
 * Fresh files are prioritized and the sweep reads Codex's native live-thread
 * index first, so a large historical rollout tree cannot delay a new card.
 */
/**
 * Should a change under the Codex home schedule a discovery sweep?
 *
 * Matches the session index and the Codex state database, but DELIBERATELY NOT
 * its `-shm` sidecar: SQLite touches the wal-index on every WAL-mode reader
 * open — including the sweep's own read-only open of that same database — so
 * treating `-shm` as a trigger makes each sweep schedule the next one. That is
 * a self-sustaining full-scan loop (directory walk + state-DB read + a
 * synchronous `ps` probe) which runs forever with no Codex process and no user
 * activity; it measured ~40% of all CPU profile samples (issue #295). Durable
 * changes always land in the main database file or its `-wal`, both of which
 * still match.
 *
 * A null/absent filename (some platforms and filesystems omit it) still
 * triggers, so the watcher never goes blind — the debounce, not this filter,
 * is the platform-independent frequency cap.
 */
function codexHomeChangeTriggersSweep(filename) {
  const name = filename && path.basename(String(filename));
  if (!name) return true;
  return name === "session_index.jsonl" || /^state_\d+\.sqlite(?:-wal)?$/.test(name);
}

/**
 * Bounded retry budget for the Codex discovery sweep.
 *
 * The sweep deliberately re-queues a rollout it could not ingest so a transient
 * failure (SQLITE_BUSY, a half-written file) is retried on the next pass. That
 * retry has no upper bound, so a PERMANENT failure — a constraint violation, a
 * record the parser cannot represent — is retried for the life of the process:
 * at the 4s `DASHBOARD_CODEX_SYNC_MS` default that is ~21,600 attempts per file
 * per day, each writing a log line.
 *
 * This keeps the transient behaviour and bounds the permanent one: a file gets
 * `maxAttempts` consecutive FAILED attempts at the SAME fingerprint — the first
 * attempt counts toward the limit — after which it is left alone. Any new byte changes the fingerprint and restores the full budget,
 * so a rollout that was merely half-written recovers on its own.
 *
 * The fingerprint is the source file's size and mtime, so it only detects
 * recovery that shows up in the FILE. A failure whose cause is outside the
 * rollout — repaired database state, say — is not noticed until the file next
 * grows or the process restarts, which clears the budget with the rest of the
 * sweep's in-memory state.
 *
 * Pure and side-effect free — the caller owns logging.
 *
 * @param {number} [maxAttempts] Attempts per fingerprint; defaults to 5.
 */
function createIngestRetryBudget(maxAttempts) {
  const limit = Number.isInteger(maxAttempts) && maxAttempts > 0 ? maxAttempts : 5;
  const streaks = new Map();
  return {
    limit,
    /** True once this key has spent its budget at this fingerprint. */
    exhausted(key, fingerprint) {
      const streak = streaks.get(key);
      return !!streak && streak.fingerprint === fingerprint && streak.count >= limit;
    },
    /** Records one failure; `final` marks the attempt that spends the budget. */
    fail(key, fingerprint) {
      const streak = streaks.get(key);
      const count = streak && streak.fingerprint === fingerprint ? streak.count + 1 : 1;
      streaks.set(key, { fingerprint, count });
      return { count, final: count === limit };
    },
    succeed(key) {
      streaks.delete(key);
    },
  };
}

// Negative process evidence is valid only for files observed before the census
// and while nothing but the sweep itself has changed the DB. Positive evidence
// remains conservative. A busy collector may defer absence decisions to the
// next watchdog census.
function createCodexProbeFence(transcripts, db, observations) {
  const fs = require("node:fs");
  const { databaseGeneration } = require("./lib/readonly-query");
  const signature = (stat) => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  const before = new Map();
  for (const file of transcripts) {
    try {
      const stat = observations ? observations.get(file) : fs.statSync(file);
      if (stat) before.set(file, signature(stat));
    } catch {}
  }
  // The generation is this connection's total_changes() followed by parts the
  // sweep's own writes never move (data_version, which only other connections
  // advance; schema_version where present, which only DDL advances).
  const split = () => {
    const generation = databaseGeneration(db);
    const at = generation.indexOf(":");
    return { local: generation.slice(0, at), external: generation.slice(at + 1) };
  };
  const baseline = split();
  let expectedLocal = baseline.local;
  let changedElsewhere = false;
  // Any change not made inside ownWrites (a hook, a new session) or made by
  // another process at any time voids the remaining census.
  const settle = () => {
    const now = split();
    if (now.local !== expectedLocal || now.external !== baseline.external) changedElsewhere = true;
  };
  const select = (probe, file, stat) => {
    if (!probe.available) return null;
    if (probe.paths.has(path.resolve(file))) return probe.paths;
    settle();
    if (changedElsewhere || before.get(file) !== signature(stat)) return null;
    return probe.paths;
  };
  // The sweep's own synchronous writes cannot interleave with hooks or other
  // callbacks, so this connection's changes during them are absorbed; a commit
  // by another process during them is still seen through data_version.
  select.ownWrites = (write) => {
    settle();
    try {
      return write();
    } finally {
      expectedLocal = split().local;
    }
  };
  return select;
}

/**
 * A rollout whose session another source or provider owns cannot become
 * importable by retrying the same bytes, so the live sweep records it as done
 * for this fingerprint instead of spending the transient-failure retry budget.
 */
function isCodexForeignSessionError(err) {
  return err?.code === require("./lib/codex-ingest").CODEX_FOREIGN_SESSION;
}

function startCodexSessionSync(broadcast) {
  const fs = require("fs");
  const { getCodexHome, getCodexSessionsDir, onCodexHomeChanged } = require("./lib/codex-home");
  const {
    findCodexTranscriptsAsync,
    ingestCodexToolEvents,
    ingestCodexTranscript,
    reconcileCodexSessionLiveness,
    refreshCodexSessionTitles,
    syncCodexStateSessions,
  } = require("./lib/codex-ingest");
  const liveness = require("./lib/session-liveness");
  const fingerprints = new Map();
  // The response-item tool-call backfill (ingestCodexToolEvents) keeps its own
  // byte cursor, so semantically it is safe to call every sweep — but its
  // "no-op" early exit still costs a statSync plus two DB lookups per file.
  // Across thousands of historical rollouts every 4s that is a constant CPU
  // tax. Run it for every file once per process (backfill), then only for
  // files whose fingerprint changed — plus any file whose last tool-event
  // ingest threw, so a transient failure retries instead of being skipped
  // until the file happens to grow.
  let toolBackfillDone = false;
  const toolIngestFailed = new Set();
  const retryBudget = createIngestRetryBudget(Number(process.env.DASHBOARD_CODEX_MAX_ATTEMPTS));
  let homeEpoch = 0;
  let running = false;
  let queued = false;
  let watcher = null;
  let watchedSessionsDir = null;
  let homeWatcher = null;
  let watchedCodexHome = null;

  function publish(result) {
    if (!result?.changed || !result.session) return;
    broadcast(result.created ? "session_created" : "session_updated", result.session);
    if (result.agent) broadcast(result.created ? "agent_created" : "agent_updated", result.agent);
    for (const event of result.events || []) broadcast("new_event", event);
  }

  function noteIngestFailure(key, fingerprint, label, message) {
    const { final } = retryBudget.fail(key, fingerprint);
    if (final) {
      console.warn(
        `[CODEX SYNC] ${label}: ${message} — no further attempts after ` +
          `${retryBudget.limit} identical failures; retrying only when the file changes. ` +
          `Raise DASHBOARD_CODEX_MAX_ATTEMPTS if this file needs longer to settle.`
      );
    } else {
      console.warn(`[CODEX SYNC] ${label}:`, message);
    }
  }

  async function runSweep() {
    if (running) {
      queued = true;
      return;
    }
    running = true;
    try {
      const sessionsDir = getCodexSessionsDir();
      const epoch = homeEpoch;
      const isCurrent = () => epoch === homeEpoch && sessionsDir === getCodexSessionsDir();
      // A newly selected Codex home may not contain `sessions/` yet. Retry
      // watcher attachment on each safety-net sweep so it becomes event-driven
      // as soon as Codex creates the directory instead of polling forever.
      watchSessionsDir();
      watchCodexHome();
      const observations = new Map();
      const transcripts = await findCodexTranscriptsAsync(sessionsDir, { observations, isCurrent });
      if (!isCurrent()) return;
      const selectLiveTranscripts = createCodexProbeFence(
        transcripts,
        require("./db").db,
        observations
      );
      const rolloutProbe = await liveness.probeLiveCodexRolloutsAsync();
      if (!isCurrent()) return;
      // Hooks are the lowest-latency signal, but Codex may delay a new hook
      // until the user approves it. Its local thread row is written at CLI
      // launch, so use it to create the same Waiting card immediately.
      for (const result of selectLiveTranscripts.ownWrites(syncCodexStateSessions)) publish(result);
      // `/rename` updates Codex's root-level session index instead of adding a
      // rollout line. Refresh those titles before evaluating transcript bytes
      // so cards change in real time even for an otherwise idle session.
      for (const result of selectLiveTranscripts.ownWrites(refreshCodexSessionTitles))
        publish(result);
      for (let index = 0; index < transcripts.length; index++) {
        const transcriptPath = transcripts[index];
        let stat;
        try {
          stat = await fs.promises.stat(transcriptPath);
        } catch {
          if (!isCurrent()) return;
          continue;
        }
        if (!isCurrent()) return;
        const fingerprint = `${stat.size}:${stat.mtimeMs}`;
        const changed = fingerprints.get(transcriptPath) !== fingerprint;
        const ingestKey = `ingest:${transcriptPath}`;
        if (changed && !retryBudget.exhausted(ingestKey, fingerprint)) {
          try {
            // Only retain a successful fingerprint. A temporarily unreadable or
            // malformed rollout must retry on the next sweep rather than being
            // silently skipped until another byte happens to arrive. Two
            // failure shapes exist and BOTH must skip the fingerprint: a thrown
            // error, and an I/O error the ingestor swallows and reports as
            // `failed` (it returns `{changed:false}` for legitimate no-ops too,
            // so the flag is the only way to tell them apart).
            const ingestResult = selectLiveTranscripts.ownWrites(() =>
              ingestCodexTranscript(transcriptPath, {
                liveTranscripts: selectLiveTranscripts(rolloutProbe, transcriptPath, stat),
              })
            );
            publish(ingestResult);
            if (ingestResult?.failed) {
              noteIngestFailure(
                ingestKey,
                fingerprint,
                `Failed to ingest ${path.basename(transcriptPath)}`,
                "the ingestor reported a failure"
              );
            } else {
              fingerprints.set(transcriptPath, fingerprint);
              retryBudget.succeed(ingestKey);
            }
          } catch (err) {
            if (isCodexForeignSessionError(err)) {
              fingerprints.set(transcriptPath, fingerprint);
              retryBudget.succeed(ingestKey);
            } else {
              noteIngestFailure(
                ingestKey,
                fingerprint,
                `Failed to ingest ${path.basename(transcriptPath)}`,
                err.message
              );
            }
          }
        }
        const toolKey = `tools:${transcriptPath}`;
        if (
          (changed || !toolBackfillDone || toolIngestFailed.has(transcriptPath)) &&
          !retryBudget.exhausted(toolKey, fingerprint)
        ) {
          try {
            // This independent cursor backfills response-item tool calls from
            // rollouts imported before Workflows understood Codex. It is a
            // no-op after the first pass, and also catches records that arrive
            // without one of Codex's lower-volume lifecycle event messages —
            // hence the full pass once per process, then changed-files-only.
            // A failure re-queues the file so it retries every sweep until it
            // succeeds — the same retry property the main-ingest fingerprint
            // above deliberately keeps. Two shapes of failure exist and BOTH
            // must re-queue: a thrown error (e.g. transient SQLITE_BUSY), and
            // an I/O error the ingestor swallows internally and reports as
            // `failed` (it returns `{changed:false}` for legitimate no-ops
            // too, so the flag is the only way to tell them apart — without it
            // a transient read error would clear the marker and the file's
            // tool calls would stay unindexed until it next grew).
            const toolResult = selectLiveTranscripts.ownWrites(() =>
              ingestCodexToolEvents(transcriptPath, {
                liveTranscripts: selectLiveTranscripts(rolloutProbe, transcriptPath, stat),
              })
            );
            publish(toolResult);
            if (toolResult?.failed) {
              toolIngestFailed.add(transcriptPath);
              noteIngestFailure(
                toolKey,
                fingerprint,
                `Failed to index tools for ${path.basename(transcriptPath)}`,
                "the ingestor reported a failure"
              );
            } else {
              toolIngestFailed.delete(transcriptPath);
              retryBudget.succeed(toolKey);
            }
          } catch (err) {
            if (isCodexForeignSessionError(err)) {
              toolIngestFailed.delete(transcriptPath);
              retryBudget.succeed(toolKey);
            } else {
              toolIngestFailed.add(transcriptPath);
              noteIngestFailure(
                toolKey,
                fingerprint,
                `Failed to index tools for ${path.basename(transcriptPath)}`,
                err.message
              );
            }
          }
        }
        // Cold history can contain hundreds of large JSONL files. Yielding in
        // modest batches lets fs.watch/hook callbacks and WebSocket delivery
        // run between imports while preserving the single-sweep cursor guard.
        if (index > 0 && index % 12 === 0) {
          await new Promise((resolve) => setImmediate(resolve));
          if (!isCurrent()) return;
        }
      }
      // Only after one complete pass over every discovered transcript has the
      // backfill actually covered the full corpus.
      toolBackfillDone = true;
      for (const result of reconcileCodexSessionLiveness()) publish(result);
    } catch {
      // Codex is optional; an unreadable/missing home must not affect startup.
    } finally {
      running = false;
      if (queued) {
        queued = false;
        setImmediate(() => void runSweep());
      }
    }
  }

  const initial = setTimeout(() => void runSweep(), 300);
  if (initial.unref) initial.unref();

  const pollMs = process.env.DASHBOARD_CODEX_SYNC_MS
    ? Number(process.env.DASHBOARD_CODEX_SYNC_MS)
    : 4_000;
  if (Number.isFinite(pollMs) && pollMs > 0) {
    const timer = setInterval(() => void runSweep(), pollMs);
    if (timer.unref) timer.unref();
  }

  let debounce;
  const schedule = () => {
    if (debounce) return;
    // A live Codex process appends to its WAL near-continuously; each sweep is
    // a full discovery pass (directory walk + state-DB read + `ps` probe), so
    // coalesce watcher bursts to at most ~1 sweep/second rather than one per
    // 150ms. Sub-second card latency isn't worth a background full scan loop.
    debounce = setTimeout(() => {
      debounce = null;
      void runSweep();
    }, 1_000);
    if (debounce.unref) debounce.unref();
  };
  function watchSessionsDir() {
    const sessionsDir = getCodexSessionsDir();
    if (sessionsDir !== watchedSessionsDir) {
      try {
        watcher?.close();
      } catch {
        // A stale watcher is optional; polling remains the real-time safety net.
      }
      watcher = null;
      watchedSessionsDir = sessionsDir;
    }
    if (watcher) return;
    try {
      if (fs.existsSync(sessionsDir)) {
        const recursive = process.platform === "darwin" || process.platform === "win32";
        const nextWatcher = fs.watch(sessionsDir, { recursive }, schedule);
        watcher = nextWatcher;
        nextWatcher.on("error", () => {
          // Only retire this watcher: an error from a recently closed previous
          // directory must not detach a newer watch after a home change.
          if (watcher !== nextWatcher) return;
          try {
            nextWatcher.close();
          } catch {
            // The next polling sweep retries attachment either way.
          }
          watcher = null;
        });
        if (nextWatcher.unref) nextWatcher.unref();
      }
    } catch {
      // The poll remains the fallback on filesystems without watcher support.
    }
  }
  function watchCodexHome() {
    const codexHome = getCodexHome();
    if (codexHome !== watchedCodexHome) {
      try {
        homeWatcher?.close();
      } catch {
        // Polling remains the fallback if a previous watcher cannot close.
      }
      homeWatcher = null;
      watchedCodexHome = codexHome;
    }
    if (homeWatcher || !fs.existsSync(codexHome)) return;
    try {
      const nextWatcher = fs.watch(codexHome, { recursive: false }, (_event, filename) => {
        if (codexHomeChangeTriggersSweep(filename)) schedule();
      });
      homeWatcher = nextWatcher;
      nextWatcher.on("error", () => {
        if (homeWatcher !== nextWatcher) return;
        try {
          nextWatcher.close();
        } catch {
          // The polling sweep will retry this optional watcher.
        }
        homeWatcher = null;
      });
      if (nextWatcher.unref) nextWatcher.unref();
    } catch {
      // The polling sweep remains the title-sync safety net.
    }
  }
  watchSessionsDir();
  watchCodexHome();

  // Settings can repoint Codex while the dashboard is running. Clear old-file
  // fingerprints, re-arm the watcher, and schedule a fresh sweep after the
  // response has been sent so a large history never delays the UI action.
  onCodexHomeChanged(() => {
    homeEpoch++;
    fingerprints.clear();
    toolBackfillDone = false; // new home → new corpus needs one full backfill pass
    toolIngestFailed.clear();
    watchSessionsDir();
    watchCodexHome();
    setImmediate(() => void runSweep());
  });
}

/**
 * Keep the default `~/.claude/projects` directory in sync via three triggers
 * that share one `mtimeCache` and a single coalesced sweep:
 *
 *   1. **Immediate** — one sweep at startup, so a project the one-time backfill
 *      (`autoImportLegacySessions`, marker-gated) missed surfaces right away
 *      instead of after the first interval.
 *   2. **Watcher** — a debounced `fs.watch` on the projects tree fires a sweep
 *      the instant a *new* session file or project folder appears, so no-hook
 *      sessions show up immediately rather than on the next poll. Events for
 *      files already in `mtimeCache` (active transcripts being appended to) are
 *      ignored, so a busy session never thrashes the importer — the poll picks
 *      up its growth. Recursive watching is used only on macOS/Windows (native,
 *      stable); on Linux, where Node's userland recursive watcher trips on the
 *      high-churn projects tree (see lib/cc-watcher.js), we watch the root plus
 *      each immediate child folder non-recursively instead.
 *   3. **Poll** — a periodic safety-net sweep (watchers can miss events / not
 *      fire on network filesystems). Tunable via `DASHBOARD_SESSION_SYNC_MS`
 *      (default 30 s); `0` disables the poll but leaves the watcher running.
 *
 * Each sweep parses only files whose mtime is new or has advanced, then
 * broadcasts `session_created` for newly imported sessions / `session_updated`
 * for grown ones — the same events hooks emit, so the UI refreshes live. All
 * timers and watchers are `unref`'d and best-effort; nothing here can block
 * shutdown or take down the server.
 */
function startSessionSync(broadcast) {
  const fs = require("fs");
  const dbModule = require("./db");
  const { getProjectsDir } = require("./lib/claude-home");
  const { syncDefaultProjects } = require("../scripts/import-history");

  const projectsDir = getProjectsDir();
  const mtimeCache = new Map(); // filePath → newest mtime (ms) already imported
  let running = false;
  let queued = false; // a trigger arrived mid-sweep → run exactly once more

  function runSweep() {
    if (running) {
      queued = true;
      return;
    }
    running = true;
    syncDefaultProjects(dbModule, { mtimeCache })
      .then(({ changed }) => {
        for (const { sessionId, isNew } of changed) {
          let row;
          try {
            row = dbModule.stmts.getSession.get(sessionId);
          } catch {
            continue;
          }
          if (!row) continue;
          broadcast(isNew ? "session_created" : "session_updated", row);
          // Also surface the session's main agent, so a synced session appears
          // live on the Agents board too (not just the Sessions board). Hooks
          // emit both a session and an agent frame; mirror that here.
          try {
            const mainAgent = dbModule.db
              .prepare("SELECT * FROM agents WHERE session_id = ? AND type = 'main' LIMIT 1")
              .get(sessionId);
            if (mainAgent) broadcast(isNew ? "agent_created" : "agent_updated", mainAgent);
          } catch {
            /* best-effort — the session frame already refreshed the UI */
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        running = false;
        if (queued) {
          queued = false;
          runSweep();
        }
      });
  }

  // 1. Deferred initial sweep — let the HTTP server and WebSocket handshake
  //    come up and serve the first page load before the (potentially heavy)
  //    cold catch-up sweep runs. On a machine with many grown transcripts, the
  //    cold sweep re-parses every file whose mtime is newer than its DB
  //    updated_at; running it inline at startup can monopolize the event loop
  //    long enough that the Vite `/ws` proxy handshake times out ("WebSocket is
  //    closed before the connection is established") and the dashboard looks
  //    stuck for a minute-plus. The sweep itself yields between heavy re-parses
  //    (see syncDefaultProjects), so once it starts it stays cooperative.
  const initialSweep = setTimeout(runSweep, 250);
  if (initialSweep.unref) initialSweep.unref();

  // 3. Periodic safety net.
  const POLL_MS = process.env.DASHBOARD_SESSION_SYNC_MS
    ? Number(process.env.DASHBOARD_SESSION_SYNC_MS)
    : 30_000;
  if (Number.isFinite(POLL_MS) && POLL_MS > 0) {
    const timer = setInterval(runSweep, POLL_MS);
    if (timer.unref) timer.unref();
  }

  // 2. Filesystem watcher — debounced, ignoring known-file churn.
  const DEBOUNCE_MS = 800;
  let debounce = null;
  function scheduleSweep() {
    if (debounce) return;
    debounce = setTimeout(() => {
      debounce = null;
      runSweep();
    }, DEBOUNCE_MS);
    if (debounce.unref) debounce.unref();
  }
  // Only a path we don't already track is interesting (a new session file or a
  // new project folder). Appends to a known active transcript are left to the
  // poll, so the watcher never re-parses a busy session every write.
  function onFsEvent(fullPath) {
    if (fullPath && mtimeCache.has(fullPath)) return;
    scheduleSweep();
  }

  const watchers = [];
  function addWatcher(w) {
    w.on("error", () => {});
    if (w.unref) w.unref();
    watchers.push(w);
  }
  const recursiveOk = process.platform === "darwin" || process.platform === "win32";
  try {
    if (fs.existsSync(projectsDir)) {
      if (recursiveOk) {
        addWatcher(
          fs.watch(projectsDir, { recursive: true }, (_e, filename) => {
            onFsEvent(filename ? path.join(projectsDir, filename) : null);
          })
        );
      } else {
        // Linux: watch the root (new folders) + each immediate child folder
        // (new session files), adding a child watcher when a folder appears.
        const watchChild = (dir) => {
          try {
            addWatcher(
              fs.watch(dir, (_e, filename) => onFsEvent(filename ? path.join(dir, filename) : null))
            );
          } catch {
            /* best-effort */
          }
        };
        addWatcher(
          fs.watch(projectsDir, (_e, filename) => {
            if (filename) {
              const child = path.join(projectsDir, filename);
              try {
                if (fs.statSync(child).isDirectory()) watchChild(child);
              } catch {
                /* removed before we could stat — ignore */
              }
            }
            onFsEvent(filename ? path.join(projectsDir, filename) : null);
          })
        );
        for (const ent of fs.readdirSync(projectsDir, { withFileTypes: true })) {
          if (ent.isDirectory()) watchChild(path.join(projectsDir, ent.name));
        }
      }
    }
  } catch {
    /* best-effort — the poll still keeps things in sync */
  }
}

if (require.main === module) {
  const PORT = parseInt(process.env.DASHBOARD_PORT || "4820", 10);
  let httpServer = null;

  // Single-server guard: if a healthy dashboard already owns this port, don't
  // start a second one — both would write the fanned-out hook events into the
  // shared database, double-counting them. Point the user at the running
  // instance and exit. (`npm run dev` binds a free fallback port via
  // scripts/dev.js, so this only trips when the conventional port is already
  // serving a healthy dashboard — e.g. the desktop app, or another `npm start`.)
  //
  // Skip the guard under `node --watch` (dev:server): a watch restart briefly
  // races the old process on the same port, and adopting there would wedge
  // hot-reload. Dev already runs its own isolated server by design.
  const isWatchMode = process.execArgv.some((a) => a.startsWith("--watch"));
  probeDashboardHealth(PORT, process.env.DASHBOARD_BASE_URL).then((alreadyRunning) => {
    if (alreadyRunning && !isWatchMode) {
      console.log(
        `Agent Dashboard is already running on http://localhost:${PORT}${alreadyRunning.baseUrl} — not starting a ` +
          `second instance. Open that URL, or stop the other dashboard first.`
      );
      process.exit(0);
      return;
    }
    const app = createApp();
    startServer(app, PORT).then((server) => {
      httpServer = server;
      startBackgroundServices();
    });
  });

  // Graceful shutdown — close connections and DB cleanly
  let shutdownInProgress = false;
  const shutdown = (signal) => {
    if (shutdownInProgress) {
      console.log(`\n${signal} received again — forcing immediate exit.`);
      process.exit(1);
    }
    shutdownInProgress = true;
    console.log(`\n${signal} received — shutting down gracefully… (hit Ctrl+C again to force)`);

    // Drop realtime clients first — open WS sockets otherwise hold the HTTP
    // server open and stall the shutdown until the force-exit backstop fires.
    try {
      require("./websocket").closeWebSocket();
    } catch {
      /* websocket may not be initialised */
    }

    const closeDb = () => {
      try {
        require("./db").db.close();
      } catch {
        /* already closed */
      }
    };

    if (httpServer) {
      // Close the DB only AFTER the HTTP server has fully drained. Closing it
      // while requests are still in flight makes handlers throw "The database
      // connection is not open" (e.g. server/routes/agents.js).
      httpServer.close(() => {
        console.log("HTTP server closed.");
        closeDb();
        process.exit(0);
      });
      // Drop lingering IDLE keep-alive sockets so close() fires promptly (under
      // `node --watch` this turns a multi-second "waiting for graceful
      // termination" stall into a near-instant restart) while letting in-flight
      // requests finish and drain — the whole point of closing the DB in the
      // close() callback. closeAllConnections() would kill in-flight requests
      // too, so use it only as a fallback on runtimes without
      // closeIdleConnections; the 5s backstop below covers a genuinely stuck
      // request either way.
      if (typeof httpServer.closeIdleConnections === "function") {
        httpServer.closeIdleConnections();
      } else if (typeof httpServer.closeAllConnections === "function") {
        httpServer.closeAllConnections();
      }
    } else {
      closeDb();
      process.exit(0);
    }

    // Drop the port discovery file so a later run on a different port is not
    // shadowed by a stale entry. (A crash skips this — the PID-liveness check
    // in resolveDashboardPort() is the backstop for that case.)
    removeServerInfo();
    // Backstop: force exit if something still holds the event loop open. Close
    // the DB here too — if close() never drained (a stuck in-flight request),
    // the callback above never ran, so this is the only path that flushes
    // SQLite before exit (closeDb is idempotent, so a normal drain is fine).
    setTimeout(() => {
      closeDb();
      process.exit(0);
    }, 5000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  // Auto-install Claude Code hooks on every startup so users don't have to.
  // Skipped inside containers (issue #193): a container-internal handler path
  // would poison a bind-mounted host ~/.claude and break every host hook, so
  // hooks must be installed on the host (`npm run install-hooks`).
  try {
    const { installHooks, isInsideContainer } = require("../scripts/install-hooks");
    if (installHooks(true, { automatic: true })) {
      console.log("Claude Code hooks auto-configured.");
    } else if (isInsideContainer()) {
      console.log(
        "Claude Code hooks NOT auto-configured: running inside a container. " +
          "Run `npm run install-hooks -- --both --dashboard-port 4820` on the host " +
          "so hooks use host paths and carry the verified published port."
      );
    }
  } catch {
    // Non-fatal — user can run npm run install-hooks manually
  }

  // Periodic maintenance sweep:
  // 1. Mark abandoned sessions that slipped through event-based detection
  // 2. Scan active sessions' JSONL files for new compaction entries
  //    (/compact fires no hooks, so compaction agents only appear on next hook event
  //    without this scanner)
  //
  // Stale threshold: configurable via DASHBOARD_STALE_MINUTES env var.
  // Default 180 (3 hours) — long enough that a coffee break, lunch, or even
  // a meeting doesn't cause a Waiting session to flip to Abandoned/Completed
  // out from under the user. The previous 5-min default was the main reason
  // agents appeared to "go straight to completed" the moment Claude finished
  // a turn: any pause longer than 5 min reaped the session, marking its main
  // agent completed and emptying the Waiting column.
  const STALE_MINUTES = (() => {
    const raw = parseInt(process.env.DASHBOARD_STALE_MINUTES, 10);
    return Number.isFinite(raw) && raw > 0 ? raw : 180;
  })();
  // Sweep interval: 1/4 of the stale threshold, clamped to [60s, 5 min].
  // Frequent enough to catch real abandonments quickly, cheap enough that
  // we're not hammering SQLite for nothing.
  const SWEEP_INTERVAL_MS = Math.max(60_000, Math.min(300_000, (STALE_MINUTES * 60_000) / 4));

  const cleanupDb = require("./db");
  const { broadcast } = require("./websocket");
  const { importCompactions } = require("../scripts/import-history");
  const { transcriptCache } = require("./routes/hooks");
  // Per-session newest workflow-artifact mtime already ingested by this sweep,
  // so step 3 below skips sessions whose workflow files are unchanged (the same
  // cheap fingerprint startWorkflowPoll uses). Declared once so it persists
  // across sweep ticks.
  const sweepWorkflowSeen = new Map();
  setInterval(() => {
    // 1. Stale session cleanup — batch agent updates to avoid N+1 queries
    const stale = cleanupDb.stmts.findStaleSessions.all(
      "__periodic__",
      STALE_MINUTES,
      STALE_MINUTES,
      STALE_MINUTES
    );
    const now = new Date().toISOString();
    if (stale.length > 0) {
      const staleIds = stale.map((s) => s.id);
      const placeholders = staleIds.map(() => "?").join(",");

      // Batch update all non-terminal agents across all stale sessions
      cleanupDb.db
        .prepare(
          `UPDATE agents SET status = 'completed', ended_at = COALESCE(ended_at, ?), updated_at = ?
           WHERE session_id IN (${placeholders}) AND status NOT IN ('completed', 'error')`
        )
        .run(now, now, ...staleIds);

      for (const s of stale) {
        cleanupDb.stmts.updateSession.run(null, "abandoned", now, null, s.id);
        broadcast("session_updated", cleanupDb.stmts.getSession.get(s.id));

        // Evict transcript cache for abandoned sessions to bound memory growth.
        // Reads transcript_path off the session row (populated by hooks
        // ensureSession + one-time db.js backfill) instead of scanning events.
        const tpRow = cleanupDb.db
          .prepare("SELECT transcript_path AS tp FROM sessions WHERE id = ?")
          .get(s.id);
        if (tpRow?.tp) transcriptCache.invalidate(tpRow.tp);
      }

      // Broadcast updated agents once per stale session (not per-agent)
      for (const s of stale) {
        const agents = cleanupDb.stmts.listAgentsBySession.all(s.id);
        for (const agent of agents) {
          if (agent.status === "completed") {
            broadcast("agent_updated", agent);
          }
        }
      }
    }

    // 2. Scan active sessions for new compaction entries.
    // Reads from sessions.transcript_path (populated by hooks ensureSession +
    // one-time backfill in db.js migration) rather than scanning events —
    // O(active sessions) instead of O(events rows).
    const active = cleanupDb.db
      .prepare(
        "SELECT id AS session_id, transcript_path AS tp FROM sessions WHERE status = 'active' AND transcript_path IS NOT NULL ORDER BY updated_at DESC"
      )
      .all();
    for (const row of active) {
      if (!row.tp) continue;
      try {
        const compactions = transcriptCache.extractCompactions(row.tp);
        if (compactions.length === 0) continue;
        const mainAgentId = `${row.session_id}-main`;
        const created = importCompactions(cleanupDb, row.session_id, mainAgentId, compactions);
        if (created > 0) {
          broadcast(
            "agent_created",
            cleanupDb.stmts.getAgent.get(
              `${row.session_id}-compact-${compactions[compactions.length - 1].uuid}`
            )
          );
        }
      } catch (err) {
        console.warn(
          `[SWEEP] Compaction scan failed for session ${row.session_id}:`,
          err?.message || err
        );
        continue;
      }
    }

    // 3. Scan active sessions for Workflow-tool run journals (issue #167).
    // Catches workflows that complete without a subsequent hook and flips
    // launch-detected "running" rows to "completed" once their journal lands.
    const { ingestWorkflowsForSession, workflowsMaxMtime } = require("./lib/workflow-ingest");
    // Forget fingerprints for sessions that are no longer active so the map
    // can't grow without bound over the process lifetime.
    const activeIds = new Set(active.map((r) => r.session_id));
    for (const id of sweepWorkflowSeen.keys()) {
      if (!activeIds.has(id)) sweepWorkflowSeen.delete(id);
    }
    for (const row of active) {
      if (!row.tp) continue;
      // Skip sessions whose workflow artifacts are unchanged since the last
      // ingest — the same cheap mtime fingerprint startWorkflowPoll uses.
      // Without this the sweep full-re-parses every workflow journal and every
      // inner agent-*.jsonl for every active session every cycle; on a large
      // corpus that re-parse exceeds the sweep interval, sweeps overlap, and
      // the event loop pegs (dashboard stops responding — white page).
      let mtime = 0;
      try {
        mtime = workflowsMaxMtime(row.tp);
      } catch {
        mtime = 0;
      }
      if (mtime === 0 || sweepWorkflowSeen.get(row.session_id) === mtime) continue;
      sweepWorkflowSeen.set(row.session_id, mtime);
      ingestWorkflowsForSession(cleanupDb, { id: row.session_id, transcript_path: row.tp })
        .then((changed) => {
          if (!changed || changed.length === 0) return;
          for (const wf of changed) broadcast("workflow_upserted", wf);
          const sess = cleanupDb.stmts.getSession.get(row.session_id);
          if (sess) broadcast("session_updated", sess);
        })
        .catch((err) => {
          // Forget the fingerprint so the next sweep retries this session
          // instead of skipping it until its artifacts change again.
          sweepWorkflowSeen.delete(row.session_id);
          console.warn(
            `[SWEEP] Workflow scan failed for session ${row.session_id}:`,
            err?.message || err
          );
        });
    }
  }, SWEEP_INTERVAL_MS);

  // The one-time legacy-session import runs from startBackgroundServices()
  // (called above) so the embedded desktop server backfills history too — not
  // just this standalone path. See autoImportLegacySessions().
}

module.exports = {
  configureProductionClient,
  createApp,
  startServer,
  startBackgroundServices,
  startCursorSessionSync,
  startAgySessionSync,
  codexHomeChangeTriggersSweep,
  createIngestRetryBudget,
  createCodexProbeFence,
  isCodexForeignSessionError,
  startCodexSessionSync,
  repairInflatedTokenTotals,
};
