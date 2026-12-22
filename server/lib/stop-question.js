/**
 * @file Decides whether a finished Claude Code turn ended by asking the user
 * something, so a Stop can be recorded as awaiting_reason "question" (the user
 * owes an answer) instead of "stop" (idle, nothing pending). Two signals:
 * the turn's closing question card (the desktop app's `wrap_up` tool with an
 * `ask`), and a final message whose last line is a question. Fail-safe: any
 * read or parse problem returns false, which keeps the plain "stop" reason.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const fs = require("node:fs");

/**
 * Bytes read from the end of the transcript, where a turn's closing card sits.
 * Deliberately bounded, since this runs while the hook is being ingested. Best
 * effort: a card followed by more than this much transcript is not seen, so
 * that Stop is "question" only if its final message line is one.
 */
const TAIL_BYTES = 512 * 1024;

/** Trailing characters that may follow a question mark at the end of a line
 *  (markdown emphasis, code ticks, closing quotes or brackets). */
const TRAILING_DECORATION = /[\s*_`'")\]}»”’]+$/u;

/** A fence line: up to three spaces of indent, then 3+ backticks or tildes. */
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/**
 * True when the last non-empty prose line of the message (outside fenced code
 * blocks) ends with a question mark. Fences follow CommonMark: a block closes
 * only on a fence of the same character, at least as long as its opener, with
 * nothing but whitespace after it; an unclosed block runs to the end. Prose
 * before a trailing code block is kept, so "Proceed?" followed by a snippet
 * still counts as a question.
 *
 * @param {unknown} message - The turn's final assistant text (`last_assistant_message`).
 * @returns {boolean}
 */
function endsWithQuestion(message) {
  if (typeof message !== "string" || !message.trim()) return false;
  let fence = null; // { char, length } of the open fence, or null outside code
  let last = "";
  for (const raw of message.split(/\r?\n/)) {
    const match = FENCE.exec(raw);
    if (fence) {
      if (
        match &&
        match[1][0] === fence.char &&
        match[1].length >= fence.length &&
        !match[2].trim()
      ) {
        fence = null;
      }
      continue;
    }
    if (match && !(match[1][0] === "`" && match[2].includes("`"))) {
      fence = { char: match[1][0], length: match[1].length };
      continue;
    }
    const line = raw.trim();
    if (line) last = line;
  }
  const stripped = last.replace(TRAILING_DECORATION, "");
  return stripped.endsWith("?") || stripped.endsWith("？");
}

/** Text of a transcript entry's message, for classifying injected entries. */
function leadingText(content) {
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? (content.find((part) => part && part.type === "text") || {}).text || ""
        : "";
  return text.replace(/^\s+/, "");
}

/** True for text the harness injects in place of a human prompt. */
function isHarnessText(lead) {
  return lead.startsWith("<task-notification") || lead.startsWith("[SYSTEM NOTIFICATION");
}

/**
 * True for a transcript entry that is a real human prompt, which starts a new
 * turn: a `user` entry that is not a tool result or a harness injection
 * (`isMeta`, task notifications, system-notification banners - the same rules
 * as the transcript viewer's sender classifier), or a prompt the user typed
 * while Claude was mid-turn (a nonempty `queued_command` attachment, which has
 * no `user` entry of its own). As in the viewer (`routes/sessions.js`), older
 * builds omit `origin` on typed prompts, so a missing origin counts as human
 * unless the text is a harness notification; any other origin does not.
 */
function isUserPrompt(entry) {
  if (!entry) return false;
  if (entry.type === "attachment") {
    const att = entry.attachment;
    if (!att || att.type !== "queued_command") return false;
    const queued = leadingText(att.prompt);
    if (!queued || isHarnessText(queued)) return false;
    const kind = typeof att.origin?.kind === "string" ? att.origin.kind : null;
    return kind === null || kind === "human";
  }
  if (entry.type !== "user") return false;
  if (entry.isMeta === true || entry.toolUseResult !== undefined) return false;
  const content = entry.message?.content;
  if (Array.isArray(content) && content.some((part) => part && part.type === "tool_result")) {
    return false;
  }
  if (typeof content !== "string" && !Array.isArray(content)) return false;
  return !isHarnessText(leadingText(content));
}

/** The `ask` of a closing question card in this assistant entry, if any. */
function closingAsk(entry) {
  if (!entry || entry.type !== "assistant") return null;
  const content = entry.message?.content;
  if (!Array.isArray(content)) return null;
  for (const part of content) {
    if (
      part &&
      part.type === "tool_use" &&
      typeof part.name === "string" &&
      /(^|__)wrap_up$/.test(part.name) &&
      typeof part.input?.ask === "string" &&
      part.input.ask.trim()
    ) {
      return part.input.ask.trim();
    }
  }
  return null;
}

/**
 * Open a transcript only if it is a regular file. This runs synchronously while
 * a hook is being ingested, so it must never block: opening a named pipe waits
 * for a writer. The path is checked before opening, opened non-blocking where
 * the platform supports it (in case it is swapped in between), and the opened
 * descriptor is checked again.
 *
 * @param {string} file - Path from the hook payload.
 * @returns {{ fd: number, size: number } | null} Null for anything not a regular file.
 */
function openRegularFile(file) {
  if (!fs.statSync(file).isFile()) return null;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
  try {
    const stat = fs.fstatSync(fd);
    if (stat.isFile()) return { fd, size: stat.size };
  } catch {
    /* fall through and close */
  }
  fs.closeSync(fd);
  return null;
}

/**
 * True when the current turn (everything after the last real user prompt)
 * ended with a closing question card. Reads only the last TAIL_BYTES of the
 * transcript, so a card further back than that is missed.
 *
 * @param {unknown} transcriptPath - Path to the session's JSONL transcript.
 * @returns {boolean}
 */
function turnEndedWithAsk(transcriptPath) {
  if (typeof transcriptPath !== "string" || !transcriptPath) return false;
  let fd;
  try {
    const opened = openRegularFile(transcriptPath);
    if (!opened) return false;
    fd = opened.fd;
    const { size } = opened;
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString("utf8").split("\n");
    if (start > 0) lines.shift(); // first line may be cut mid-record
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (isUserPrompt(entry)) return false;
      if (closingAsk(entry)) return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * The awaiting_reason for a non-error Stop: "question" when the turn ended by
 * asking the user something, otherwise "stop".
 *
 * @param {object} data - Stop hook payload.
 * @returns {"question" | "stop"}
 */
function stopAwaitingReason(data) {
  if (!data || typeof data !== "object") return "stop";
  if (turnEndedWithAsk(data.transcript_path)) return "question";
  if (endsWithQuestion(data.last_assistant_message)) return "question";
  return "stop";
}

module.exports = { endsWithQuestion, turnEndedWithAsk, stopAwaitingReason };
