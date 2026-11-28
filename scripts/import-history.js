#!/usr/bin/env node

/**
 * Import legacy Claude Code sessions from ~/.claude/ into the Agent Dashboard.
 * Reads per-project JSONL session files to populate sessions, agents, token
 * usage, and compact recent-human-turn card context that existed before the
 * dashboard was installed.
 *
 * Can be run standalone: node scripts/import-history.js [--dry-run] [--project <name>]
 * Also exported for auto-import on server startup.
 *
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { isLocalHistoryOwner } = require("../server/lib/session-origin");
const {
  bucketKey,
  emptyBucket,
  extractUsageFields,
  subtractBucket,
  rememberUsageContribution,
  normalizeSpeed,
  normalizeGeo,
  normalizeTier,
  accumulateBucket,
} = require("../server/lib/token-usage");

const {
  getClaudeHome,
  getProjectsDir,
  getTranscriptSnapshotDir,
} = require("../server/lib/claude-home");
const { extractFirstUserText, appendRecentUserMessage } = require("../server/lib/transcript-cache");
const { writeSnapshot } = require("../server/lib/snapshot-store");
const { getSnapshotPolicy } = require("../server/lib/snapshot-retention");
const CLAUDE_DIR = getClaudeHome();
const PROJECTS_DIR = getProjectsDir();

// Max session files a directory sweep scans synchronously before it yields to
// the event loop. The desktop app hosts this Express server IN the Electron main
// process (see desktop/src/server-host.ts), so a long synchronous scan of a
// large ~/.claude/projects tree — one statSync + one getSession query per file —
// would freeze the whole app window, not just delay an API response. Yielding
// every N files keeps each synchronous burst short so a multi-thousand-session
// history never monopolizes the loop. Under `npm start` the server is its own
// process, so the same scan can't freeze the UI there — which is exactly why
// the issue only reproduces in the packaged app (#223).
const SWEEP_YIELD_EVERY_FILES = 100;

/**
 * Snapshot an imported session's JSONL transcript (and its subagent
 * transcripts) into the dashboard's own data dir so the Conversation tab can
 * still render it after Claude Code rotates / deletes the original file in
 * ~/.claude/projects.
 *
 * The dashboard never stores conversation text in the database — the
 * Conversation tab reads the JSONL on demand. On startup we import metadata
 * from ~/.claude/projects, but Claude Code prunes old session files over time
 * (often leaving only a `.jsonl.wakatime` sidecar). When that happens the
 * session row survives but its transcript is gone → an empty Conversation tab.
 * Keeping a durable copy under <dataDir>/transcripts/ fixes that; the read
 * route serves whichever of the live file and this snapshot is more complete.
 *
 * Re-snapshots when the source has grown (a live session that gained turns
 * since the last import) and never shrinks an existing snapshot, so a
 * truncated original cannot overwrite the fuller copy. Writes go through
 * server/lib/snapshot-store.js (atomic, copy-on-write where the filesystem
 * supports it). Best-effort and non-fatal.
 */
function snapshotTranscript(sourceJsonlPath, sessionId) {
  try {
    const snapDir = getTranscriptSnapshotDir();
    // Opt-in retention cap (snapshot-retention.js): a source idle past
    // DASHBOARD_SNAPSHOT_MAX_AGE_DAYS is not snapshotted, so a re-import of old
    // history doesn't regrow what the cap prunes. Unset by default.
    const { max_age_days: maxAgeDays } = getSnapshotPolicy();
    const write = (source, relPath) =>
      writeSnapshot({ root: snapDir, sessionId, source, relPath, maxAgeDays });

    write(path.resolve(sourceJsonlPath), `${sessionId}.jsonl`);

    // Subagent transcripts live under `<sessionId>/subagents/agent-*.jsonl`.
    for (const subPath of findSessionSubagents(sourceJsonlPath)) {
      write(subPath, path.join(sessionId, "subagents", path.basename(subPath)));
    }

    // Workflow-tool inner-agent transcripts live nested at
    // `<sessionId>/subagents/workflows/<runId>/agent-*.jsonl`. Preserve the
    // `workflows/<runId>/` subpath so the read route resolves the snapshot the
    // same way it resolves the live nested file (see getSnapshotSubagentTranscriptPath).
    for (const sub of findSessionWorkflowSubagents(sourceJsonlPath)) {
      write(sub.abs, path.join(sessionId, "subagents", sub.rel));
    }
  } catch {
    /* non-fatal: metadata import already succeeded */
  }
}

/**
 * 60-char display label derived from the captured first user prompt.
 * Mirrors the truncation routes/hooks.js applies so imported and live
 * sessions read identically. Null when there is no usable text.
 */
function firstUserLabel(text) {
  const t = typeof text === "string" ? text.trim() : "";
  if (!t) return null;
  return t.length > 60 ? t.slice(0, 57) + "..." : t;
}

/**
 * Card context is intentionally tiny and never replaces the transcript: the
 * two newest distinct user requests make an imported Claude session as useful
 * on the dashboard as a live session or a Codex rollout.
 */
function cardPromptPreview(messages) {
  const lines = Array.isArray(messages)
    ? messages.map((message) => (typeof message === "string" ? message.trim() : "")).filter(Boolean)
    : [];
  return lines.slice(-2).join("\n") || null;
}

/**
 * Parse a single JSONL session file to extract session metadata.
 */
async function parseSessionFile(filePath) {
  const sessionId = path.basename(filePath, ".jsonl");

  const rl = readline.createInterface({
    input: fs.createReadStream(filePath, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });

  let cwd = null;
  let model = null;
  let version = null;
  let slug = null;
  let gitBranch = null;
  let firstTimestamp = null;
  let lastTimestamp = null;
  const teams = new Set();
  let userMessageCount = 0;
  let assistantMessageCount = 0;
  const tokensByModel = {};
  const messageTimestamps = [];
  const toolUses = [];
  const compactions = [];
  const apiErrors = [];
  const turnDurations = [];
  let entrypoint = null;
  let permissionMode = null;
  let thinkingBlockCount = 0;
  const toolResultErrors = [];
  const usageExtras = { service_tiers: new Set(), speeds: new Set(), inference_geos: new Set() };
  // One API response spans several JSONL records (one per content block),
  // each carrying the message's `usage` — summing every record inflates
  // totals 2-4x, and the copies are not identical: streaming writes partial
  // usage first, so the LAST record per message.id is authoritative.
  // Mirrors the reconciliation in server/lib/transcript-cache.js; kept to a
  // bounded tail window by rememberUsageContribution so a multi-hundred-MiB
  // transcript can't grow this map without limit.
  const usageByMessageId = new Map();
  // Human-readable session title: custom-title (explicit /rename, claude -n)
  // takes precedence over ai-title (auto-generated). Both are append-only
  // metadata lines, so the last value seen wins.
  let customTitle = null;
  let aiTitle = null;
  // First real user prompt (tool-result / meta / command entries skipped) —
  // fallback descriptor for sessions that never got a title. First wins.
  let firstUserMessage = null;
  // The dashboard's card-only context follows the same two-turn rule as live
  // hook ingestion. Keep it bounded while streaming so a large historic JSONL
  // never needs to hold an entire conversation in memory.
  let recentUserMessages = [];

  for await (const line of rl) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }

    if (entry.type === "custom-title" && typeof entry.customTitle === "string") {
      if (entry.customTitle.trim()) customTitle = entry.customTitle.trim();
      continue;
    }
    if (entry.type === "ai-title" && typeof entry.aiTitle === "string") {
      if (entry.aiTitle.trim()) aiTitle = entry.aiTitle.trim();
      continue;
    }

    if (entry.isCompactSummary) {
      compactions.push({ uuid: entry.uuid || null, timestamp: entry.timestamp || null });
    }

    // Turn duration tracking
    if (entry.type === "system" && entry.subtype === "turn_duration" && entry.durationMs) {
      const turnTs = entry.timestamp
        ? typeof entry.timestamp === "number"
          ? new Date(entry.timestamp).toISOString()
          : entry.timestamp
        : null;
      turnDurations.push({ durationMs: entry.durationMs, timestamp: turnTs });
    }

    // Detect API errors: isApiErrorMessage entries (quota limits, rate limits, invalid_request)
    if (entry.isApiErrorMessage) {
      const errContent = Array.isArray(entry.message?.content) ? entry.message.content : [];
      const errText = errContent[0]?.text ? errContent[0].text.slice(0, 500) : "Unknown error";
      apiErrors.push({
        type: entry.error || "unknown_error",
        message: errText,
        timestamp: entry.timestamp
          ? typeof entry.timestamp === "number"
            ? new Date(entry.timestamp).toISOString()
            : entry.timestamp
          : null,
      });
    }
    // Also detect raw API error responses (type: "error" at message level)
    const rawMsg = entry.message || entry;
    if (rawMsg.type === "error" && rawMsg.error) {
      apiErrors.push({
        type: rawMsg.error.type || "unknown_error",
        message: rawMsg.error.message || "Unknown API error",
        timestamp: entry.timestamp
          ? typeof entry.timestamp === "number"
            ? new Date(entry.timestamp).toISOString()
            : entry.timestamp
          : null,
      });
    }

    if (!cwd && entry.cwd) cwd = entry.cwd;
    if (!slug && entry.slug) slug = entry.slug;
    if (!gitBranch && entry.gitBranch) gitBranch = entry.gitBranch;
    if (!version && entry.version) version = entry.version;
    if (!entrypoint && entry.entrypoint) entrypoint = entry.entrypoint;
    if (!permissionMode && entry.permissionMode) permissionMode = entry.permissionMode;

    const ts = entry.timestamp;
    if (ts) {
      const isoTs = typeof ts === "number" ? new Date(ts).toISOString() : ts;
      if (!firstTimestamp || isoTs < firstTimestamp) firstTimestamp = isoTs;
      if (!lastTimestamp || isoTs > lastTimestamp) lastTimestamp = isoTs;
    }

    if (entry.teamName) teams.add(entry.teamName);

    if (entry.type === "user") {
      userMessageCount++;
      const userText = extractFirstUserText(entry);
      if (userText) {
        if (firstUserMessage === null) firstUserMessage = userText;
        recentUserMessages = appendRecentUserMessage(recentUserMessages, userText);
      }
      if (
        entry.toolUseResult &&
        typeof entry.toolUseResult === "object" &&
        entry.toolUseResult.is_error
      ) {
        const content =
          typeof entry.toolUseResult.content === "string"
            ? entry.toolUseResult.content.slice(0, 500)
            : JSON.stringify(entry.toolUseResult.content || "").slice(0, 500);
        const errTs = entry.timestamp
          ? typeof entry.timestamp === "number"
            ? new Date(entry.timestamp).toISOString()
            : entry.timestamp
          : null;
        toolResultErrors.push({ content, timestamp: errTs });
      }
    }
    if (entry.type === "assistant") {
      assistantMessageCount++;
      const isoTs = ts ? (typeof ts === "number" ? new Date(ts).toISOString() : ts) : null;
      if (isoTs) messageTimestamps.push(isoTs);
      const msg = entry.message || {};
      const msgModel = msg.model || null;
      if (!model && msgModel && msgModel !== "<synthetic>") model = msgModel;
      if (msgModel && msgModel !== "<synthetic>" && msg.usage) {
        const usage = msg.usage;
        const usageMsgId = typeof msg.id === "string" && msg.id ? msg.id : null;
        if (usageMsgId) {
          const prev = usageByMessageId.get(usageMsgId);
          if (prev) subtractBucket(tokensByModel[prev.key], prev.fields);
        }
        const key = bucketKey(
          msgModel,
          normalizeSpeed(usage),
          normalizeGeo(usage),
          normalizeTier(usage)
        );
        if (tokensByModel[key] === undefined) {
          tokensByModel[key] = emptyBucket(
            msgModel,
            normalizeSpeed(usage),
            normalizeGeo(usage),
            normalizeTier(usage)
          );
        }
        const fields = extractUsageFields(usage);
        accumulateBucket(tokensByModel[key], fields);
        if (usageMsgId) rememberUsageContribution(usageByMessageId, usageMsgId, { key, fields });
      }
      if (msg.usage) {
        if (msg.usage.service_tier) usageExtras.service_tiers.add(msg.usage.service_tier);
        if (msg.usage.speed) usageExtras.speeds.add(msg.usage.speed);
        if (msg.usage.inference_geo && msg.usage.inference_geo !== "not_available")
          usageExtras.inference_geos.add(msg.usage.inference_geo);
      }
      // Extract tool_use names from assistant message content
      const content = msg.content || [];
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === "tool_use" && block.name) {
            toolUses.push({
              name: block.name,
              timestamp: isoTs || firstTimestamp,
              input: block.input || null,
            });
          }
          if (block.type === "thinking") thinkingBlockCount++;
        }
      }
    }
  }

  if (!firstTimestamp) return null;

  const projectName = cwd ? path.basename(cwd) : slug || `Session ${sessionId.slice(0, 8)}`;
  // Prefer the real session title (custom > ai) when the transcript carries
  // one, then the first-user-prompt descriptor, then a cwd/slug-derived
  // label. The hook ingestor applies the same precedence live, so imported
  // and active names agree.
  const fallbackName = slug
    ? `${projectName} (${slug})`
    : `${projectName} - ${sessionId.slice(0, 8)}`;
  const sessionName = customTitle || aiTitle || firstUserLabel(firstUserMessage) || fallbackName;

  // Check if the JSONL file was recently modified — indicates a possibly-active session
  let fileModifiedAt = null;
  try {
    const stat = fs.statSync(filePath);
    fileModifiedAt = stat.mtimeMs;
  } catch {
    // non-fatal
  }

  return {
    sessionId,
    name: sessionName,
    customTitle,
    aiTitle,
    firstUserMessage,
    recentUserMessages,
    cwd,
    model,
    version,
    slug,
    gitBranch,
    // The transcript's own path, so importSession can persist it on the session
    // row. Without this, imported sessions have transcript_path = NULL and the
    // abandon sweep, compaction scanner, and per-agent cost backfill can't find
    // their transcript. (Live/hook sessions get it from the hook payload.)
    transcriptPath: filePath,
    startedAt: firstTimestamp,
    endedAt: lastTimestamp,
    teams: [...teams],
    userMessages: userMessageCount,
    assistantMessages: assistantMessageCount,
    tokensByModel,
    messageTimestamps,
    toolUses,
    compactions,
    apiErrors,
    fileModifiedAt,
    turnDurations,
    entrypoint,
    permissionMode,
    thinkingBlockCount,
    toolResultErrors,
    usageExtras: {
      service_tiers: [...usageExtras.service_tiers],
      speeds: [...usageExtras.speeds],
      inference_geos: [...usageExtras.inference_geos],
    },
  };
}

/**
 * Parse a single subagent JSONL file for agent metadata, tokens, tools, timing.
 */
async function parseSubagentFile(filePath) {
  const agentId = path.basename(filePath, ".jsonl").replace(/^agent-/, "");

  const rl = readline.createInterface({
    input: fs.createReadStream(filePath, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });

  let task = null;
  let model = null;
  let agentType = null;
  let firstTimestamp = null;
  let lastTimestamp = null;
  let userMessageCount = 0;
  let assistantMessageCount = 0;
  const tokensByModel = {};
  // Usage reconciliation (last record per message.id wins), bounded to the
  // same tail window — see the matching map in parseSessionFile.
  const usageByMessageId = new Map();
  const toolNames = new Set();
  let thinkingBlockCount = 0;
  // Subagent tool calls aren't broadcast via hooks — they live only in this JSONL.
  // Walk the file pairing assistant tool_use blocks with the next matching tool_result
  // so the importer can emit Pre/PostToolUse events under the subagent's own agent_id.
  const toolCalls = []; // {id, name, input, timestamp}
  const toolResults = new Map(); // tool_use_id → {content, is_error, timestamp}
  // agentIds of subagents THIS agent spawned via the Task tool. Claude Code
  // records the spawned child's id on the Task tool_result entry as
  // `toolUseResult.agentId`, which matches the child's `agent-<id>.jsonl` file.
  // Inverting these across a session reconstructs the real spawn hierarchy so
  // nested subagents nest under their spawner instead of flattening to main.
  const spawnedChildren = new Set();

  for await (const line of rl) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }

    if (entry.toolUseResult && entry.toolUseResult.agentId) {
      spawnedChildren.add(entry.toolUseResult.agentId);
    }

    const ts = entry.timestamp;
    let isoTs = null;
    if (ts) {
      isoTs = typeof ts === "number" ? new Date(ts).toISOString() : ts;
      if (!firstTimestamp || isoTs < firstTimestamp) firstTimestamp = isoTs;
      if (!lastTimestamp || isoTs > lastTimestamp) lastTimestamp = isoTs;
    }

    if (entry.type === "user") {
      userMessageCount++;
      const msgContent = entry.message?.content;
      if (!task) {
        if (typeof msgContent === "string") {
          task = msgContent.slice(0, 500);
        } else if (Array.isArray(msgContent)) {
          const textBlock = msgContent.find((b) => b && b.type === "text");
          if (textBlock) task = (textBlock.text || "").slice(0, 500);
        }
      }
      if (Array.isArray(msgContent)) {
        for (const block of msgContent) {
          if (block && block.type === "tool_result" && block.tool_use_id) {
            toolResults.set(block.tool_use_id, {
              content: block.content,
              is_error: !!block.is_error,
              timestamp: isoTs,
            });
          }
        }
      }
    }

    if (entry.type === "assistant") {
      assistantMessageCount++;
      const msg = entry.message || {};
      const msgModel = msg.model || null;
      if (!model && msgModel && msgModel !== "<synthetic>") model = msgModel;
      // Same reconciliation as parseSessionFile: one API response spans
      // several records (same message.id) whose usage evolves — the last
      // record is authoritative.
      if (msgModel && msgModel !== "<synthetic>" && msg.usage) {
        const usage = msg.usage;
        const usageMsgId = typeof msg.id === "string" && msg.id ? msg.id : null;
        if (usageMsgId) {
          const prev = usageByMessageId.get(usageMsgId);
          if (prev) subtractBucket(tokensByModel[prev.key], prev.fields);
        }
        const key = bucketKey(
          msgModel,
          normalizeSpeed(usage),
          normalizeGeo(usage),
          normalizeTier(usage)
        );
        if (!tokensByModel[key]) {
          tokensByModel[key] = emptyBucket(
            msgModel,
            normalizeSpeed(usage),
            normalizeGeo(usage),
            normalizeTier(usage)
          );
        }
        const fields = extractUsageFields(usage);
        accumulateBucket(tokensByModel[key], fields);
        if (usageMsgId) rememberUsageContribution(usageByMessageId, usageMsgId, { key, fields });
      }
      const content = msg.content || [];
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === "tool_use" && block.name) {
            toolNames.add(block.name);
            if (block.id) {
              toolCalls.push({
                id: block.id,
                name: block.name,
                input: block.input || null,
                timestamp: isoTs,
              });
            }
          }
          if (block.type === "thinking") thinkingBlockCount++;
        }
      }
    }

    // Try to get agentType from progress entries (hook data)
    if (entry.type === "progress" && entry.data?.hookEvent) {
      // Some subagent files don't have meta.json; this is fallback
    }
  }

  // Pair each tool_use with its tool_result (if any) into ordered tool events.
  const toolEvents = toolCalls.map((call) => {
    const result = toolResults.get(call.id) || null;
    return {
      tool_use_id: call.id,
      tool_name: call.name,
      tool_input: call.input,
      pre_timestamp: call.timestamp,
      tool_response: result ? result.content : null,
      is_error: result ? result.is_error : false,
      post_timestamp: result ? result.timestamp : null,
    };
  });

  if (!firstTimestamp) return null;

  // Try to read companion meta.json for agentType
  const metaPath = filePath.replace(/\.jsonl$/, ".meta.json");
  try {
    if (fs.existsSync(metaPath)) {
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      if (meta.agentType) agentType = meta.agentType;
    }
  } catch {
    /* non-fatal */
  }

  return {
    agentId,
    agentType,
    task,
    model,
    startedAt: firstTimestamp,
    endedAt: lastTimestamp,
    userMessages: userMessageCount,
    assistantMessages: assistantMessageCount,
    tokensByModel,
    toolNames: [...toolNames],
    thinkingBlockCount,
    toolEvents,
    spawnedChildren: [...spawnedChildren],
  };
}

/**
 * Create compaction agents and events for a session.
 * Deduplicated by uuid — safe to call repeatedly.
 * Returns the number of compactions created.
 */
function importCompactions(dbModule, sessionId, mainAgentId, compactions) {
  if (!compactions || compactions.length === 0) return 0;
  const { db, stmts } = dbModule;
  const insertEvent = db.prepare(
    "INSERT INTO events (session_id, agent_id, event_type, tool_name, summary, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
  );
  let created = 0;
  for (let i = 0; i < compactions.length; i++) {
    const c = compactions[i];
    if (!c.uuid) continue;
    const compactId = `${sessionId}-compact-${c.uuid}`;
    if (stmts.getAgent.get(compactId)) continue;

    const ts = c.timestamp || new Date().toISOString();
    stmts.insertAgent.run(
      compactId,
      sessionId,
      "Context Compaction",
      "subagent",
      "compaction",
      "completed",
      "Automatic conversation context compression",
      mainAgentId,
      null
    );
    db.prepare("UPDATE agents SET started_at = ?, ended_at = ?, updated_at = ? WHERE id = ?").run(
      ts,
      ts,
      ts,
      compactId
    );

    const summary = `Context compacted - conversation history compressed (#${i + 1})`;
    insertEvent.run(
      sessionId,
      compactId,
      "Compaction",
      null,
      summary,
      JSON.stringify({
        uuid: c.uuid,
        timestamp: ts,
        compaction_number: i + 1,
        total_compactions: compactions.length,
        imported: true,
      }),
      ts
    );
    created++;
  }
  return created;
}

/**
 * Create subagent records from Agent tool_use blocks found during import.
 * Deduplicated by a deterministic ID derived from session + tool_use index.
 * Returns the number of subagents created.
 */
function importSubagents(dbModule, sessionId, mainAgentId, toolUses) {
  if (!toolUses || toolUses.length === 0) return 0;
  const { stmts } = dbModule;
  const insertEvent = dbModule.db.prepare(
    "INSERT INTO events (session_id, agent_id, event_type, tool_name, summary, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
  );

  let created = 0;
  let agentIndex = 0;

  for (const tu of toolUses) {
    if (tu.name !== "Agent" || !tu.input) continue;
    const input = tu.input;
    agentIndex++;

    const subId = `${sessionId}-subagent-${agentIndex}`;
    if (stmts.getAgent.get(subId)) continue;

    const rawName =
      input.description ||
      input.subagent_type ||
      (input.prompt ? input.prompt.split("\n")[0].slice(0, 60) : null) ||
      "Subagent";
    const subName = rawName.length > 60 ? rawName.slice(0, 57) + "..." : rawName;
    const ts = tu.timestamp || new Date().toISOString();

    stmts.insertAgent.run(
      subId,
      sessionId,
      subName,
      "subagent",
      input.subagent_type || null,
      "completed",
      input.prompt ? input.prompt.slice(0, 500) : null,
      mainAgentId,
      null
    );
    dbModule.db
      .prepare("UPDATE agents SET started_at = ?, ended_at = ?, updated_at = ? WHERE id = ?")
      .run(ts, ts, ts, subId);

    insertEvent.run(
      sessionId,
      subId,
      "PreToolUse",
      "Agent",
      `Subagent spawned: ${subName} (imported)`,
      JSON.stringify({ imported: true, subagent_type: input.subagent_type || null }),
      ts
    );
    created++;
  }
  return created;
}

/**
 * Create APIError events for errors found in JSONL transcripts (quota limits, etc.).
 * Deduplicated by summary+timestamp. Safe to call repeatedly.
 */
function importApiErrors(dbModule, sessionId, mainAgentId, apiErrors) {
  if (!apiErrors || apiErrors.length === 0) return 0;
  const { db } = dbModule;
  const insertEvent = db.prepare(
    "INSERT INTO events (session_id, agent_id, event_type, tool_name, summary, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
  );
  let created = 0;
  for (const err of apiErrors) {
    const summary = `${err.type}: ${err.message}`;
    const ts = err.timestamp || new Date().toISOString();
    const existing = db
      .prepare(
        "SELECT 1 FROM events WHERE session_id = ? AND event_type = 'APIError' AND summary = ? LIMIT 1"
      )
      .get(sessionId, summary);
    if (existing) continue;

    insertEvent.run(sessionId, mainAgentId, "APIError", null, summary, JSON.stringify(err), ts);
    created++;
  }
  return created;
}

/**
 * Truncate a JSON-serializable value so individual events stay reasonably sized.
 * Subagent tool_response payloads (file contents, command stdout) can run into
 * hundreds of KB — store a capped version with a `_truncated` marker.
 */
const SUBAGENT_EVENT_VALUE_CAP = 50_000; // chars in serialized form
function truncateForEvent(value) {
  if (value == null) return value;
  let serialized;
  try {
    serialized = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    return null;
  }
  if (serialized.length <= SUBAGENT_EVENT_VALUE_CAP) return value;
  if (typeof value === "string") {
    return value.slice(0, SUBAGENT_EVENT_VALUE_CAP) + "\n…[truncated]";
  }
  return {
    _truncated: true,
    _original_length: serialized.length,
    preview: serialized.slice(0, SUBAGENT_EVENT_VALUE_CAP),
  };
}

/**
 * Find an existing live subagent (created via PreToolUse "Agent" hook) that
 * matches a JSONL transcript. Used to merge JSONL-extracted tool events into
 * the live subagent row instead of creating a duplicate row.
 *
 * Match heuristic: same session, same agentType, started within START_TOLERANCE_MS
 * of the JSONL's first timestamp, not already a JSONL-keyed row.
 */
const SUBAGENT_LIVE_MATCH_TOLERANCE_MS = 30_000;
function findLiveSubagentForJsonl(dbModule, sessionId, subData) {
  if (!subData.agentType || !subData.startedAt) return null;
  return dbModule.db
    .prepare(
      `SELECT id FROM agents
       WHERE session_id = ?
         AND type = 'subagent'
         AND subagent_type = ?
         AND id NOT LIKE ?
         AND ABS(CAST(strftime('%s', started_at) AS INTEGER) -
                 CAST(strftime('%s', ?) AS INTEGER)) <= ?
       ORDER BY ABS(CAST(strftime('%s', started_at) AS INTEGER) -
                    CAST(strftime('%s', ?) AS INTEGER)) ASC
       LIMIT 1`
    )
    .get(
      sessionId,
      subData.agentType,
      `${sessionId}-jsonl-%`,
      subData.startedAt,
      SUBAGENT_LIVE_MATCH_TOLERANCE_MS / 1000,
      subData.startedAt
    );
}

/**
 * Combine the parent session's tokensByModel with every parsed subagent's
 * tokensByModel. Subagents run in their own JSONL files with their own
 * `msg.usage` records, so their token consumption must be added to the parent
 * session's totals — otherwise cost calculations under-count any session that
 * spawned subagents (which is most non-trivial sessions).
 *
 * Returns a fresh object; inputs are not mutated.
 */
function combineSessionTokens(session) {
  const combined = {};
  const merge = (src) => {
    if (!src) return;
    for (const [key, tok] of Object.entries(src)) {
      if (!combined[key]) {
        combined[key] = emptyBucket(tok.model, tok.speed, tok.geo, tok.tier);
      }
      accumulateBucket(combined[key], tok);
    }
  };
  merge(session.tokensByModel);
  if (Array.isArray(session.parsedSubagents)) {
    for (const sub of session.parsedSubagents) merge(sub.tokensByModel);
  }
  return combined;
}

/**
 * Write a session's per-model token totals via replaceTokenUsage. Safe to call
 * repeatedly: the underlying SQL preserves the highest-seen value via the
 * baseline_* columns, so a re-run never reduces totals.
 */
function writeSessionTokens(dbModule, sessionId, tokensByModel, options = {}) {
  const { stmts } = dbModule;
  // resetBaselines: the totals come from a full transcript re-parse and are
  // the whole truth — zero the compaction baselines instead of letting the
  // high-water-mark fold preserve a historical over-count.
  const stmt = options.resetBaselines ? stmts.resetTokenUsage : stmts.replaceTokenUsage;
  let written = 0;
  for (const tokens of Object.values(tokensByModel || {})) {
    if (
      (tokens.input || 0) > 0 ||
      (tokens.output || 0) > 0 ||
      (tokens.cacheRead || 0) > 0 ||
      (tokens.cacheWrite || 0) > 0 ||
      (tokens.webSearch || 0) > 0 ||
      (tokens.webFetch || 0) > 0 ||
      (tokens.codeExec || 0) > 0
    ) {
      stmt.run(
        sessionId,
        tokens.model,
        tokens.speed,
        tokens.geo,
        tokens.tier,
        tokens.input || 0,
        tokens.output || 0,
        tokens.cacheRead || 0,
        tokens.cacheWrite || 0,
        tokens.cacheWrite1h || 0,
        tokens.webSearch || 0,
        tokens.webFetch || 0,
        tokens.codeExec || 0
      );
      written++;
    }
  }
  return written;
}

/**
 * Flatten a subagent's per-model token buckets (from parseSubagentFile) into the
 * row shape calculateCost() consumes, so a subagent's OWN cost can be recomputed
 * at read time with current pricing (never a stored, stale figure). Buckets with
 * no tokens at all are dropped to keep the stored metadata lean. This is what
 * lets the UI show a subagent's real cost instead of the whole session's total.
 */
function subagentTokenRows(tokensByModel) {
  const rows = [];
  for (const b of Object.values(tokensByModel || {})) {
    if (!b || !b.model) continue;
    const row = {
      model: b.model,
      speed: b.speed,
      inference_geo: b.geo,
      service_tier: b.tier,
      input_tokens: b.input || 0,
      output_tokens: b.output || 0,
      cache_read_tokens: b.cacheRead || 0,
      cache_write_tokens: b.cacheWrite || 0,
      cache_write_1h_tokens: b.cacheWrite1h || 0,
      web_search_requests: b.webSearch || 0,
      web_fetch_requests: b.webFetch || 0,
      code_execution_requests: b.codeExec || 0,
    };
    const hasUsage =
      row.input_tokens ||
      row.output_tokens ||
      row.cache_read_tokens ||
      row.cache_write_tokens ||
      row.web_search_requests ||
      row.code_execution_requests;
    if (hasUsage) rows.push(row);
  }
  return rows;
}

function isNativeLocalClaudeSession(session) {
  if (!session || (session.provider || "claude") !== "claude") return false;
  if (session.source && session.source !== "local") return false;
  if (!session.metadata) return true;
  try {
    const meta = JSON.parse(session.metadata);
    return (
      !!meta &&
      typeof meta === "object" &&
      !Array.isArray(meta) &&
      !Object.hasOwn(meta, "origin_host")
    );
  } catch {
    return false;
  }
}

/**
 * Import a parsed subagent, merging a matched hook row or creating a JSONL row,
 * and idempotently repairing missing tool/spawn events. Returns newly created
 * agent/event records. Boot repair uses metadataOnly to update only an existing
 * native local target missing tokens, returning the number of metadata rows
 * changed (0 or 1), without creating agents/events or writing session tokens.
 */
function importSubagentFromJsonl(dbModule, sessionId, mainAgentId, subData, options = {}) {
  const apply = () => writeSubagentFromJsonl(dbModule, sessionId, mainAgentId, subData, options);
  // Recheck ownership and the target after parsing in the write transaction.
  return options.metadataOnly ? dbModule.db.transaction(apply)() : apply();
}

function writeSubagentFromJsonl(dbModule, sessionId, mainAgentId, subData, options) {
  if (!subData) return 0;
  const { db, stmts } = dbModule;
  if (options.metadataOnly && !isNativeLocalClaudeSession(stmts.getSession.get(sessionId)))
    return 0;

  const jsonlSubId = `${sessionId}-jsonl-${subData.agentId}`;
  const liveSub = findLiveSubagentForJsonl(dbModule, sessionId, subData);
  const targetAgentId = liveSub ? liveSub.id : jsonlSubId;
  const existingJsonl = stmts.getAgent.get(jsonlSubId);
  if (options.metadataOnly) {
    const target = stmts.getAgent.get(targetAgentId);
    if (
      !target ||
      target.session_id !== sessionId ||
      target.type !== "subagent" ||
      target.subagent_type === "compaction"
    )
      return 0;
    try {
      const meta = target.metadata ? JSON.parse(target.metadata) : {};
      if (!meta || typeof meta !== "object" || Array.isArray(meta) || Object.hasOwn(meta, "tokens"))
        return 0;
    } catch {
      return 0;
    }
  }

  const subName = subData.agentType ? subData.agentType : `Subagent ${subData.agentId.slice(0, 8)}`;
  // This subagent's OWN token usage, so the UI can price it independently of the
  // session total (which would otherwise be shown on every card, misleadingly).
  const tokenRows = subagentTokenRows(subData.tokensByModel);
  let created = 0;
  let metadataChanged = false;

  // Only create a JSONL-keyed row when there's no live subagent to merge into.
  // Live subagents (created via the PreToolUse "Agent" hook) are detected by
  // findLiveSubagentForJsonl above; in that case tool events are emitted under
  // the live row's id and no parallel JSONL-keyed row is needed.
  if (!liveSub && !existingJsonl) {
    stmts.insertAgent.run(
      jsonlSubId,
      sessionId,
      subName,
      "subagent",
      subData.agentType || null,
      "completed",
      subData.task,
      mainAgentId,
      JSON.stringify({
        imported: true,
        source: "jsonl",
        model: subData.model,
        tools: subData.toolNames,
        user_messages: subData.userMessages,
        assistant_messages: subData.assistantMessages,
        thinking_blocks: subData.thinkingBlockCount,
        tokens: tokenRows,
      })
    );
    db.prepare("UPDATE agents SET started_at = ?, ended_at = ?, updated_at = ? WHERE id = ?").run(
      subData.startedAt,
      subData.endedAt,
      subData.endedAt,
      jsonlSubId
    );
    created++;
  }

  // Stamp the subagent's REAL model (from its own transcript) onto its agent
  // row. Live subagent rows — created by the PreToolUse "Agent" hook — carry no
  // model, so without this they get read as the parent/orchestrator model
  // (issue #185). The JSONL-keyed row already records model at creation; this
  // backfills the live row (and is a no-op once model is set).
  // Backfill the target row's metadata: stamp the subagent's real model (issue
  // #185) and refresh its own token buckets so its cost stays priced at current
  // rates. Both are idempotent — model is only filled when missing; tokens are
  // rewritten only when the transcript actually has usage (append-only JSONL, so
  // the sum only grows) and when they differ from what's stored.
  {
    const row = stmts.getAgent.get(targetAgentId);
    if (row) {
      let meta = {};
      try {
        meta = row.metadata ? JSON.parse(row.metadata) : {};
      } catch {
        meta = {};
      }
      let changed = false;
      if (subData.model && !meta.model) {
        meta.model = subData.model;
        changed = true;
      }
      // Enrich a merged live/hook row with the metadata parsed from its
      // transcript. Live rows (created by the PreToolUse "Agent" hook) carry
      // none of this, so without backfilling here those exact subagents render
      // with empty tool/message/thinking metadata. Only fill fields still
      // missing so a richer existing value is never clobbered.
      if (subData.toolNames && subData.toolNames.length > 0 && !meta.tools) {
        meta.tools = subData.toolNames;
        changed = true;
      }
      if (meta.user_messages == null && subData.userMessages != null) {
        meta.user_messages = subData.userMessages;
        changed = true;
      }
      if (meta.assistant_messages == null && subData.assistantMessages != null) {
        meta.assistant_messages = subData.assistantMessages;
        changed = true;
      }
      if (meta.thinking_blocks == null && subData.thinkingBlockCount != null) {
        meta.thinking_blocks = subData.thinkingBlockCount;
        changed = true;
      }
      // Stamp per-agent token buckets so the row can be priced independently.
      // Rewrite when the parsed usage differs; also stamp once (even []) on rows
      // that predate this key so the backfill pass below doesn't re-scan a
      // genuinely-zero-usage subagent on every startup.
      const hasTokensKey = Object.prototype.hasOwnProperty.call(meta, "tokens");
      const tokensChanged =
        tokenRows.length > 0 && JSON.stringify(meta.tokens || []) !== JSON.stringify(tokenRows);
      if (tokensChanged || !hasTokensKey) {
        meta.tokens = tokenRows;
        changed = true;
      }
      if (changed) {
        db.prepare("UPDATE agents SET metadata = ? WHERE id = ?").run(
          JSON.stringify(meta),
          targetAgentId
        );
        metadataChanged = true;
      }
    }
  }

  // Boot repair fills metadata only; full imports still repair events below.
  if (options.metadataOnly) return metadataChanged ? 1 : 0;

  // Subagent token totals are written under the subagent's OWN model — live by
  // scanAndImportSubagents() (per-subagent buckets, excluding the parent model)
  // and authoritatively by combineSessionTokens()/writeSessionTokens() at the
  // importSession level (subagents have their own JSONL with separate usage).

  const insertEvent = db.prepare(
    "INSERT INTO events (session_id, agent_id, event_type, tool_name, summary, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
  );

  // Spawn marker under the parent (main) agent — only emit once per subagent,
  // and only when we own the subagent row (i.e. no live row already exists).
  if (!liveSub) {
    const spawnExists = db
      .prepare(
        "SELECT 1 FROM events WHERE session_id = ? AND agent_id = ? AND event_type = 'PreToolUse' AND tool_name = 'Agent' AND data LIKE ? LIMIT 1"
      )
      .get(sessionId, mainAgentId, `%"subagent_id":${JSON.stringify(targetAgentId)}%`);
    if (!spawnExists) {
      insertEvent.run(
        sessionId,
        mainAgentId,
        "PreToolUse",
        "Agent",
        `Subagent spawned: ${subName} (from JSONL)`,
        JSON.stringify({
          imported: true,
          subagent_type: subData.agentType,
          subagent_id: targetAgentId,
          source: "subagent_jsonl",
        }),
        subData.startedAt
      );
      created++;
    }
  }

  // Per-tool-call events under the subagent's own agent_id so the UI can attribute
  // them to the subagent. Idempotent by (agent_id, event_type, tool_use_id).
  if (Array.isArray(subData.toolEvents) && subData.toolEvents.length > 0) {
    // Read the agent's recorded tool calls once. Probing each call with
    // `data LIKE '%"tool_use_id":…%'` re-read every earlier event of the agent,
    // so an import cost grew with the square of the subagent's tool calls
    // (minutes for a subagent with a few thousand). Hook events and this
    // importer both keep tool_use_id at the top level of data. json_valid
    // skips legacy non-JSON rows, on which json_extract throws.
    const recorded = new Set(
      db
        .prepare(
          `SELECT event_type || ':' || json_extract(data, '$.tool_use_id') AS tool_event
             FROM events
            WHERE agent_id = ? AND event_type IN ('PreToolUse', 'PostToolUse')
              AND json_valid(data) = 1`
        )
        .all(targetAgentId)
        .map((row) => row.tool_event)
    );
    for (const tev of subData.toolEvents) {
      if (!tev.tool_use_id) continue;
      const preKey = `PreToolUse:${tev.tool_use_id}`;
      const postKey = `PostToolUse:${tev.tool_use_id}`;
      const ts = tev.pre_timestamp || subData.startedAt;
      const truncatedInput = truncateForEvent(tev.tool_input);

      if (!recorded.has(preKey)) {
        insertEvent.run(
          sessionId,
          targetAgentId,
          "PreToolUse",
          tev.tool_name,
          `Using tool: ${tev.tool_name}`,
          JSON.stringify({
            imported: true,
            source: "subagent_jsonl",
            tool_use_id: tev.tool_use_id,
            tool_name: tev.tool_name,
            tool_input: truncatedInput,
          }),
          ts
        );
        recorded.add(preKey);
        created++;
      }

      if (tev.post_timestamp && !recorded.has(postKey)) {
        insertEvent.run(
          sessionId,
          targetAgentId,
          "PostToolUse",
          tev.tool_name,
          `Tool completed: ${tev.tool_name}`,
          JSON.stringify({
            imported: true,
            source: "subagent_jsonl",
            tool_use_id: tev.tool_use_id,
            tool_name: tev.tool_name,
            tool_input: truncatedInput,
            tool_response: truncateForEvent(tev.tool_response),
            is_error: tev.is_error,
          }),
          tev.post_timestamp
        );
        recorded.add(postKey);
        created++;
      }
    }
  }

  return created;
}

/**
 * Resolve the DB agent id for a parsed subagent: the live row (created by the
 * PreToolUse "Agent" hook) if one matches, else the JSONL-keyed id. Mirrors the
 * targetAgentId logic in importSubagentFromJsonl so parent/child linkage points
 * at the same rows the importer wrote.
 */
function resolveSubagentDbId(dbModule, sessionId, subData) {
  const live = findLiveSubagentForJsonl(dbModule, sessionId, subData);
  return live ? live.id : `${sessionId}-jsonl-${subData.agentId}`;
}

/**
 * Reconstruct the real parent→child hierarchy for a session's subagents.
 *
 * Subagent rows are inserted flat under the main agent because a single hook
 * event or JSONL file carries no spawner identity. But each subagent's OWN
 * transcript records every child it spawned via the Task tool
 * (`toolUseResult.agentId`, captured as `spawnedChildren` by parseSubagentFile).
 * Inverting that map gives child→parent; any subagent no other subagent claims
 * stays under main. We then repoint parent_agent_id so nested agents nest under
 * their true spawner instead of collapsing to a single level.
 *
 * Idempotent and additive: only rewrites parent_agent_id on existing rows,
 * never inserts or deletes. Returns the number of rows repointed.
 */
function reconcileSubagentParents(dbModule, sessionId, mainAgentId, parsedSubagents) {
  if (!Array.isArray(parsedSubagents) || parsedSubagents.length < 2) return 0;
  const { stmts } = dbModule;

  const byAgentId = new Map();
  for (const s of parsedSubagents) if (s && s.agentId) byAgentId.set(s.agentId, s);

  // child transcript id → parent transcript id, but only for parents we actually
  // parsed (a claimed child whose spawner file is missing falls back to main).
  const parentOf = new Map();
  for (const s of parsedSubagents) {
    if (!s || !Array.isArray(s.spawnedChildren)) continue;
    for (const childId of s.spawnedChildren) {
      if (childId && childId !== s.agentId && byAgentId.has(childId)) {
        parentOf.set(childId, s.agentId);
      }
    }
  }
  if (parentOf.size === 0) return 0;

  let updated = 0;
  for (const s of parsedSubagents) {
    const parentTid = parentOf.get(s.agentId);
    if (!parentTid) continue; // direct child of main — already correct at insert
    const parentData = byAgentId.get(parentTid);
    if (!parentData) continue;

    const childDbId = resolveSubagentDbId(dbModule, sessionId, s);
    const parentDbId = resolveSubagentDbId(dbModule, sessionId, parentData);
    if (!childDbId || !parentDbId || childDbId === parentDbId) continue;

    const childRow = stmts.getAgent.get(childDbId);
    const parentRow = stmts.getAgent.get(parentDbId);
    if (!childRow || !parentRow) continue;
    if (childRow.parent_agent_id === parentDbId) continue; // already linked

    // Cycle guard. A real Task-spawn DAG is acyclic, but guard defensively:
    // if the proposed parent is already a descendant of the child (walking up
    // the parent chain from the parent reaches the child), linking them would
    // create a loop that the recursive tree builders (client + findDeepest CTE)
    // would spin on. Skip such a link rather than corrupt the hierarchy.
    let cursor = parentDbId;
    const seen = new Set([childDbId]);
    let createsCycle = false;
    while (cursor) {
      if (seen.has(cursor)) {
        createsCycle = true;
        break;
      }
      seen.add(cursor);
      cursor = stmts.getAgent.get(cursor)?.parent_agent_id || null;
    }
    if (createsCycle) continue;

    stmts.setAgentParent.run(parentDbId, childDbId);
    updated++;
  }
  return updated;
}

/**
 * Import a parsed session into the database.
 */
function importSession(dbModule, session, importOptions = {}) {
  const { db, stmts } = dbModule;
  const existing = stmts.getSession.get(session.sessionId);
  if (!importOptions.originSource && !isLocalHistoryOwner(existing, "claude"))
    return { skipped: true };
  if (existing) {
    const meta = existing.metadata ? JSON.parse(existing.metadata) : {};
    if (!meta.imported) return { skipped: true };

    const mainAgentId = `${session.sessionId}-main`;
    const insertEvent = db.prepare(
      "INSERT INTO events (session_id, agent_id, event_type, tool_name, summary, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    );
    const importedData = JSON.stringify({ imported: true });
    let backfilled = false;

    const preview = cardPromptPreview(session.recentUserMessages);
    if (preview) {
      const upd = stmts.updateSessionCardPromptPreview.run(preview, session.sessionId, preview);
      if (upd.changes > 0) backfilled = true;
    }

    // Per-event-type "high water mark" — the newest timestamp already present
    // in the DB for each event_type belonging to this session. JSONL is
    // append-only and parsed in file order, so any JSONL entry whose timestamp
    // is strictly greater than this cutoff is unambiguously new and safe to
    // insert. This replaces the old "if zero of type X then dump all" check
    // that prevented growing sessions from ever picking up new events after
    // the very first import — the root cause of "today shows 0 activity" when
    // a session has been continuously appended to across multiple days.
    const cutoffRows = db
      .prepare(
        "SELECT event_type, MAX(created_at) AS m FROM events WHERE session_id = ? GROUP BY event_type"
      )
      .all(session.sessionId);
    const cutoff = Object.create(null);
    for (const r of cutoffRows) cutoff[r.event_type] = r.m;
    const isNewer = (type, ts) => {
      if (!ts) return false;
      const c = cutoff[type];
      return !c || ts > c;
    };

    // Stop events — one per assistant message timestamp newer than cutoff.
    if (session.messageTimestamps && session.messageTimestamps.length > 0) {
      let added = 0;
      for (const ts of session.messageTimestamps) {
        if (!isNewer("Stop", ts)) continue;
        insertEvent.run(
          session.sessionId,
          mainAgentId,
          "Stop",
          null,
          `${session.name} - response`,
          importedData,
          ts
        );
        added++;
      }
      if (added > 0) backfilled = true;
    } else if (!cutoff.Stop) {
      // No timestamps in JSONL and nothing previously imported — emit a single
      // sentinel Stop at session start so the dashboard still shows the session.
      insertEvent.run(
        session.sessionId,
        mainAgentId,
        "Stop",
        null,
        `Session: ${session.name} (${session.userMessages} user / ${session.assistantMessages} assistant msgs)`,
        importedData,
        session.startedAt
      );
      backfilled = true;
    }

    // Tool-use events — one PostToolUse per tool_use block newer than cutoff.
    if (session.toolUses && session.toolUses.length > 0) {
      let added = 0;
      for (const tu of session.toolUses) {
        if (!isNewer("PostToolUse", tu.timestamp)) continue;
        insertEvent.run(
          session.sessionId,
          mainAgentId,
          "PostToolUse",
          tu.name,
          `${tu.name} (imported)`,
          importedData,
          tu.timestamp
        );
        added++;
      }
      if (added > 0) backfilled = true;
    }

    // Backfill compaction agents/events for existing sessions
    const compactCount = importCompactions(
      dbModule,
      session.sessionId,
      mainAgentId,
      session.compactions
    );
    if (compactCount > 0) backfilled = true;

    // Persist the transcript path so the abandon sweep, compaction scanner, and
    // per-agent cost backfill can locate this session's transcript. The stmt
    // only writes when the column is still empty, so it's a one-time no-op after.
    if (session.transcriptPath) {
      stmts.setSessionTranscriptPath.run(session.transcriptPath, session.sessionId);
    }

    // Subagent records. When the session has subagent TRANSCRIPTS
    // (parsedSubagents), those `-jsonl-` rows are authoritative and richer
    // (real model, tokens, tools) — so we must NOT also create `-subagent-N`
    // rows from the main transcript's Agent blocks: the two are deduped only by
    // a fragile type+timing match, and when it misses (the Agent-block timestamp
    // and the subagent transcript's first timestamp differ by more than the
    // tolerance) every subagent ends up DUPLICATED. Fall back to importSubagents
    // only when there are no transcripts to reconstruct from.
    const hasParsedSubs = session.parsedSubagents && session.parsedSubagents.length > 0;
    if (!hasParsedSubs) {
      const subagentCount = importSubagents(
        dbModule,
        session.sessionId,
        mainAgentId,
        session.toolUses
      );
      if (subagentCount > 0) backfilled = true;
    }

    // Backfill API errors
    const apiErrCount = importApiErrors(
      dbModule,
      session.sessionId,
      mainAgentId,
      session.apiErrors
    );
    if (apiErrCount > 0) backfilled = true;

    // Backfill subagent JSONL imports
    if (session.parsedSubagents && session.parsedSubagents.length > 0) {
      for (const subData of session.parsedSubagents) {
        if (importSubagentFromJsonl(dbModule, session.sessionId, mainAgentId, subData) > 0)
          backfilled = true;
      }
      // Repoint nested subagents under their true spawner (inserts land flat).
      if (
        reconcileSubagentParents(
          dbModule,
          session.sessionId,
          mainAgentId,
          session.parsedSubagents
        ) > 0
      )
        backfilled = true;
    }

    // Turn-duration events — one per JSONL entry newer than cutoff.
    if (session.turnDurations && session.turnDurations.length > 0) {
      let added = 0;
      for (const td of session.turnDurations) {
        const ts = td.timestamp || session.startedAt;
        if (!isNewer("TurnDuration", ts)) continue;
        insertEvent.run(
          session.sessionId,
          mainAgentId,
          "TurnDuration",
          null,
          `Turn completed in ${(td.durationMs / 1000).toFixed(1)}s`,
          JSON.stringify({ durationMs: td.durationMs, imported: true }),
          ts
        );
        added++;
      }
      if (added > 0) backfilled = true;
    }

    // Tool-result-error events — one per JSONL entry newer than cutoff.
    if (session.toolResultErrors && session.toolResultErrors.length > 0) {
      let added = 0;
      for (const tre of session.toolResultErrors) {
        const ts = tre.timestamp || session.startedAt;
        if (!isNewer("ToolError", ts)) continue;
        insertEvent.run(
          session.sessionId,
          mainAgentId,
          "ToolError",
          null,
          `Tool execution failed: ${tre.content.slice(0, 100)}`,
          JSON.stringify({ ...tre, imported: true }),
          ts
        );
        added++;
      }
      if (added > 0) backfilled = true;
    }

    // Refresh sessions.ended_at and the message-count metadata so the dashboard
    // shows the latest window when a long-running session is re-imported. We
    // only move ended_at forward — never backward — and only when the JSONL's
    // latest activity is genuinely past whatever the DB currently records.
    const metaChanged =
      meta.user_messages !== session.userMessages ||
      meta.assistant_messages !== session.assistantMessages ||
      (!meta.entrypoint && (session.entrypoint || session.turnDurations?.length > 0)) ||
      // Also refresh when turn count or thinking blocks grew even if the message
      // counts happen to be unchanged, so usage_extras / turn_count / thinking
      // aren't left stale on a re-imported, still-growing session.
      (session.turnDurations && (meta.turn_count || 0) !== session.turnDurations.length) ||
      (session.thinkingBlockCount || 0) > (meta.thinking_blocks || 0);
    if (metaChanged) {
      meta.user_messages = session.userMessages;
      meta.assistant_messages = session.assistantMessages;
      meta.entrypoint = meta.entrypoint || session.entrypoint || null;
      meta.permission_mode = meta.permission_mode || session.permissionMode || null;
      meta.thinking_blocks = Math.max(meta.thinking_blocks || 0, session.thinkingBlockCount || 0);
      meta.usage_extras = session.usageExtras || meta.usage_extras || null;
      meta.turn_count = session.turnDurations ? session.turnDurations.length : meta.turn_count || 0;
      meta.total_turn_duration_ms = session.turnDurations
        ? session.turnDurations.reduce((s, t) => s + t.durationMs, 0)
        : meta.total_turn_duration_ms || 0;
      stmts.updateSession.run(null, null, null, JSON.stringify(meta), session.sessionId);
      backfilled = true;
    }

    // Backfill the session name from the transcript title when the stored name
    // is still an auto/placeholder label. Earlier imports named sessions after
    // their cwd folder; the real title (custom > ai) — or, failing that, the
    // first-user-prompt descriptor — is more useful. Only overwrite auto
    // labels so a name the user picked is preserved. A stored name equal to
    // the descriptor counts as auto too, so a title that appears later can
    // still take over (descriptor sits below both title kinds).
    const descriptorName = firstUserLabel(session.firstUserMessage);
    const transcriptTitle = session.customTitle || session.aiTitle || descriptorName || null;
    if (transcriptTitle) {
      const base = session.cwd ? path.basename(session.cwd) : null;
      const stored = existing.name || "";
      const isAuto =
        !stored.trim() ||
        stored === `Session ${session.sessionId.slice(0, 8)}` ||
        (descriptorName !== null && stored === descriptorName) ||
        (base &&
          (stored === base || stored.startsWith(`${base} - `) || stored.startsWith(`${base} (`)));
      if (isAuto && stored !== transcriptTitle) {
        stmts.updateSession.run(transcriptTitle, null, null, null, session.sessionId);
        backfilled = true;
      }
    }

    // Backfill the main agent's placeholder name/task from the first user
    // prompt, mirroring applyFirstUserDescriptor in routes/hooks.js — dead
    // imported sessions never receive hook events, so this re-import pass is
    // their only path to a meaningful agent label. Idempotent: once the name
    // is non-auto and the task is set, this never writes again.
    if (descriptorName) {
      const mainRow = stmts.getAgent.get(`${session.sessionId}-main`);
      if (mainRow) {
        const base = session.cwd ? path.basename(session.cwd) : null;
        const storedAgent = mainRow.name || "";
        const suffix = storedAgent.startsWith("Main Agent - ")
          ? storedAgent.slice("Main Agent - ".length)
          : null;
        const suffixIsAuto =
          suffix !== null &&
          (!suffix.trim() ||
            suffix === `Session ${session.sessionId.slice(0, 8)}` ||
            (base &&
              (suffix === base ||
                suffix.startsWith(`${base} - `) ||
                suffix.startsWith(`${base} (`))));
        const agentNameIsAuto = !storedAgent.trim() || storedAgent === "Main Agent" || suffixIsAuto;
        const desiredAgentName = `Main Agent - ${descriptorName}`;
        const fillName = agentNameIsAuto && storedAgent !== desiredAgentName;
        const fillTask = !mainRow.task || !String(mainRow.task).trim();
        if (fillName || fillTask) {
          // updateAgent writes current_tool verbatim (no COALESCE) — pass the
          // existing value through so an in-flight tool is never wiped.
          stmts.updateAgent.run(
            fillName ? desiredAgentName : null,
            null,
            fillTask ? session.firstUserMessage : null,
            mainRow.current_tool,
            null,
            null,
            mainRow.id
          );
          backfilled = true;
        }
      }
    }
    if (
      session.endedAt &&
      (!existing.ended_at || session.endedAt > existing.ended_at) &&
      existing.status !== "active"
    ) {
      db.prepare("UPDATE sessions SET ended_at = ? WHERE id = ?").run(
        session.endedAt,
        session.sessionId
      );
      backfilled = true;
    }

    // Reconcile token usage on EVERY pass over an existing imported session.
    // A growing parent transcript (re-imported from a remote mirror, or a live
    // session re-scanned) changes its own token totals even when no subagent
    // carries tokens, so gating this on subagent tokens left such sessions
    // frozen at their first-import totals. The earlier importer also dropped
    // subagent tokens entirely, so sessions with subagent JSONLs may be
    // under-counted. replaceTokenUsage's baseline-shift logic guarantees this
    // can never reduce a session's totals — at worst it's a no-op.
    const tokenRowsSql = "SELECT * FROM token_usage WHERE session_id = ?";
    const tokensBefore = JSON.stringify(db.prepare(tokenRowsSql).all(session.sessionId));
    const written = writeSessionTokens(dbModule, session.sessionId, combineSessionTokens(session));
    const tokensChanged =
      written > 0 &&
      JSON.stringify(db.prepare(tokenRowsSql).all(session.sessionId)) !== tokensBefore;
    // Report a backfill only when the persisted totals moved: writeSessionTokens
    // counts every positive bucket it upserts, so an unchanged re-scan of a
    // session with subagent tokens must not look like new work.
    if (tokensChanged) backfilled = true;

    return backfilled ? { skipped: false, backfilled: true } : { skipped: true };
  }

  // If the JSONL file was modified recently (within 10 minutes), the session is likely
  // still active — import it as active/waiting so it appears on the dashboard immediately.
  const RECENT_THRESHOLD_MS = 10 * 60 * 1000;
  const isRecentlyActive =
    session.fileModifiedAt && Date.now() - session.fileModifiedAt < RECENT_THRESHOLD_MS;
  const sessionStatus = isRecentlyActive ? "active" : "completed";
  const agentStatus = isRecentlyActive ? "waiting" : "completed";

  // A remote-sync import names the source that owns the row and the stable host
  // identity it came from. Both are written in the SAME transaction as the row
  // itself, so a crash can never leave a mirrored session looking `local`; the
  // origin key survives deleting the source without purge (see remote-sync).
  const originSource = importOptions.originSource || null;
  const metadata = JSON.stringify({
    ...(originSource ? { origin_host: originSource.key } : {}),
    version: session.version,
    slug: session.slug,
    git_branch: session.gitBranch,
    user_messages: session.userMessages,
    assistant_messages: session.assistantMessages,
    imported: true,
    entrypoint: session.entrypoint || null,
    permission_mode: session.permissionMode || null,
    thinking_blocks: session.thinkingBlockCount || 0,
    usage_extras: session.usageExtras || null,
    turn_count: session.turnDurations ? session.turnDurations.length : 0,
    total_turn_duration_ms: session.turnDurations
      ? session.turnDurations.reduce((s, t) => s + t.durationMs, 0)
      : 0,
  });

  stmts.insertSession.run(
    session.sessionId,
    session.name,
    sessionStatus,
    session.cwd,
    session.model,
    metadata
  );
  if (originSource) stmts.setSessionSource.run(originSource.id, session.sessionId);

  db.prepare("UPDATE sessions SET started_at = ?, ended_at = ? WHERE id = ?").run(
    session.startedAt,
    isRecentlyActive ? null : session.endedAt,
    session.sessionId
  );

  const preview = cardPromptPreview(session.recentUserMessages);
  if (preview) {
    stmts.updateSessionCardPromptPreview.run(preview, session.sessionId, preview);
  }

  // Persist the transcript path so the abandon sweep, compaction scanner, and
  // per-agent cost backfill can locate this session's transcript later.
  if (session.transcriptPath) {
    stmts.setSessionTranscriptPath.run(session.transcriptPath, session.sessionId);
  }

  const mainAgentId = `${session.sessionId}-main`;
  const agentLabel = `Main Agent - ${session.name}`;
  stmts.insertAgent.run(
    mainAgentId,
    session.sessionId,
    agentLabel,
    "main",
    null,
    agentStatus,
    // First user prompt doubles as the main agent's task so imported agent
    // cards say what the session set out to do (issue #201).
    session.firstUserMessage || null,
    null,
    null
  );
  db.prepare("UPDATE agents SET started_at = ?, ended_at = ? WHERE id = ?").run(
    session.startedAt,
    isRecentlyActive ? null : session.endedAt,
    mainAgentId
  );

  for (const teamName of session.teams) {
    const subId = `${session.sessionId}-team-${teamName}`;
    stmts.insertAgent.run(
      subId,
      session.sessionId,
      teamName,
      "subagent",
      "team",
      "completed",
      null,
      mainAgentId,
      null
    );
    db.prepare("UPDATE agents SET started_at = ?, ended_at = ? WHERE id = ?").run(
      session.startedAt,
      session.endedAt,
      subId
    );
  }

  // Create synthetic events at actual message timestamps so the activity heatmap
  // reflects when work actually happened, not just session start/end.
  const insertEvent = db.prepare(
    "INSERT INTO events (session_id, agent_id, event_type, tool_name, summary, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
  );
  const importedData = JSON.stringify({ imported: true });

  if (session.messageTimestamps && session.messageTimestamps.length > 0) {
    // One event per assistant message at its actual timestamp
    for (const ts of session.messageTimestamps) {
      insertEvent.run(
        session.sessionId,
        mainAgentId,
        "Stop",
        null,
        `${session.name} - response`,
        importedData,
        ts
      );
    }
  } else {
    // Fallback: no message timestamps available, use session start/end
    insertEvent.run(
      session.sessionId,
      mainAgentId,
      "Stop",
      null,
      `Session: ${session.name} (${session.userMessages} user / ${session.assistantMessages} assistant msgs)`,
      importedData,
      session.startedAt
    );
    if (session.endedAt && session.endedAt !== session.startedAt) {
      insertEvent.run(
        session.sessionId,
        mainAgentId,
        "Stop",
        null,
        `Session ended: ${session.name}`,
        importedData,
        session.endedAt
      );
    }
  }

  // Create tool use events from extracted tool_use blocks
  if (session.toolUses && session.toolUses.length > 0) {
    for (const tu of session.toolUses) {
      insertEvent.run(
        session.sessionId,
        mainAgentId,
        "PostToolUse",
        tu.name,
        `${tu.name} (imported)`,
        importedData,
        tu.timestamp
      );
    }
  }

  // Create compaction agents/events
  importCompactions(dbModule, session.sessionId, mainAgentId, session.compactions);

  // Create subagent records from Agent tool_use blocks ONLY when there are no
  // subagent transcripts to reconstruct from. When transcripts exist, the
  // `-jsonl-` rows below are authoritative; running both sources duplicates
  // every subagent (they're deduped only by a fragile type+timing match). See
  // the same guard on the backfill path above.
  if (!(session.parsedSubagents && session.parsedSubagents.length > 0)) {
    importSubagents(dbModule, session.sessionId, mainAgentId, session.toolUses);
  }

  // Import API errors
  importApiErrors(dbModule, session.sessionId, mainAgentId, session.apiErrors);

  // Import turn duration events
  if (session.turnDurations && session.turnDurations.length > 0) {
    for (const td of session.turnDurations) {
      insertEvent.run(
        session.sessionId,
        mainAgentId,
        "TurnDuration",
        null,
        `Turn completed in ${(td.durationMs / 1000).toFixed(1)}s`,
        JSON.stringify({ durationMs: td.durationMs, imported: true }),
        td.timestamp || session.startedAt
      );
    }
  }

  // Import tool result errors
  if (session.toolResultErrors && session.toolResultErrors.length > 0) {
    for (const tre of session.toolResultErrors) {
      insertEvent.run(
        session.sessionId,
        mainAgentId,
        "ToolError",
        null,
        `Tool execution failed: ${tre.content.slice(0, 100)}`,
        JSON.stringify({ ...tre, imported: true }),
        tre.timestamp || session.startedAt
      );
    }
  }

  // Import subagent JSONL files
  if (session.parsedSubagents && session.parsedSubagents.length > 0) {
    for (const subData of session.parsedSubagents) {
      importSubagentFromJsonl(dbModule, session.sessionId, mainAgentId, subData);
    }
    // Repoint nested subagents under their true spawner (inserts land flat).
    reconcileSubagentParents(dbModule, session.sessionId, mainAgentId, session.parsedSubagents);
  }

  writeSessionTokens(dbModule, session.sessionId, combineSessionTokens(session));

  return { skipped: false };
}

/**
 * Backfill compaction agents/events for ALL sessions in the database.
 * Scans every JSONL file, finds isCompactSummary entries, and creates
 * agents + events that are missing. Safe to run repeatedly (deduplicated).
 */
async function backfillCompactions(dbModule) {
  if (!fs.existsSync(PROJECTS_DIR)) return { backfilled: 0 };
  const { stmts } = dbModule;

  const projectDirs = fs
    .readdirSync(PROJECTS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

  let backfilled = 0;

  for (const projDir of projectDirs) {
    const projPath = path.join(PROJECTS_DIR, projDir);
    const files = fs.readdirSync(projPath).filter((f) => f.endsWith(".jsonl"));

    for (const file of files) {
      const sessionId = path.basename(file, ".jsonl");
      const session = stmts.getSession.get(sessionId);
      if (!session) continue;

      const filePath = path.join(projPath, file);
      const rl = readline.createInterface({
        input: fs.createReadStream(filePath, { encoding: "utf8" }),
        crlfDelay: Infinity,
      });

      const compactions = [];
      for await (const line of rl) {
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line);
          if (entry.isCompactSummary) {
            compactions.push({ uuid: entry.uuid || null, timestamp: entry.timestamp || null });
          }
        } catch {
          continue;
        }
      }

      if (compactions.length === 0) continue;
      const mainAgentId = `${sessionId}-main`;
      backfilled += importCompactions(dbModule, sessionId, mainAgentId, compactions);
    }
  }

  return { backfilled };
}

/**
 * Parse a single session JSONL into the shape `importSession` expects, attaching
 * any sibling `subagents/` transcripts. Returns the parsed session (with its
 * source path stashed on `_sourceJsonlPath`) or `null` when the file holds no
 * usable session. Shared by `importAllSessions` (batch) and `syncDefaultProjects`
 * (incremental) so both discover sessions and subagents identically.
 */
async function parseSessionForImport(projPath, sourcePath) {
  const session = await parseSessionFile(sourcePath);
  if (!session) return null;

  // Parse subagent JSONL files if session has subagents/ directory
  const subDir = path.join(projPath, session.sessionId, "subagents");
  if (fs.existsSync(subDir)) {
    const subFiles = fs.readdirSync(subDir).filter((f) => f.endsWith(".jsonl"));
    session.parsedSubagents = [];
    for (const sf of subFiles) {
      try {
        const subData = await parseSubagentFile(path.join(subDir, sf));
        if (subData) session.parsedSubagents.push(subData);
      } catch {
        /* non-fatal */
      }
    }
  }

  session._sourceJsonlPath = sourcePath;
  return session;
}

/**
 * Auto-import all legacy sessions. Called from server startup.
 * Returns { imported, skipped, errors } counts.
 * Designed to be fast on repeat runs (skips existing sessions).
 */
async function importAllSessions(dbModule) {
  if (!fs.existsSync(PROJECTS_DIR)) return { imported: 0, skipped: 0, errors: 0 };

  const projectDirs = fs
    .readdirSync(PROJECTS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

  let imported = 0;
  let skipped = 0;
  let errors = 0;

  // Ownership is decided inside the write transaction: parsing yields to
  // remote-sync, so a row may change owner between parse and import. Foreign
  // rows are skipped entirely; locally owned rows stay accepted even when
  // importSession leaves them unchanged, so their transcript snapshot and
  // workflow links are published exactly as before.
  const isForeignSession = (sessionId) =>
    !isLocalHistoryOwner(dbModule.stmts.getSession.get(sessionId), "claude");
  const importBatch = dbModule.db.transaction((sessions) => {
    const accepted = [];
    for (const session of sessions) {
      if (isForeignSession(session.sessionId)) {
        skipped++;
        continue;
      }
      const result = importSession(dbModule, session);
      accepted.push(session);
      if (result.skipped) skipped++;
      else imported++;
    }
    return accepted;
  });

  for (const projDir of projectDirs) {
    const projPath = path.join(PROJECTS_DIR, projDir);
    const files = fs.readdirSync(projPath).filter((f) => f.endsWith(".jsonl"));
    if (files.length === 0) continue;

    const batch = [];
    for (const file of files) {
      try {
        const sourcePath = path.join(projPath, file);
        const session = await parseSessionForImport(projPath, sourcePath);
        if (!session) {
          skipped++;
          continue;
        }
        batch.push(session);
      } catch {
        errors++;
      }
    }

    if (batch.length > 0) {
      const accepted = importBatch(batch);
      // Snapshot transcripts into the dashboard's data dir so they outlive
      // Claude Code's cleanupPeriodDays pruning (default 30 days). Publish only
      // rows this local history still owns.
      for (const session of accepted) {
        if (isForeignSession(session.sessionId)) continue;
        snapshotTranscript(session._sourceJsonlPath, session.sessionId);
      }
      // Link Workflow-tool inner agents to their run. Workflow runs write a
      // per-run journal + nested agent transcripts that emit NO hooks, so an
      // offline/headless/CI/cluster run never had them ingested live — leaving
      // every inner agent orphaned (workflow_run_id = NULL). Run it here, OUTSIDE
      // the sqlite transaction (the ingest is async), mirroring the server's
      // startup ingestAllWorkflows so a CLI rescan links them too. Idempotent and
      // cheap for sessions with no workflow artifacts (early return). The
      // exclusion predicate is re-evaluated after each await inside the ingest.
      await ingestWorkflowsForBatch(dbModule, accepted, { isExcludedSession: isForeignSession });
    }
  }

  return { imported, skipped, errors };
}

/**
 * Link Workflow-tool inner agents for a batch of just-imported sessions by
 * running the shared workflow-journal ingest per session. Extracted so the
 * default rescan (importAllSessions) and the arbitrary-directory import
 * (importFromDirectory) link workflow fleets identically, matching the server's
 * ingestWorkflowsForSession path. Lazy-requires workflow-ingest to avoid the
 * import-history ⇆ workflow-ingest require cycle. Per-session failures are
 * non-fatal: a malformed journal must never abort the import.
 */
async function ingestWorkflowsForBatch(dbModule, sessions, options = {}) {
  const { ingestWorkflowsForSession } = require("../server/lib/workflow-ingest");
  for (const session of sessions) {
    try {
      await ingestWorkflowsForSession(
        dbModule,
        {
          id: session.sessionId,
          transcript_path: session._sourceJsonlPath,
        },
        options
      );
    } catch {
      /* non-fatal — one bad workflow journal must not fail the whole import */
    }
  }
}

/**
 * Incremental, change-driven sync of the default `~/.claude/projects` directory.
 *
 * Unlike `importAllSessions` (a one-time, parse-every-file backfill), this is
 * meant to run repeatedly from a background poll: it stats each session JSONL
 * one level deep and only parses + imports files whose mtime is new or has
 * advanced since the last sweep, tracked in the caller-owned `mtimeCache`
 * (filePath → mtime ms). This is what lets projects added *after* the one-time
 * backfill — e.g. a folder whose sessions never flow through hooks — surface
 * automatically without a manual rescan.
 *
 * Returns `{ changed }`, where `changed` is `[{ sessionId, isNew }]` for every
 * session touched this sweep (`isNew` = the session did not yet exist in the
 * DB). The caller broadcasts the appropriate WebSocket event per entry. Failures
 * are non-fatal and per-file: one unreadable file never aborts the sweep.
 */
async function syncDefaultProjects(dbModule, options = {}) {
  const mtimeCache = options.mtimeCache instanceof Map ? options.mtimeCache : new Map();
  const changed = [];
  if (!fs.existsSync(PROJECTS_DIR)) return { changed };

  // Parsing yields before writes begin. Re-check ownership inside the same
  // transaction as every imported event/agent/token write, and abort the whole
  // import if a trigger changes ownership while those writes are running.
  // External SQLite writers cannot interleave with this transaction; the
  // post-commit check below still catches a claim that lands immediately after.
  const ownershipChanged = Symbol("history ownership changed during import");
  const importLocallyOwnedSession = dbModule.db.transaction((session) => {
    const before = dbModule.stmts.getSession.get(session.sessionId);
    if (!isLocalHistoryOwner(before, "claude")) throw ownershipChanged;
    const result = importSession(dbModule, session);
    const after = dbModule.stmts.getSession.get(session.sessionId);
    if (!isLocalHistoryOwner(after, "claude")) throw ownershipChanged;
    return result;
  });

  let projectDirs;
  try {
    projectDirs = fs
      .readdirSync(PROJECTS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return { changed };
  }

  // Files scanned so far this sweep, across all project dirs — drives the
  // cooperative yield below so a huge history never blocks the event loop.
  let scanned = 0;

  for (const projDir of projectDirs) {
    const projPath = path.join(PROJECTS_DIR, projDir);
    let files;
    try {
      files = fs.readdirSync(projPath).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }

    for (const file of files) {
      // Cooperative yield BEFORE the per-file work, so it covers the unchanged
      // -file fast paths below (statSync + a getSession query) that otherwise
      // never await. Without this, a cold-cache sweep of a large projects tree
      // runs thousands of files back-to-back with no yield and freezes the
      // desktop app's window (its server shares the Electron main event loop —
      // see SWEEP_YIELD_EVERY_FILES). The heavy-parse path keeps its own yield
      // further down; this one is what makes the common skip path cooperative.
      if (scanned > 0 && scanned % SWEEP_YIELD_EVERY_FILES === 0) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      scanned++;

      const sourcePath = path.join(projPath, file);
      let mtime;
      try {
        mtime = fs.statSync(sourcePath).mtimeMs;
      } catch {
        continue;
      }
      if (mtimeCache.get(sourcePath) === mtime) continue; // unchanged since last sweep

      try {
        const sessionId = path.basename(file, ".jsonl");
        const existingRow = dbModule.stmts.getSession.get(sessionId);
        if (!isLocalHistoryOwner(existingRow, "claude")) continue;
        // Cold-cache fast path (e.g. the immediate sweep on every restart, when
        // `mtimeCache` is empty): if the session already exists and the file has
        // NOT advanced past what we've already ingested, skip the full transcript
        // parse entirely — just record the mtime. `updated_at` is bumped to >=
        // the file mtime whenever we import the file or a hook ingests from it,
        // so `mtime <= updated_at` means there is nothing new to read. A grown
        // no-hook session (mtime > updated_at) still falls through and re-parses,
        // which is the whole point of the sweep. This keeps restart cost O(new /
        // changed files) instead of re-parsing every transcript on disk.
        if (existingRow) {
          const seenMs = Date.parse(existingRow.updated_at);
          if (Number.isFinite(seenMs) && mtime <= seenMs) {
            mtimeCache.set(sourcePath, mtime);
            continue;
          }
        }
        const existed = !!existingRow;
        const session = await parseSessionForImport(projPath, sourcePath);
        if (!session) {
          // An unusable local file cannot change ownership; cache it so a bad
          // transcript does not get reparsed on every sweep.
          mtimeCache.set(sourcePath, mtime);
          continue;
        }
        // The parse above yielded the event loop, so remote-sync may have
        // claimed this id meanwhile. Re-check ownership before any write or
        // publication (snapshot, change report), not just token usage.
        const currentRow = dbModule.stmts.getSession.get(session.sessionId);
        if (!isLocalHistoryOwner(currentRow, "claude")) continue;

        const result = importLocallyOwnedSession(session);
        // Another database client can claim the row immediately after the
        // transaction commits. Re-check before publishing local ownership
        // through the durable snapshot, cache, or WebSocket change report.
        const importedRow = dbModule.stmts.getSession.get(session.sessionId);
        if (!isLocalHistoryOwner(importedRow, "claude")) continue;
        snapshotTranscript(session._sourceJsonlPath, session.sessionId);
        // A brand-new session is always a real change. An existing one only
        // counts when importSession actually wrote new events (not skipped).
        if (!existed || !result.skipped) {
          changed.push({ sessionId: session.sessionId, isNew: !existed });
        }
        // Cache only after the ownership-accepted path completed. A foreign
        // row may later be purged, at which point this unchanged native file
        // must remain eligible for import.
        mtimeCache.set(sourcePath, mtime);
        // Cooperative yield after a heavy re-parse (this file fell through the
        // fast path, so its full transcript + subagents were just parsed and
        // imported synchronously). A cold sweep can re-parse many multi-MB
        // transcripts back-to-back; without yielding, that monopolizes the
        // event loop and starves the HTTP API + WebSocket handshake. The
        // fast-path skip above `continue`s before reaching here, so unchanged
        // files never pay this cost.
        await new Promise((resolve) => setImmediate(resolve));
      } catch {
        // Ownership races and per-file failures are non-fatal. Do not cache
        // either: a later sweep must be able to retry once ownership or I/O
        // conditions change.
        /* retry on the next sweep */
      }
    }
  }

  return { changed };
}

/**
 * Re-derive token totals for CLAUDE sessions that already exist in the DB from
 * their transcripts (parent + subagents) and refresh token_usage.
 *
 * A session's transcript is located by scanning ~/.claude/projects/ for the
 * default `<proj>/<sid>.jsonl` layout, falling back to the `transcript_path`
 * persisted on the session row; sessions with neither are counted in
 * `missingFiles` and left untouched. Codex sessions are excluded outright —
 * their usage comes from rollout journals, not Claude transcripts.
 *
 * Default mode writes through replaceTokenUsage, so it is safe to run
 * repeatedly and never reduces a total (the baseline high-water mark).
 * `options.resetBaselines` instead clears each session's non-workflow rows and
 * writes the re-derivation as the whole truth with zeroed baselines — the
 * repair for databases inflated before usage was reconciled per message.id.
 * `options.all` widens the sweep beyond `imported`-marked sessions.
 *
 * Returns { reconciled, sessionsTouched, modelsWritten, missingFiles }.
 */
async function reconcileTokens(dbModule, options = {}) {
  const onProgress = typeof options.onProgress === "function" ? options.onProgress : () => {};
  const counters = { reconciled: 0, sessionsTouched: 0, modelsWritten: 0, missingFiles: 0 };

  // A missing scan root is an EMPTY directory listing, not a reason to bail:
  // sessions can carry a `transcript_path` pointing outside this tree (a custom
  // import directory, a non-default CLAUDE_HOME), and returning early here
  // would leave those repairable sessions with stale token rows.
  let projectDirs = [];
  try {
    projectDirs = fs
      .readdirSync(PROJECTS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    /* no projects tree — fall through to the persisted-path sweep below */
  }

  // Build a map of session_id -> JSONL path so we only parse files for sessions
  // already present in the DB.
  const sessionPaths = new Map();
  for (const projDir of projectDirs) {
    const projPath = path.join(PROJECTS_DIR, projDir);
    let files;
    try {
      files = fs.readdirSync(projPath).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }
    for (const f of files) {
      const sid = path.basename(f, ".jsonl");
      sessionPaths.set(sid, path.join(projPath, f));
    }
  }

  // options.all widens the sweep from imported sessions to every CLAUDE
  // session whose transcript is still on disk — needed to repair rows written
  // by the live ingestion path (they don't carry the imported marker).
  //
  // The `provider = 'claude'` filter is a SAFETY GUARD, not an optimization.
  // Codex sessions' token_usage is derived from rollout journals via
  // upsertCodexTokenDelta, never from a Claude JSONL transcript. Feeding a
  // Codex transcript to parseSessionFile would produce a bogus derivation, and
  // in reset mode the sweep clears a session's rows before writing — so
  // including them would DELETE real Codex usage and replace it with garbage.
  // They were previously excluded only by accident (their transcripts live
  // outside PROJECTS_DIR, so the directory scan never matched them); resolving
  // `transcript_path` below removes that accident, hence the explicit filter.
  const known = options.all
    ? dbModule.db
        .prepare("SELECT id, transcript_path FROM sessions WHERE provider = 'claude'")
        .all()
    : dbModule.db
        .prepare(
          "SELECT id, transcript_path FROM sessions WHERE provider = 'claude' AND metadata LIKE '%\"imported\":true%'"
        )
        .all();

  const total = known.length;
  let processed = 0;

  const writeOptions = { resetBaselines: !!options.resetBaselines };
  // In reset mode the re-derived totals are the whole truth for the session,
  // so stale bucket rows whose (model, speed, geo, tier) key no longer occurs
  // in the corrected derivation must not survive — clear before writing.
  // Workflow rows (service_tier = 'workflow') are owned by workflow-ingest
  // and derived from run journals, not transcripts — this sweep can't rebuild
  // them, so it must not delete them.
  const clearSessionTokens = options.resetBaselines
    ? dbModule.db.prepare(
        "DELETE FROM token_usage WHERE session_id = ? AND service_tier != 'workflow'"
      )
    : null;
  const tx = dbModule.db.transaction((batch) => {
    for (const { sessionId, tokens } of batch) {
      if (clearSessionTokens) clearSessionTokens.run(sessionId);
      const written = writeSessionTokens(dbModule, sessionId, tokens, writeOptions);
      if (written > 0) {
        counters.sessionsTouched++;
        counters.modelsWritten += written;
      }
      counters.reconciled++;
    }
  });

  let batch = [];
  const FLUSH = 50;

  for (const { id: sessionId, transcript_path: storedPath } of known) {
    processed++;
    // Prefer the PROJECTS_DIR scan (the default `<proj>/<sid>.jsonl` layout),
    // then fall back to the transcript path persisted on the session row. The
    // scan alone misses every Claude session whose transcript lives outside
    // the default tree — e.g. one imported from a custom directory via
    // `ccam import path`, or a non-default CLAUDE_HOME — which would silently
    // leave those sessions un-repaired despite having a transcript on disk.
    let jsonlPath = sessionPaths.get(sessionId);
    if (!jsonlPath && storedPath && storedPath.endsWith(".jsonl")) {
      try {
        if (fs.statSync(storedPath).isFile()) jsonlPath = storedPath;
      } catch {
        /* stale path — treated as missing below */
      }
    }
    if (!jsonlPath) {
      counters.missingFiles++;
      if (processed % 25 === 0) onProgress({ processed, total, counters });
      continue;
    }

    try {
      const session = await parseSessionFile(jsonlPath);
      if (!session) {
        if (processed % 25 === 0) onProgress({ processed, total, counters });
        continue;
      }

      // Attach subagents discovered next to this session.
      const subPaths = findSessionSubagents(jsonlPath);
      if (subPaths.length > 0) {
        session.parsedSubagents = [];
        for (const sp of subPaths) {
          try {
            const subData = await parseSubagentFile(sp);
            if (subData) session.parsedSubagents.push(subData);
          } catch {
            /* non-fatal */
          }
        }
      }

      const tokens = combineSessionTokens(session);
      // In reset mode an EMPTY corrected derivation still has to reach the
      // transaction: the session's stale rows must be cleared even when
      // nothing replaces them.
      if (Object.keys(tokens).length > 0 || writeOptions.resetBaselines) {
        batch.push({ sessionId, tokens });
        if (batch.length >= FLUSH) {
          tx(batch);
          batch = [];
        }
      } else {
        counters.reconciled++;
      }
    } catch {
      /* non-fatal — keep going */
    }

    if (processed % 25 === 0) onProgress({ processed, total, counters });
  }
  if (batch.length > 0) tx(batch);

  onProgress({ processed, total, counters });
  return counters;
}

// CLI entrypoint
if (require.main === module) {
  const dryRun = process.argv.includes("--dry-run");
  const reconcile = process.argv.includes("--reconcile-tokens");
  const reconcileAll = process.argv.includes("--all");
  const resetBaselines = process.argv.includes("--reset-baselines");
  const projectIdx = process.argv.indexOf("--project");
  const projectFilter = projectIdx !== -1 ? process.argv[projectIdx + 1] : null;

  (async () => {
    console.log("Claude Code Session Importer");
    console.log("============================");
    if (dryRun) console.log("DRY RUN - no data will be written\n");
    if (reconcile) {
      const scope = reconcileAll
        ? "every session whose transcript is still on disk"
        : "already-imported sessions";
      console.log(
        resetBaselines
          ? `REPAIR — re-deriving token totals for ${scope} and zeroing compaction baselines\n`
          : `RECONCILE — refreshing token totals for ${scope}\n`
      );
    }
    if (projectFilter) console.log(`Filtering to project: ${projectFilter}\n`);

    if (!fs.existsSync(PROJECTS_DIR)) {
      console.error(`Projects directory not found: ${PROJECTS_DIR}`);
      process.exit(1);
    }

    if (reconcile) {
      // reconcileTokens has no dry-run support — writes (and in reset mode,
      // deletes) happen inside its transaction. Refuse rather than pretend.
      if (dryRun) {
        console.error("--dry-run is not supported with --reconcile-tokens; aborting.");
        process.exit(1);
      }
      // The reset repair re-derives totals from transcripts parsed OUTSIDE
      // the write transaction, so a live dashboard ingesting hooks in
      // parallel can be clobbered with a stale reading (lost update). Refuse
      // while a dashboard answers on any known port.
      if (resetBaselines) {
        const { resolveAllDashboardPorts } = require("../server/lib/server-info");
        for (const port of resolveAllDashboardPorts()) {
          let reason = null;
          try {
            const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
              signal: AbortSignal.timeout(2000),
            });
            // Any response at all means something is listening. A non-2xx
            // dashboard is still a running writer, so it must block the repair
            // just as a healthy one does.
            reason = res.ok ? "is running" : `answered with HTTP ${res.status}`;
          } catch (err) {
            // ONLY a refused connection proves nothing is listening. A timeout
            // or any other transport error is ambiguous — a busy dashboard
            // that failed to answer within the deadline is still writing — so
            // fail closed rather than assuming the port is free.
            const code = err?.cause?.code || err?.code || err?.name;
            if (code !== "ECONNREFUSED") {
              reason = `could not be probed (${code || "unknown error"})`;
            }
          }
          if (reason) {
            console.error(
              `A dashboard server on port ${port} ${reason} — stop it before running` +
                ` --reconcile-tokens --reset-baselines (live hook ingestion races the repair).` +
                ` The repair parses transcripts outside its write transaction, so a` +
                ` concurrent writer can be clobbered with stale totals.`
            );
            process.exit(1);
          }
        }
      }
      const dbModule = require("../server/db");
      const before = dbModule.db
        .prepare(
          `SELECT
             COALESCE(SUM(input_tokens + baseline_input), 0) AS i,
             COALESCE(SUM(output_tokens + baseline_output), 0) AS o,
             COALESCE(SUM(cache_read_tokens + baseline_cache_read), 0) AS cr,
             COALESCE(SUM(cache_write_tokens + baseline_cache_write), 0) AS cw
           FROM token_usage`
        )
        .get();
      const result = await reconcileTokens(dbModule, {
        all: reconcileAll,
        resetBaselines,
        onProgress: ({ processed, total, counters }) => {
          process.stdout.write(
            `  reconciling ${processed}/${total} (touched: ${counters.sessionsTouched}, models: ${counters.modelsWritten})\r`
          );
        },
      });
      const after = dbModule.db
        .prepare(
          `SELECT
             COALESCE(SUM(input_tokens + baseline_input), 0) AS i,
             COALESCE(SUM(output_tokens + baseline_output), 0) AS o,
             COALESCE(SUM(cache_read_tokens + baseline_cache_read), 0) AS cr,
             COALESCE(SUM(cache_write_tokens + baseline_cache_write), 0) AS cw
           FROM token_usage`
        )
        .get();
      console.log(`\nReconciled ${result.reconciled} sessions.`);
      console.log(`Sessions whose tokens changed: ${result.sessionsTouched}`);
      console.log(`Token rows written: ${result.modelsWritten}`);
      if (result.missingFiles > 0) {
        console.log(`Sessions with no JSONL on disk (skipped): ${result.missingFiles}`);
      }
      const fmt = (n) => Number(n).toLocaleString();
      console.log("");
      console.log("Token totals (before → after):");
      console.log(
        `  input:       ${fmt(before.i)}  →  ${fmt(after.i)}  (Δ ${fmt(after.i - before.i)})`
      );
      console.log(
        `  output:      ${fmt(before.o)}  →  ${fmt(after.o)}  (Δ ${fmt(after.o - before.o)})`
      );
      console.log(
        `  cache_read:  ${fmt(before.cr)}  →  ${fmt(after.cr)}  (Δ ${fmt(after.cr - before.cr)})`
      );
      console.log(
        `  cache_write: ${fmt(before.cw)}  →  ${fmt(after.cw)}  (Δ ${fmt(after.cw - before.cw)})`
      );
      console.log("\nDone.");
      return;
    }

    if (dryRun) {
      const projectDirs = fs
        .readdirSync(PROJECTS_DIR, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);

      let total = 0;
      for (const projDir of projectDirs) {
        if (projectFilter && !projDir.includes(projectFilter)) continue;
        const projPath = path.join(PROJECTS_DIR, projDir);
        const files = fs.readdirSync(projPath).filter((f) => f.endsWith(".jsonl"));
        if (files.length === 0) continue;

        const label = projDir.replace(/^C--/, "").replace(/-/g, "/");
        console.log(`\nProject: ${label} (${files.length} sessions)`);

        for (const file of files) {
          total++;
          try {
            const session = await parseSessionFile(path.join(projPath, file));
            if (!session) {
              console.log(`  SKIP ${file} (empty)`);
              continue;
            }
            const totalTok = Object.values(session.tokensByModel).reduce(
              (s, t) => s + t.input + t.output,
              0
            );
            console.log(
              `  ${session.sessionId.slice(0, 12)}... | ${session.name.slice(0, 40).padEnd(40)} | msgs: ${session.userMessages}/${session.assistantMessages} | teams: ${session.teams.length} | models: ${[...new Set(Object.values(session.tokensByModel).map((t) => t.model))].join(",")} | tokens: ${totalTok}`
            );
          } catch (err) {
            console.error(`  ERROR ${file}: ${err.message}`);
          }
        }
      }
      console.log(`\nTotal: ${total} session files`);
    } else {
      const dbModule = require("../server/db");
      const result = await importAllSessions(dbModule);
      console.log(`Imported: ${result.imported}`);
      console.log(`Skipped: ${result.skipped}`);
      if (result.errors > 0) console.log(`Errors: ${result.errors}`);
    }
    console.log("Done.");
  })().catch((err) => {
    console.error("Fatal:", err);
    process.exit(1);
  });
}

/**
 * Scan a single JSONL file for isCompactSummary entries.
 * Synchronous and lightweight — reads the file once.
 */
function findCompactionsInFile(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const compactions = [];
  const content = fs.readFileSync(filePath, "utf8");
  for (const line of content.split("\n")) {
    if (!line) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.isCompactSummary) {
        compactions.push({ uuid: entry.uuid || null, timestamp: entry.timestamp || null });
      }
    } catch {
      continue;
    }
  }
  return compactions;
}

/**
 * Recursively walk a directory and collect all `.jsonl` file paths.
 * Symlinks are followed lazily; failures are silent (non-fatal).
 */
function collectJsonlFiles(rootDir) {
  const out = [];
  const stack = [rootDir];
  const seen = new Set();
  while (stack.length) {
    const dir = stack.pop();
    let real;
    try {
      real = fs.realpathSync(dir);
    } catch {
      continue;
    }
    if (seen.has(real)) continue;
    seen.add(real);
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        out.push(full);
      } else if (ent.isSymbolicLink()) {
        try {
          const st = fs.statSync(full);
          if (st.isDirectory()) stack.push(full);
          else if (st.isFile() && full.endsWith(".jsonl")) out.push(full);
        } catch {
          /* dangling symlink */
        }
      }
    }
  }
  return out;
}

/**
 * Classify a JSONL file as "session" or "subagent" based on its parent directory.
 * Subagents live under a `subagents/` folder (either directly or as a sibling of
 * a session-id folder). Anything else is treated as a top-level session.
 */
function classifyJsonl(filePath) {
  // Any transcript living under a `subagents/` directory at ANY depth is a
  // subagent, not a top-level session — this includes the flat
  // `<sid>/subagents/agent-*.jsonl` layout AND the dynamic-workflow tree
  // `<sid>/subagents/workflows/<runId>/agent-*.jsonl`. Walking the whole
  // ancestor chain (rather than just parent/grandparent) stops workflow
  // inner-agent files from being misimported as bogus top-level sessions when a
  // user points the directory importer at a tree that contains workflow runs.
  // Split on BOTH separators rather than the platform-specific path.sep:
  // transcript paths can arrive in POSIX form even on Windows (forwarded
  // household hooks, imported trees, the unit tests), and splitting a
  // "/a/b/subagents/x.jsonl" path on "\\" would yield one giant segment that
  // never equals "subagents", misclassifying every subagent as a session.
  const segments = path.dirname(filePath).split(/[\\/]/);
  if (segments.includes("subagents")) return "subagent";
  return "session";
}

/**
 * Given a session JSONL path, return any subagent JSONLs that belong to it.
 * Handles two common layouts:
 *   1) <projectDir>/<sessionId>/subagents/*.jsonl   (Claude Code default)
 *   2) <projectDir>/subagents/<sessionId>/*.jsonl   (alternative)
 * Returns absolute paths.
 */
function findSessionSubagents(sessionJsonlPath) {
  const dir = path.dirname(sessionJsonlPath);
  const sessionId = path.basename(sessionJsonlPath, ".jsonl");
  const candidates = [
    path.join(dir, sessionId, "subagents"),
    path.join(dir, "subagents", sessionId),
  ];
  const result = [];
  for (const c of candidates) {
    try {
      if (!fs.existsSync(c)) continue;
      const files = fs.readdirSync(c).filter((f) => f.endsWith(".jsonl"));
      for (const f of files) result.push(path.join(c, f));
    } catch {
      /* non-fatal */
    }
  }
  return result;
}

/**
 * Given a session JSONL path, return any Workflow-tool inner-agent transcripts,
 * which Claude Code writes NESTED at
 *   <sessionId>/subagents/workflows/<runId>/agent-*.jsonl
 * (one level deeper than the flat sub-agent transcripts findSessionSubagents
 * returns). Kept separate so the regular sub-agent import path is unchanged —
 * these are summarized by the Workflow-run ingest, not imported as sub-agents —
 * while the snapshot writer can still preserve them for the Conversation tab.
 *
 * Each entry is { abs, rel } where `rel` is the path relative to the session's
 * `subagents` root (e.g. "workflows/<runId>/agent-<id>.jsonl"), so the snapshot
 * can mirror the live nested layout exactly.
 */
function findSessionWorkflowSubagents(sessionJsonlPath) {
  const dir = path.dirname(sessionJsonlPath);
  const sessionId = path.basename(sessionJsonlPath, ".jsonl");
  const subagentRoots = [
    path.join(dir, sessionId, "subagents"),
    path.join(dir, "subagents", sessionId),
  ];
  const result = [];
  for (const root of subagentRoots) {
    const workflowsDir = path.join(root, "workflows");
    try {
      if (!fs.existsSync(workflowsDir)) continue;
      for (const d of fs.readdirSync(workflowsDir, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        const runDir = path.join(workflowsDir, d.name);
        for (const f of fs.readdirSync(runDir).filter((x) => x.endsWith(".jsonl"))) {
          result.push({
            abs: path.join(runDir, f),
            rel: path.join("workflows", d.name, f),
          });
        }
      }
    } catch {
      /* non-fatal */
    }
  }
  return result;
}

/**
 * Generalized importer that accepts any root directory.
 *
 * Walks `rootDir` recursively, classifies every `.jsonl` as session or
 * subagent, and runs the same `importSession` pipeline used by auto-import
 * on server startup — so token sums, cost calculations, compactions,
 * subagents, tool events, API errors, and turn durations match the live
 * ingest path exactly.
 *
 * @param {object} dbModule - { db, stmts } from ../server/db
 * @param {string} rootDir - any directory containing Claude Code JSONL files
 * @param {object} [options]
 * @param {(progress: {phase: string, processed: number, total: number, current?: string, counters?: object}) => void} [options.onProgress]
 * @param {{id: string, key: string}} [options.originSource] - remote source that
 *   owns this tree: new rows are inserted with `source = id` and
 *   `metadata.origin_host = key` atomically (one savepoint per session).
 * @param {(sessionId: string) => boolean} [options.isExcludedSession] - true for a
 *   session id owned by another source (remote-sync passes "its row belongs to a
 *   different source, `local` included"). Such transcripts are skipped ENTIRELY —
 *   no events, no tokens, no transcript snapshot, no attached or orphan subagent
 *   files — so a mirrored copy can never write into a session this tree does
 *   not own. Ownership is checked again inside the write transaction because
 *   parsing yields to local ingestion; new remote rows are stamped atomically.
 * @returns {Promise<{imported: number, skipped: number, backfilled: number, errors: number, sessionsSeen: number, filesScanned: number, excluded: number, excludedIds: string[], excludedSubagentFiles: number}>}
 */
async function importFromDirectory(dbModule, rootDir, options = {}) {
  const onProgress = typeof options.onProgress === "function" ? options.onProgress : () => {};
  const counters = {
    imported: 0,
    skipped: 0,
    backfilled: 0,
    errors: 0,
    sessionsSeen: 0,
    filesScanned: 0,
    // Unique main-session ids left out (a duplicated id counts once); subagent
    // files are counted apart; excludedIds is capped at 50 entries.
    excluded: 0,
    excludedIds: [],
    excludedSubagentFiles: 0,
  };
  const excludedSeen = new Set();
  const noteExcludedSession = (id) => {
    if (excludedSeen.has(id)) return;
    excludedSeen.add(id);
    counters.excluded++;
    if (counters.excludedIds.length < 50) counters.excludedIds.push(id);
  };
  const isExcluded = (id) => {
    if (!id) return false;
    if (!options.originSource && !isLocalHistoryOwner(dbModule.stmts.getSession.get(id), "claude"))
      return true;
    if (typeof options.isExcludedSession !== "function") return false;
    return !!options.isExcludedSession(id);
  };
  // Orphan-subagent layouts name their parent session by path position; the
  // same two candidates are used to attach them below.
  const orphanParentCandidates = (file) => {
    const parts = file.split(path.sep);
    const idx = parts.lastIndexOf("subagents");
    if (idx < 0) return [];
    const out = [];
    if (idx - 1 >= 0) out.push(parts[idx - 1]);
    if (idx + 1 < parts.length) out.push(parts[idx + 1]);
    return out;
  };

  if (!fs.existsSync(rootDir)) return counters;
  const st = fs.statSync(rootDir);
  if (!st.isDirectory()) return counters;

  onProgress({ phase: "scan", processed: 0, total: 0, counters });
  const jsonlFiles = collectJsonlFiles(rootDir);
  counters.filesScanned = jsonlFiles.length;
  onProgress({ phase: "parse", processed: 0, total: jsonlFiles.length, counters });

  const sessionFiles = [];
  const standaloneSubagentFiles = [];
  for (const f of jsonlFiles) {
    if (classifyJsonl(f) === "subagent") {
      standaloneSubagentFiles.push(f);
    } else if (isExcluded(path.basename(f, ".jsonl")))
      noteExcludedSession(path.basename(f, ".jsonl"));
    else sessionFiles.push(f);
  }

  const parsedSessions = [];
  for (let i = 0; i < sessionFiles.length; i++) {
    const f = sessionFiles[i];
    try {
      const session = await parseSessionFile(f);
      if (!session) {
        counters.skipped++;
        onProgress({
          phase: "parse",
          processed: i + 1,
          total: sessionFiles.length,
          current: f,
          counters,
        });
        continue;
      }

      // Attach subagents discovered next to this session JSONL.
      const subPaths = findSessionSubagents(f);
      if (subPaths.length > 0) {
        session.parsedSubagents = [];
        for (const sp of subPaths) {
          try {
            const subData = await parseSubagentFile(sp);
            if (subData) session.parsedSubagents.push(subData);
          } catch {
            /* non-fatal */
          }
        }
      }

      // Remember where this session's JSONL came from so we can snapshot it
      // into the dashboard's data dir after the metadata import — the
      // Conversation tab reads transcripts from disk, not the DB.
      session._sourceJsonlPath = f;
      parsedSessions.push(session);
      counters.sessionsSeen++;
    } catch {
      counters.errors++;
    }
    if ((i + 1) % 5 === 0 || i === sessionFiles.length - 1) {
      onProgress({
        phase: "parse",
        processed: i + 1,
        total: sessionFiles.length,
        current: f,
        counters,
      });
    }
  }

  if (parsedSessions.length > 0) {
    const acceptedSessions = [];
    const importBatch = dbModule.db.transaction((sessions) => {
      for (const session of sessions) {
        try {
          // Nested transaction = savepoint: a failure part-way through one
          // session (e.g. while stamping its source) rolls that session back.
          const result = dbModule.db.transaction(() => {
            if (isExcluded(session.sessionId)) return { excluded: true };
            return importSession(dbModule, session, { originSource: options.originSource });
          })();
          if (result.excluded) {
            noteExcludedSession(session.sessionId);
            continue;
          }
          acceptedSessions.push(session);
          if (result.skipped && !result.backfilled) counters.skipped++;
          else if (result.backfilled) counters.backfilled++;
          else counters.imported++;
        } catch {
          counters.errors++;
        }
      }
    });
    importBatch(parsedSessions);

    // Snapshot each session's transcript into the dashboard's data dir so the
    // Conversation tab survives Claude Code's cleanupPeriodDays pruning. Done
    // outside the DB transaction since it's filesystem I/O.
    for (const session of acceptedSessions) {
      if (session._sourceJsonlPath) {
        snapshotTranscript(session._sourceJsonlPath, session.sessionId);
      }
    }

    // Link Workflow-tool inner agents to their run for any imported session that
    // carries an on-disk workflow journal — the same offline/headless/CI/cluster
    // gap importAllSessions closes, but for a directory import. Runs outside the
    // DB transaction (async) and is idempotent.
    await ingestWorkflowsForBatch(
      dbModule,
      acceptedSessions.filter((s) => s._sourceJsonlPath),
      { isExcludedSession: isExcluded }
    );
  }

  // Orphan subagent JSONLs (parent session not present in DB or not among the
  // session files we just imported) — try to attach them to whichever session
  // already exists in the DB, if any. Claude Code uses two layouts in the
  // wild: <projectDir>/<sessionId>/subagents/*.jsonl (parent == subagents'
  // parent) and <projectDir>/subagents/<sessionId>/*.jsonl (parent == child
  // of subagents). We probe both candidates and trust whichever one is a
  // known session in the DB.
  if (standaloneSubagentFiles.length > 0) {
    for (const sf of standaloneSubagentFiles) {
      try {
        const subData = await parseSubagentFile(sf);
        if (!subData) continue;
        const candidates = orphanParentCandidates(sf);
        if (candidates.length === 0) continue;
        let sessionId = null;
        for (const c of candidates) {
          if (!c) continue;
          if (isExcluded(c)) {
            counters.excludedSubagentFiles++;
            break;
          }
          if (dbModule.stmts.getSession.get(c)) {
            sessionId = c;
            break;
          }
        }
        if (!sessionId) continue;
        const mainAgentId = `${sessionId}-main`;
        if (importSubagentFromJsonl(dbModule, sessionId, mainAgentId, subData) > 0) {
          counters.backfilled++;
        }
      } catch {
        counters.errors++;
      }
    }
  }

  onProgress({
    phase: "complete",
    processed: sessionFiles.length,
    total: sessionFiles.length,
    counters,
  });
  return counters;
}

/**
 * Scan a single session's `subagents/` directory and import any subagent
 * JSONL files into the events table. Used for live ingestion (e.g. on
 * SubagentStop hook) so each subagent's tool calls show up under its own
 * agent_id without waiting for the periodic scanner.
 *
 * Returns `{ imported, created }` — `imported` counts files seen, `created`
 * counts new agent + event rows.
 */
async function scanAndImportSubagents(dbModule, sessionId, transcriptPath, opts = {}) {
  if (!sessionId || !transcriptPath) return { imported: 0, created: 0 };
  const subDir = path.join(path.dirname(transcriptPath), sessionId, "subagents");
  try {
    await fs.promises.access(subDir);
  } catch {
    return { imported: 0, created: 0 };
  }

  const subFiles = (await fs.promises.readdir(subDir)).filter((f) => f.endsWith(".jsonl"));
  if (subFiles.length === 0) return { imported: 0, created: 0 };

  const { db } = dbModule;
  const mainAgentId = `${sessionId}-main`;
  let created = 0;
  const parsedSubagents = [];
  for (const sf of subFiles) {
    try {
      const subData = await parseSubagentFile(path.join(subDir, sf));
      if (!subData) continue;
      parsedSubagents.push(subData);
      created += importSubagentFromJsonl(dbModule, sessionId, mainAgentId, subData);
    } catch {
      // non-fatal — partial JSONL files are common during a live run
    }
  }

  // Repoint nested subagents under their true spawner. Rows are inserted flat
  // under main (a single subagent JSONL carries no spawner id); the spawner's
  // transcript names each child it spawned, so we can rebuild the real tree.
  let reparented = 0;
  try {
    reparented = reconcileSubagentParents(dbModule, sessionId, mainAgentId, parsedSubagents);
  } catch {
    // non-fatal — hierarchy correction is best-effort during a live run
  }

  // Attribute each subagent's token usage to ITS OWN model (issue #185).
  // A Haiku QA agent under an Opus orchestrator must keep its own (cheaper)
  // token bucket instead of being priced at the orchestrator's rate.
  //
  // We deliberately SKIP any bucket whose model the authoritative live writer
  // already wrote. server/routes/hooks.js passes the model set from its main +
  // flat-subagent combination; writing one again from a different scope would
  // trip replaceTokenUsage's compaction baseline-shift
  // (excluded < stored ⇒ baseline += stored) and inflate the total. The caller
  // passes opts.parentModels; we also fold in the stored session.model as a
  // fallback for older callers. The scanner still stamps each agent's own
  // metadata.tokens before this session-level write filter. Subagent JSONLs are
  // append-only, so any remaining per-model sum only grows between SubagentStop
  // sweeps — never a spurious drop.
  if (parsedSubagents.length > 0) {
    try {
      const parentModels = new Set();
      const sessionRow = db.prepare("SELECT model FROM sessions WHERE id = ?").get(sessionId);
      if (sessionRow && sessionRow.model) parentModels.add(sessionRow.model);
      if (Array.isArray(opts.parentModels)) {
        for (const m of opts.parentModels) if (m) parentModels.add(m);
      }
      const combined = combineSessionTokens({ tokensByModel: null, parsedSubagents });
      const subOnly = {};
      for (const [key, tok] of Object.entries(combined)) {
        // Exclude by MODEL only, even though token_usage keys on the full
        // (model, speed, geo, tier) tuple. This is intentionally coarser: a
        // same-model/different-tier sub (e.g. parent Opus standard, sub Opus
        // batch) lands on a distinct key the main writer never touches, so it
        // would be safe to write — but skipping it only causes a benign live
        // under-count that the authoritative reconcile path later repairs.
        // Erring toward under-count (never inflation) is the correct direction.
        if (tok.model && !parentModels.has(tok.model)) subOnly[key] = tok;
      }
      writeSessionTokens(dbModule, sessionId, subOnly);
    } catch {
      // non-fatal — token attribution is best-effort during a live run
    }
  }

  return { imported: subFiles.length, created, reparented };
}

/**
 * Backfill metadata.tokens onto existing subagent rows that predate per-agent
 * cost tracking. New imports and live SubagentStop scans stamp each subagent's
 * own token buckets inline, but a historical session whose transcript never
 * changes again is mtime-skipped by syncDefaultProjects — so its subagents would
 * never gain a per-agent cost and their cards would show none. This re-parses
 * the subagent transcripts for any session that still has a non-compaction
 * subagent missing the tokens key and stamps them.
 *
 * METADATA ONLY — the boot repair updates existing native local Claude
 * subagents, without creating agents or replaying events. Archived remote
 * histories retain origin_host and are excluded even if their source is local.
 * Ordinary imports still repair missing spawn/tool events. Session token_usage
 * is never written by this boot repair.
 *
 * Idempotent and self-limiting: once a row has a tokens key it drops out of the
 * driving query, so steady-state startups do near-zero work.
 */
async function backfillSubagentTokenMetadata(dbModule) {
  const { db } = dbModule;
  let sessions;
  try {
    // Every session still holding a non-compaction subagent without a tokens
    // key. Note: NOT filtered on transcript_path — most imported sessions have
    // it NULL, yet their transcript is still on disk at the derivable
    // <projectsDir>/<slug>/<sid>.jsonl path, so we resolve it below.
    sessions = db
      .prepare(
        `SELECT DISTINCT s.id AS session_id, s.transcript_path AS tp,
                s.metadata AS meta
         FROM agents a JOIN sessions s ON s.id = a.session_id
         WHERE a.type = 'subagent'
           AND COALESCE(s.provider, 'claude') = 'claude'
           AND COALESCE(s.source, 'local') = 'local'
           AND (a.subagent_type IS NULL OR a.subagent_type != 'compaction')
           AND (a.metadata IS NULL OR a.metadata NOT LIKE '%"tokens":%')`
      )
      .all();
  } catch {
    return { sessions: 0, stamped: 0 };
  }
  let stamped = 0;
  let scanned = 0;
  for (const s of sessions) {
    if (!isNativeLocalClaudeSession(dbModule.stmts.getSession.get(s.session_id))) continue;
    // Resolve the session transcript path: prefer the stored column when the
    // file still exists, else derive it from the projects dir + slug (imported
    // sessions leave transcript_path NULL). findSessionSubagents then covers
    // BOTH on-disk layouts (<dir>/<sid>/subagents and <dir>/subagents/<sid>).
    let transcriptPath = s.tp && fs.existsSync(s.tp) ? s.tp : null;
    if (!transcriptPath) {
      let slug = null;
      try {
        slug = s.meta ? JSON.parse(s.meta).slug : null;
      } catch {
        slug = null;
      }
      if (slug) {
        const candidate = path.join(PROJECTS_DIR, slug, `${s.session_id}.jsonl`);
        // The file itself may be gone, but findSessionSubagents only needs the
        // path to derive the sibling subagents dir — so accept the candidate as
        // long as its directory exists.
        if (fs.existsSync(path.dirname(candidate))) transcriptPath = candidate;
      }
    }
    if (!transcriptPath) continue; // can't locate the transcript tree — skip
    let subFiles;
    try {
      subFiles = findSessionSubagents(transcriptPath);
    } catch {
      continue;
    }
    if (!subFiles || subFiles.length === 0) continue;
    scanned++;
    const mainAgentId = `${s.session_id}-main`;
    for (const file of subFiles) {
      try {
        const subData = await parseSubagentFile(file);
        if (!subData) continue;
        stamped += importSubagentFromJsonl(dbModule, s.session_id, mainAgentId, subData, {
          metadataOnly: true,
        });
      } catch {
        /* non-fatal — partial or unrelated files are common */
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  return { sessions: scanned, stamped };
}

module.exports = {
  importAllSessions,
  syncDefaultProjects,
  importFromDirectory,
  backfillCompactions,
  importCompactions,
  importSubagents,
  importApiErrors,
  importSubagentFromJsonl,
  backfillSubagentTokenMetadata,
  reconcileSubagentParents,
  parseSessionFile,
  parseSubagentFile,
  findCompactionsInFile,
  collectJsonlFiles,
  classifyJsonl,
  findSessionSubagents,
  findSessionWorkflowSubagents,
  snapshotTranscript,
  importSession,
  scanAndImportSubagents,
  combineSessionTokens,
  writeSessionTokens,
  reconcileTokens,
};
