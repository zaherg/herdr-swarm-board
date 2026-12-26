// Zero-dependency read-only collector for Antigravity (agy) CLI swarms and sessions.
// Reads only swarm files, compact transcripts, undelivered stop notices, and
// conversation_summaries.db (read-only). Never reads OAuth tokens or daemon secrets.

import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve as resolvePath, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ID_RE = /^[0-9a-f-]{8,}$/i;
const V1_REALM_RE = /^[A-Za-z0-9_-]{1,64}$/;
const V2_HINT_RE = /^[A-Za-z0-9_-]{1,255}$/;
const V1_ACTOR_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}(?:@[A-Za-z0-9][A-Za-z0-9_.-]{0,63})?$/;
const V1_LEAF_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const NAME_RUNE = /[\p{L}\p{Nd}_-]/u;

const ROLE_WORKER_RE = /^(?:narrator|monitor)(?:-\d+)?$/;
const REVIEW_ROLE_RE = /(?:^|-)(?:verif|review|audit|eval)/i;
const VIEW_MAX_BYTES = 64 * 1024;
const BRIEF_MAX_CHARS = 2600;
const UNDELIVERED_MAX_BYTES = 512 * 1024;
const TAIL_INITIAL_BYTES = 256 * 1024;
const TAIL_MAX_BYTES = 1024 * 1024;
const STUCK_MS = 10 * 60 * 1000;
const STEP_ERROR_SETTLE_MS = 60 * 1000;
const QUESTION_WINDOW_MS = 2 * 60 * 60 * 1000;
const DB_LAG_GRACE_MS = 30 * 1000;
const DIRECT_WINDOW_MS = 48 * 60 * 60 * 1000;
const DEFAULT_MAX_DIRECT = 24;
const QUOTA_RE = /RESOURCE_EXHAUSTED|quota|\b429\b|exhausted your capacity|rate.?limit/i;
const CANCEL_RE = /\b(?:context cancel(?:ed|led)|user cancel(?:ed|led)|request cancel(?:ed|led)|cancel(?:ed|led) by user|aborted by user)\b/i;
const BACKGROUND_TASK_RE = /background task with task id: (\S+)/;
const TASKS_STOPPED_RE = /^\[Notice\] All your (?:subagents and )?background tasks have been stopped/;
const SYSTEM_MSG_TAG = "\n<SYSTEM_MESSAGE>\n";
const MESSAGE_ENVELOPE_RE = /^\[Message\] (?:timestamp=\S+ )?sender=(\S+) (?:priority=\S+ )?content=([\s\S]*)$/;
const RUNNING_STATUSES = new Set(["CASCADE_RUN_STATUS_RUNNING", "CASCADE_RUN_STATUS_BUSY", "CASCADE_RUN_STATUS_CANCELING"]);

const BOARD_ACTIVITY = {
  swarm_wait: "Waiting for posts",
  read_board: "Reading the board",
  post_message: "Posting to the board",
};

function safeReaddir(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function statOf(path) {
  try {
    const s = statSync(path);
    return { mtime: s.mtimeMs, size: s.size, ino: s.ino, isFile: s.isFile(), isDir: s.isDirectory() };
  } catch {
    return { mtime: 0, size: -1, ino: 0, isFile: false, isDir: false };
  }
}

function isQualifiedId(id) {
  if (typeof id !== "string" || id.includes("..")) return false;
  const parts = id.split("/");
  if (parts[0] === "v1" && parts.length === 4) {
    return V1_REALM_RE.test(parts[1]) && V1_ACTOR_RE.test(parts[2]) && V1_LEAF_RE.test(parts[3]);
  }
  if (parts[0] === "v2" && parts.length === 5) {
    return V1_REALM_RE.test(parts[1]) && V1_ACTOR_RE.test(parts[2]) && V2_HINT_RE.test(parts[3]) && V1_LEAF_RE.test(parts[4]);
  }
  return false;
}

export function isValidConversationId(id) {
  return typeof id === "string" && (ID_RE.test(id) || isQualifiedId(id));
}

function getBrainPrefix(appData) {
  try {
    const real = realpathSync(join(appData, "brain"));
    return real.endsWith(sep) ? real : real + sep;
  } catch {
    return "";
  }
}

export function withinBrain(brainPrefix, targetPath, fileOnly = false) {
  if (!brainPrefix || !targetPath) return false;
  const s = statOf(targetPath);
  if (s.size < 0) return false;
  if (fileOnly && !s.isFile) return false;
  try {
    return realpathSync(targetPath).startsWith(brainPrefix);
  } catch {
    return false;
  }
}

function brainPath(appData, id, ...rel) {
  if (!appData || !isValidConversationId(id)) return null;
  const root = resolvePath(appData, "brain");
  const rootPrefix = root.endsWith(sep) ? root : root + sep;
  const sub = resolvePath(root, ...id.split("/"));
  if (!sub.startsWith(rootPrefix)) return null;
  return join(sub, ...rel);
}

function readJsonFile(path, brainPrefix, maxBytes = Infinity) {
  if (!withinBrain(brainPrefix, path, true)) return null;
  const s = statOf(path);
  if (s.size < 0 || s.size > maxBytes) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8"));
    return parsed && typeof parsed === "object" ? { data: parsed, mtime: s.mtime } : null;
  } catch {
    return null;
  }
}

function listQualifiedIds(appData, brainPrefix) {
  const out = [];
  for (const version of ["v1", "v2"]) {
    const versionDir = join(appData, "brain", version);
    if (!withinBrain(brainPrefix, versionDir)) continue;
    for (const realm of safeReaddir(versionDir)) {
      const realmDir = join(versionDir, realm);
      if (!V1_REALM_RE.test(realm) || !withinBrain(brainPrefix, realmDir)) continue;
      for (const actor of safeReaddir(realmDir)) {
        const actorDir = join(realmDir, actor);
        if (actor.includes("..") || !V1_ACTOR_RE.test(actor) || !withinBrain(brainPrefix, actorDir)) continue;
        if (version === "v1") {
          for (const leaf of safeReaddir(actorDir)) {
            if (V1_LEAF_RE.test(leaf)) out.push(`v1/${realm}/${actor}/${leaf}`);
          }
          continue;
        }
        for (const hint of safeReaddir(actorDir)) {
          const hintDir = join(actorDir, hint);
          if (!V2_HINT_RE.test(hint) || !withinBrain(brainPrefix, hintDir)) continue;
          for (const leaf of safeReaddir(hintDir)) {
            if (V1_LEAF_RE.test(leaf)) out.push(`v2/${realm}/${actor}/${hint}/${leaf}`);
          }
        }
      }
    }
  }
  return out;
}

function roleOf(name, m) {
  const r = typeof m?.role === "string" ? m.role : "";
  if (r && r !== "worker") return r;
  const match = /^(narrator|monitor)(?:-\d+)?$/.exec(String(name ?? ""));
  return match ? match[1] : r || "worker";
}

function isRoleWorker(name, m) {
  const r = roleOf(name, m);
  return Boolean((r && r !== "worker" && r !== "coordinator") || ROLE_WORKER_RE.test(String(name ?? "")));
}

function unquote(v) {
  if (typeof v !== "string") return v == null ? "" : String(v);
  const s = v.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      return String(JSON.parse(s));
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

function oneLine(s, maxLen = 96) {
  const out = String(s || "")
    .replace(/!?\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (out.length <= maxLen) return out;
  return `${out.slice(0, Math.max(1, maxLen - 3)).trimEnd()}...`;
}

function capText(s, maxLen = BRIEF_MAX_CHARS) {
  const str = String(s ?? "");
  if (str.length <= maxLen) return str;
  return `${str.slice(0, Math.max(1, maxLen - 3)).trimEnd()}...`;
}

function statKey(path) {
  const s = statOf(path);
  return s.size < 0 ? "-" : `${Math.floor(s.mtime)}:${s.size}:${s.ino}`;
}

function pickNarratorMember(rawMembers) {
  let fallback = null;
  for (const n of Object.keys(rawMembers)) {
    const m = rawMembers[n];
    if (!m || typeof m !== "object") continue;
    if (roleOf(n, m) === "narrator") {
      fallback = m;
      if (!m.killed) return m;
    }
  }
  return fallback;
}

function computeEtag(appData, brainPrefix, swarmEntries, directRows, maxDirect, now) {
  const h = createHash("sha1");
  h.update(`b:${Math.floor(now / 60_000)}|m:${maxDirect}|`);
  h.update(`db:${statKey(join(appData, "conversation_summaries.db"))}:${statKey(join(appData, "conversation_summaries.db-wal"))}|`);
  h.update(`ann:${statKey(join(appData, "annotations"))}|`);
  for (const { swarmId, sDir, membersFile } of swarmEntries) {
    h.update(`s:${swarmId}:`);
    for (const f of ["members.json", "board.jsonl", "plan.json", "view.json", "swarm.json"]) {
      h.update(`${f}=${statKey(join(sDir, f))},`);
    }
    const rawMembers = membersFile.data.members && typeof membersFile.data.members === "object" ? membersFile.data.members : {};
    const narrator = pickNarratorMember(rawMembers);
    if (narrator?.conversation_id && isValidConversationId(narrator.conversation_id)) {
      const altView = brainPath(appData, narrator.conversation_id, "swarm_view", "view.json");
      if (altView) h.update(`nv=${statKey(altView)},`);
    }
    for (const name of Object.keys(rawMembers).sort()) {
      const m = rawMembers[name];
      const convId = m && typeof m.conversation_id === "string" ? m.conversation_id : "";
      if (!convId || !isValidConversationId(convId)) continue;
      const trPath = brainPath(appData, convId, ".system_generated", "logs", "transcript.jsonl");
      const undelPath = brainPath(appData, convId, ".system_generated", "messages", "undelivered");
      if (trPath) h.update(`t:${convId}=${statKey(trPath)},`);
      if (undelPath && withinBrain(brainPrefix, undelPath)) h.update(`u:${convId}=${statKey(undelPath)},`);
    }
    h.update("|");
  }
  for (const row of directRows) {
    const convId = row.conversation_id;
    if (!convId || !isValidConversationId(convId)) continue;
    const trPath = brainPath(appData, convId, ".system_generated", "logs", "transcript.jsonl");
    const undelPath = brainPath(appData, convId, ".system_generated", "messages", "undelivered");
    if (trPath) h.update(`dt:${convId}=${statKey(trPath)},`);
    if (undelPath && withinBrain(brainPrefix, undelPath)) h.update(`du:${convId}=${statKey(undelPath)},`);
    if (!convId.includes("/") && !convId.includes("\\")) {
      h.update(`da:${convId}=${statKey(join(appData, "annotations", `${convId}.pbtxt`))},`);
    }
  }
  return h.digest("hex");
}

function parseTimestamp(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (typeof value !== "string" || !value.trim()) return null;
  let normalized = value.trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(normalized)) {
    normalized = normalized.replace(" ", "T");
  }
  // Normalize Go time.Time tails like " +0000 UTC" or " +0300 +03" to ISO offsets.
  normalized = normalized.replace(/\s+([+-])(\d{2})(\d{2})(?:\s+\S+)?$/, "$1$2:$3");
  // Drop sub-millisecond fractional digits so Date.parse handles Go timestamps consistently.
  normalized = normalized.replace(/(\.\d{3})\d+/, "$1");
  const ms = Date.parse(normalized);
  if (!Number.isFinite(ms) || ms < 31536000000) return null; // ignore Go zero-time 0001-01-01
  return ms;
}

function namedToken(lowerText, lowerName) {
  if (!lowerName) return false;
  for (let i = lowerText.indexOf("@"); i >= 0; i = lowerText.indexOf("@", i + 1)) {
    if (i > 0) {
      const before = [...lowerText.slice(Math.max(0, i - 2), i)].pop();
      if (NAME_RUNE.test(before)) continue;
    }
    if (!lowerText.startsWith(lowerName, i + 1)) continue;
    const j = i + 1 + lowerName.length;
    if (j >= lowerText.length) return true;
    if (!NAME_RUNE.test(String.fromCodePoint(lowerText.codePointAt(j)))) return true;
  }
  return false;
}

function namedMention(lowerText, lowerName) {
  if (namedToken(lowerText, lowerName)) return true;
  const m = lowerName.match(/^(.+)-\d+$/);
  return m ? namedToken(lowerText, m[1]) : false;
}

export function mentionsOf(text, names) {
  const lower = String(text || "").toLowerCase();
  return {
    mentions: names.filter((n) => namedMention(lower, String(n).toLowerCase())),
    all: namedMention(lower, "all"),
  };
}

function describeToolCall(tc) {
  const name = tc?.name || "";
  if (!name) return "";
  if (BOARD_ACTIVITY[name]) return BOARD_ACTIVITY[name];
  const args = tc.args && typeof tc.args === "object" ? tc.args : {};
  const summary = unquote(args.toolSummary) || unquote(args.toolAction);
  if (summary) return oneLine(summary);
  const path = unquote(args.Path || args.AbsolutePath || args.TargetFile);
  if (path) {
    const verb = { read_file: "Read", write_file: "Write", edit_file: "Edit" }[name];
    if (verb) return `${verb} ${basename(path)}`;
  }
  if (name === "code_search" && args.Query) return oneLine(`Search ${unquote(args.Query)}`);
  if (name === "swarm" && args.action) return oneLine(`swarm ${unquote(args.action)} ${unquote(args.name)}`);
  return name;
}

function thinkingHeading(thinking) {
  if (typeof thinking !== "string") return "";
  const hs = [...thinking.matchAll(/(?:^|\n)\s*\*\*([^*\n]{3,96})\*\*\s*(?=\n|$)/g)];
  return hs.length ? oneLine(hs[hs.length - 1][1]) : "";
}

export function isUiOnlySystemMessage(step) {
  return (
    step.type === "SYSTEM_MESSAGE" &&
    step.source === "SYSTEM_SDK" &&
    step.status === "DONE" &&
    !step.error &&
    (step.content === undefined || step.content === null || step.content === "") &&
    (!Array.isArray(step.media) || step.media.length === 0)
  );
}

function stopFromMessage(sender, content) {
  return {
    all: sender === "system" && TASKS_STOPPED_RE.test(content),
    taskId: sender && content.startsWith(`Task id "${sender}" `) ? sender : "",
  };
}

function stopFromSystemStep(stepContent) {
  let body = stepContent;
  if (body.startsWith("The following is a <SYSTEM_MESSAGE>")) {
    const tag = body.indexOf(SYSTEM_MSG_TAG);
    if (tag >= 0) body = body.slice(tag + SYSTEM_MSG_TAG.length);
  }
  const m = MESSAGE_ENVELOPE_RE.exec(body);
  return m ? stopFromMessage(m[1], m[2]) : null;
}

export function turnEnded(lines) {
  const results = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    let step;
    try {
      step = JSON.parse(lines[i]);
    } catch {
      return false;
    }
    if (!step || typeof step !== "object") return false;
    if (isUiOnlySystemMessage(step)) continue;
    if (results.length === 0 && (step.status === "CANCELED" || step.status === "CANCELLED")) return true;
    if (step.type === "GENERIC") {
      results.unshift(step);
      continue;
    }
    if (step.type !== "PLANNER_RESPONSE") return false;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    if (calls.length === 0) return results.length === 0;
    const wait = calls.findIndex((c) => c?.name === "swarm_wait");
    return wait >= 0 && results.length >= calls.length && results[wait].status === "DONE";
  }
  return false;
}

export function backgroundCommands(lines) {
  if (!lines.some((line) => BACKGROUND_TASK_RE.test(line))) return [];
  const running = new Map();
  let calls = [];
  let plannerIndex = NaN;
  let results = 0;
  for (const line of lines) {
    let step;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }
    if (!step || typeof step !== "object") continue;
    const content = typeof step.content === "string" ? step.content : "";
    if (step.type === "PLANNER_RESPONSE") {
      calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      plannerIndex = step.step_index;
      results = 0;
    } else if (step.type === "GENERIC") {
      const byIndex = Number.isInteger(step.step_index) && Number.isInteger(plannerIndex);
      const call = calls[byIndex ? step.step_index - plannerIndex - 1 : results];
      results += 1;
      if (call?.name === "manage_task" && step.status === "DONE" && unquote(call.args?.Action) === "kill") {
        const killed = unquote(call.args?.TaskId);
        for (const id of running.keys()) {
          if (id === killed || id.endsWith(`/${killed}`)) running.delete(id);
        }
      }
      const id = step.status === "RUNNING" ? BACKGROUND_TASK_RE.exec(content)?.[1] : "";
      if (id && call?.name === "run_command" && unquote(call.args?.IsDaemon) !== "true") {
        running.set(id, describeToolCall(call));
      }
    } else if (step.type === "SYSTEM_MESSAGE") {
      const stop = stopFromSystemStep(content);
      if (stop?.all) running.clear();
      if (stop?.taskId) running.delete(stop.taskId);
    }
  }
  return [...running.entries()];
}

function finalReply(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    let step;
    try {
      step = JSON.parse(lines[i]);
    } catch {
      return null;
    }
    if (!step || typeof step !== "object") return null;
    if (isUiOnlySystemMessage(step)) continue;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    return step.type === "PLANNER_RESPONSE" && calls.length === 0 ? String(step.content || "") : null;
  }
  return null;
}

export function replyQuestion(text) {
  const plain = String(text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^[ \t]*<details\b[\s\S]*?<\/details>/gim, " ")
    .replace(/^[ \t]*>.*$/gm, " ")
    .replace(/^[ \t]*\|.*\|[ \t]*$/gm, " ")
    .replace(/^[ \t]*#{1,6}\s+.*$/gm, " ")
    .replace(/`([^`\n]*)`/g, (_, s) => s.replace(/\?/g, ""))
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/"[^"\n]*"|\u201c[^\u201d\n]*\u201d/g, " ")
    .replace(/(^|[\s(])'([^'\n]*)'(?=[\s.,;:!?)]|$)/g, (_, pre, s) => `${pre}'${s.replace(/\?/g, "")}'`)
    .replace(/\*\*|__/g, "");
  const qs = plain
    .split(/\n+|(?<=[.!?])\s+/)
    .map((x) => x.replace(/^[\s*-]+/, "").trim())
    .filter((x) => /\?$/.test(x) && x.length > 3);
  return qs.length ? oneLine(qs[qs.length - 1], 200) : "";
}

function readExact(fd, length, position) {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const n = readSync(fd, buf, total, length - total, position + total);
    if (n <= 0) return null;
    total += n;
  }
  return buf;
}

function splitNonEmptyLines(text) {
  const out = [];
  for (const line of text.split("\n")) {
    if (line.trim()) out.push(line);
  }
  return out;
}

function inferStepCount(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    let step;
    try {
      step = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (!step || typeof step !== "object") continue;
    if (Number.isFinite(step.step_index) && step.step_index >= 0) {
      return Math.max(lines.length, Math.floor(step.step_index) + 1 + (lines.length - 1 - i));
    }
    break;
  }
  return lines.length;
}

function activeBackgroundCommands(appData, brainPrefix, conv, commands) {
  if (!commands.length) return [];
  const msgDir = brainPath(appData, conv, ".system_generated", "messages");
  const undelivered = msgDir && join(msgDir, "undelivered");
  if (!undelivered || !withinBrain(brainPrefix, undelivered)) return commands;
  const ids = safeReaddir(undelivered);
  if (!ids.length) return commands;
  const active = new Set(commands.map(([taskId]) => taskId));
  for (const id of ids) {
    if (!id || id.startsWith(".") || id.includes("/") || id.includes("\\")) continue;
    const msgPath = join(msgDir, `${id}.json`);
    if (!withinBrain(brainPrefix, msgPath, true)) continue;
    const s = statOf(msgPath);
    if (s.size < 0 || s.size > UNDELIVERED_MAX_BYTES) continue;
    try {
      const msg = JSON.parse(readFileSync(msgPath, "utf-8"));
      if (!msg || typeof msg !== "object") continue;
      const stop = stopFromMessage(
        typeof msg.sender === "string" ? msg.sender : "",
        typeof msg.content === "string" ? msg.content : ""
      );
      if (stop.all) return [];
      if (stop.taskId && active.delete(stop.taskId) && !active.size) return [];
    } catch {
      // Ignore torn message files.
    }
  }
  return active.size === commands.length ? commands : commands.filter(([taskId]) => active.has(taskId));
}

export function summarizeTranscriptLines(lines, mtime, isPartial = false, now = Date.now()) {
  let steps = inferStepCount(lines);
  let activity = "";
  let activityKind = "";
  let last = null;
  let bounded = !isPartial;
  for (let i = lines.length - 1; i >= 0; i--) {
    let step;
    try {
      step = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (!step || typeof step !== "object") continue;
    if (isUiOnlySystemMessage(step)) continue;
    if (!last) {
      last = {
        type: String(step.type || ""),
        status: String(step.status || ""),
        error: typeof step.error === "string" ? oneLine(step.error, 240) : "",
      };
    }
    if (step.type === "USER_INPUT") {
      bounded = true;
      break;
    }
    if (step.type !== "PLANNER_RESPONSE") continue;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    if (calls.some((tc) => tc?.name === "swarm_wait")) {
      bounded = true;
      break;
    }
    const labeled = calls.filter((tc) => describeToolCall(tc)).pop();
    const label = labeled ? describeToolCall(labeled) : "";
    const heading = thinkingHeading(step.thinking);
    if (label) {
      activity = label;
      activityKind = "tool";
      bounded = true;
      break;
    }
    if (heading) {
      activity = heading;
      activityKind = "thinking";
      bounded = true;
      break;
    }
  }
  if (!bounded && isPartial) return null;
  const ended = turnEnded(lines);
  const reply = finalReply(lines);
  const replied = reply !== null;
  const replyAsk = replied ? replyQuestion(reply) : "";
  const replySummary = reply ? oneLine(reply.replace(/^#+\s*/gm, ""), 160) : "";
  const bgCommands = ended && !replyAsk ? backgroundCommands(lines) : [];
  let failure = null;
  if (last) {
    const isCanceled = last.status === "CANCELED" || last.status === "CANCELLED" || CANCEL_RE.test(last.error || "");
    if (!isCanceled) {
      const modelError = last.type === "ERROR_MESSAGE";
      const settledToolError = last.status === "ERROR" && now - (mtime || 0) >= STEP_ERROR_SETTLE_MS;
      if (modelError || settledToolError) {
        const text = last.error || (modelError ? "model error" : "step failed");
        failure = { kind: QUOTA_RE.test(text) ? "quota" : "error", text };
      }
    }
  }
  return {
    steps,
    activity,
    activityKind,
    last,
    idle: ended,
    replied,
    replyAsk,
    replySummary,
    mtime,
    bgCommands,
    failure,
  };
}

function readTranscriptSummary(appData, brainPrefix, conv, now) {
  const path = brainPath(appData, conv, ".system_generated", "logs", "transcript.jsonl");
  if (!path || !withinBrain(brainPrefix, path, true)) return null;
  let fd = -1;
  try {
    fd = openSync(path, "r");
    const fs = fstatSync(fd);
    let summary = null;
    if (fs.size <= TAIL_INITIAL_BYTES) {
      const buf = readExact(fd, fs.size, 0);
      if (buf) summary = summarizeTranscriptLines(splitNonEmptyLines(buf.toString("utf-8")), fs.mtimeMs, false, now);
    } else {
      for (let win = TAIL_INITIAL_BYTES; win <= TAIL_MAX_BYTES; win *= 2) {
        const capped = Math.min(win, fs.size);
        const start = fs.size - capped;
        const buf = readExact(fd, capped, start);
        if (!buf) break;
        let text = buf.toString("utf-8");
        if (start > 0) {
          const nl = text.indexOf("\n");
          if (nl < 0) continue;
          text = text.slice(nl + 1);
        }
        const lines = splitNonEmptyLines(text);
        if (!lines.length) continue;
        summary = summarizeTranscriptLines(lines, fs.mtimeMs, start > 0, now);
        if (summary) break;
        if (capped >= fs.size) {
          summary = summarizeTranscriptLines(lines, fs.mtimeMs, false, now);
          break;
        }
      }
      if (!summary) {
        const buf = readExact(fd, Math.min(TAIL_MAX_BYTES, fs.size), Math.max(0, fs.size - TAIL_MAX_BYTES));
        if (buf) {
          let text = buf.toString("utf-8");
          if (fs.size > TAIL_MAX_BYTES) {
            const nl = text.indexOf("\n");
            if (nl >= 0) text = text.slice(nl + 1);
          }
          summary = summarizeTranscriptLines(splitNonEmptyLines(text), fs.mtimeMs, false, now);
        }
      }
    }
    if (!summary) return null;
    if (summary.bgCommands?.length) {
      const active = activeBackgroundCommands(appData, brainPrefix, conv, summary.bgCommands);
      if (active.length) {
        return {
          ...summary,
          idle: false,
          background: true,
          activity: active[active.length - 1][1],
          activityKind: "tool",
        };
      }
    }
    return { ...summary, background: false };
  } catch {
    return null;
  } finally {
    if (fd >= 0) try { closeSync(fd); } catch {}
  }
}

function parseWorkspaceUris(raw) {
  if (!raw) return "";
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr) || !arr.length) return "";
    const first = String(arr[0] || "");
    if (first.startsWith("file://")) {
      try {
        return fileURLToPath(first);
      } catch {
        return decodeURIComponent(first.replace(/^file:\/\//, ""));
      }
    }
    return first;
  } catch {
    return "";
  }
}

async function loadSummariesDb(appData, now) {
  const dbPath = join(appData, "conversation_summaries.db");
  const byId = new Map();
  const directCandidates = [];
  if (!existsSync(dbPath)) return { byId, directCandidates, available: false };
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch {
    return { byId, directCandidates, available: false };
  }
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const allMeta = db.prepare(
      `SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
              status, agent_name, parent_conversation_id, spawner_conversation_id,
              not_fully_idle, killed, has_waiting_steps, non_top_level, coordinator
       FROM conversation_summaries`
    ).all();
    for (const row of allMeta) {
      byId.set(row.conversation_id, {
        ...row,
        workspace: parseWorkspaceUris(row.workspace_uris),
        updatedAt: parseTimestamp(row.last_modified_time),
      });
    }
    const cutoff = now - DIRECT_WINDOW_MS;
    for (const row of byId.values()) {
      if (Number(row.non_top_level) !== 0) continue;
      const isRunning = RUNNING_STATUSES.has(row.status) || Boolean(row.not_fully_idle) || Boolean(row.has_waiting_steps);
      if (!isRunning && (!row.updatedAt || row.updatedAt < cutoff)) continue;
      directCandidates.push(row);
    }
    directCandidates.sort((a, b) => {
      const aRun = RUNNING_STATUSES.has(a.status) || a.not_fully_idle || a.has_waiting_steps ? 1 : 0;
      const bRun = RUNNING_STATUSES.has(b.status) || b.not_fully_idle || b.has_waiting_steps ? 1 : 0;
      if (aRun !== bRun) return bRun - aRun;
      return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
    });
    return { byId, directCandidates, available: true };
  } catch {
    return { byId, directCandidates, available: false };
  } finally {
    if (db) try { db.close(); } catch {}
  }
}

function extractLeadingTags(text) {
  let rest = String(text || "").trimStart();
  rest = rest.replace(/^(?:@[A-Za-z0-9][A-Za-z0-9_.-]*[:,]?\s*)+/, "");
  const tags = { done: false, blocked: false, review: false };
  for (;;) {
    const m = /^\[(done|blocked|review)\](?:[\s:,-]+|$)/i.exec(rest);
    if (!m) break;
    tags[m[1].toLowerCase()] = true;
    rest = rest.slice(m[0].length);
  }
  return tags;
}

function resolveExecutionState({ tr, dbRow, now }) {
  const dbRunning = Boolean(dbRow && (RUNNING_STATUSES.has(dbRow.status) || dbRow.not_fully_idle));
  const dbWaiting = Boolean(dbRow?.has_waiting_steps);
  const dbSaysIdle = Boolean(dbRow && !dbRunning && !dbWaiting);
  const transcriptFresherThanDb = Boolean(
    tr?.mtime && dbRow && tr.mtime > (dbRow.updatedAt ?? 0) + 2000 && now - tr.mtime < DB_LAG_GRACE_MS
  );
  const background = Boolean(tr?.background) && (!dbSaysIdle || transcriptFresherThanDb);
  return { dbRunning, dbWaiting, dbSaysIdle, transcriptFresherThanDb, background };
}

function extractBriefGoal(text) {
  const cleaned = String(text || "").replace(/^@\S+\s*/, "").trim();
  const goalMatch = /(?:^|\n)\s*(?:\*\*)?Goal(?:\*\*)?:\s*(.+)/i.exec(cleaned);
  if (goalMatch) return oneLine(goalMatch[1], 110);
  const firstLine = cleaned
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l && !/^read\s+\S+\.md\b/i.test(l));
  return firstLine ? oneLine(firstLine, 110) : "";
}

function cleanPostSummary(text) {
  let s = String(text || "").trim();
  s = s.replace(/^(?:@\S+\s+)+/, "");
  s = s.replace(/^\[(?:done|blocked|review|stall)\]\s*/i, "");
  s = s.replace(/^PASS\b[:\s-]*/i, "");
  s = s.replace(/^#+\s*/gm, "");
  s = s.replace(/\n+/g, " ");
  return oneLine(s, 170);
}

function parseBoardFile(path, brainPrefix) {
  if (!withinBrain(brainPrefix, path, true)) return [];
  let text = "";
  try {
    text = readFileSync(path, "utf-8");
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const m = JSON.parse(line);
      if (m && typeof m === "object") out.push(m);
    } catch {
      // Skip torn trailing line.
    }
  }
  return out;
}

function readViewJson(appData, brainPrefix, dir, narrator) {
  let f = readJsonFile(join(dir, "view.json"), brainPrefix, VIEW_MAX_BYTES);
  if (!f && narrator?.conversation_id && isValidConversationId(narrator.conversation_id)) {
    const alt = brainPath(appData, narrator.conversation_id, "swarm_view", "view.json");
    if (alt) f = readJsonFile(alt, brainPrefix, VIEW_MAX_BYTES);
  }
  return f?.data ?? null;
}

function isArchivedAnnotation(appData, convId) {
  if (!convId || !isValidConversationId(convId) || convId.includes("/") || convId.includes("\\")) return false;
  const annPath = join(appData, "annotations", `${convId}.pbtxt`);
  if (!existsSync(annPath)) return false;
  try {
    const text = readFileSync(annPath, "utf-8");
    return /\barchived\s*:\s*true\b/.test(text);
  } catch {
    return false;
  }
}

function findWorkstreamForMember(viewJson, name) {
  const streams = Array.isArray(viewJson?.workstreams) ? viewJson.workstreams : [];
  return (
    streams.find((ws) => Array.isArray(ws?.owners) && ws.owners.includes(name)) ??
    streams.find((ws) => ws?.id === name) ??
    null
  );
}

function classifySwarmMember({ m, name, role, isRole, tr, memberSummary, postStats, latestBrief, ws, now }) {
  const killed = Boolean(m.killed);
  const exec = resolveExecutionState({ tr, dbRow: memberSummary, now });

  let status = "working";
  if (killed) status = "killed";
  else if (exec.dbRunning || exec.background) status = "working";
  else if (exec.dbWaiting) status = "waiting";
  else if (exec.dbSaysIdle && !exec.transcriptFresherThanDb) status = "waiting";
  else if (m.phase === "STOPPED") status = "waiting";
  else if (typeof tr?.idle === "boolean") status = tr.idle ? "waiting" : "working";
  else if (m.wake_mode === "mentions" || m.wake_mode === "anything") status = "waiting";

  const failure = killed ? null : tr?.failure ?? null;
  const stuck =
    !killed &&
    !isRole &&
    status === "working" &&
    !exec.background &&
    !exec.dbWaiting &&
    Boolean(tr?.mtime) &&
    now - tr.mtime > STUCK_MS;
  const hasActiveDone =
    postStats.lastDoneSeq > 0 &&
    (role === "coordinator"
      ? postStats.lastDoneSeq >= postStats.lastBriefSentSeq
      : postStats.lastDoneSeq >= (latestBrief?.seq ?? 0));
  const blockedNewerThanDone =
    postStats.lastBlockedSeq > 0 && postStats.lastBlockedSeq > postStats.lastDoneSeq;
  const reviewNewerThanDone =
    postStats.lastReviewSeq > 0 && postStats.lastReviewSeq > postStats.lastDoneSeq;

  let attentionKind = null;
  let attentionReason = "";
  if (!killed) {
    if (failure && !(hasActiveDone && tr?.last?.type !== "ERROR_MESSAGE")) {
      attentionKind = failure.kind;
      attentionReason = failure.text;
    } else if (exec.dbWaiting) {
      attentionKind = "blocked";
      attentionReason = "Waiting for user approval or step";
    } else if (stuck) {
      attentionKind = "stuck";
      attentionReason = "No transcript progress for over 10m";
    } else if (blockedNewerThanDone) {
      attentionKind = "blocked";
      attentionReason = cleanPostSummary(postStats.lastBlockedText) || "Reported blocked on board";
    } else if (
      role === "coordinator" &&
      !hasActiveDone &&
      status !== "working" &&
      tr?.replyAsk &&
      (!tr.mtime || now - tr.mtime <= QUESTION_WINDOW_MS)
    ) {
      attentionKind = "question";
      attentionReason = tr.replyAsk;
    }
  }

  let column = "ready";
  if (attentionKind) {
    column = "needs_attention";
  } else if (
    !killed &&
    (ws?.state === "review" ||
      reviewNewerThanDone ||
      (REVIEW_ROLE_RE.test(name) && status === "working" && (tr?.activity || postStats.posts > 0)))
  ) {
    column = "in_review";
  } else if (!killed && status === "working") {
    column = "in_progress";
  } else if (killed || hasActiveDone || ws?.state === "done") {
    column = "done";
  } else {
    column = "ready";
  }

  return { status, column, attentionKind, attentionReason, background: exec.background };
}

export async function collectAgy({
  appData = join(homedir(), ".gemini", "antigravity-cli"),
  maxDirect = DEFAULT_MAX_DIRECT,
  now = Date.now(),
  etag = "",
} = {}) {
  const brainPrefix = getBrainPrefix(appData);

  const swarmEntries = [];
  const swarmConvIds = new Set();
  if (brainPrefix) {
    const brainRoot = join(appData, "brain");
    const seen = new Set();
    const flat = safeReaddir(brainRoot).filter((id) => ID_RE.test(id));
    for (const id of [...flat, ...listQualifiedIds(appData, brainPrefix)]) {
      if (seen.has(id)) continue;
      const sDir = brainPath(appData, id, ".system_generated", "swarm");
      if (!sDir) continue;
      const membersPath = join(sDir, "members.json");
      const membersFile = readJsonFile(membersPath, brainPrefix);
      if (membersFile) {
        seen.add(id);
        swarmEntries.push({ swarmId: id, sDir, membersFile });
        swarmConvIds.add(id);
        const rawMembers = membersFile.data.members && typeof membersFile.data.members === "object" ? membersFile.data.members : {};
        for (const m of Object.values(rawMembers)) {
          if (m && typeof m.conversation_id === "string" && m.conversation_id) {
            swarmConvIds.add(m.conversation_id);
          }
        }
      }
    }
  }
  swarmEntries.sort((a, b) => a.swarmId.localeCompare(b.swarmId));

  const { byId: summaryById, directCandidates } = await loadSummariesDb(appData, now);
  const directRows = directCandidates
    .filter((row) => !swarmConvIds.has(row.conversation_id) && !isArchivedAnnotation(appData, row.conversation_id))
    .slice(0, maxDirect);

  const nextEtag = computeEtag(appData, brainPrefix, swarmEntries, directRows, maxDirect, now);
  if (etag && etag === nextEtag) {
    return {
      harness: "agy",
      unchanged: true,
      etag: nextEtag,
      collectedAt: now,
    };
  }

  const swarms = [];
  const cards = [];
  const messages = [];

  for (const { swarmId, sDir, membersFile } of swarmEntries) {
    const rosterObj = membersFile.data;
    const rawMembers = rosterObj.members && typeof rosterObj.members === "object" ? rosterObj.members : {};
    const names = Object.keys(rawMembers).filter((n) => rawMembers[n] && typeof rawMembers[n] === "object");

    const swarmMeta = readJsonFile(join(sDir, "swarm.json"), brainPrefix)?.data ?? {};
    const createdAtMs = parseTimestamp(swarmMeta.created_at);
    const planJson = readJsonFile(join(sDir, "plan.json"), brainPrefix, VIEW_MAX_BYTES)?.data ?? null;
    const coordSummary = summaryById.get(swarmId) ?? null;
    const swarmTitle =
      (typeof rosterObj.title === "string" && rosterObj.title.trim()) ||
      (typeof planJson?.goal?.title === "string" && planJson.goal.title.trim()) ||
      (typeof coordSummary?.title === "string" && coordSummary.title.trim()) ||
      `Swarm ${swarmId.slice(0, 8)}`;

    const narratorMember = pickNarratorMember(rawMembers);
    const viewJson = readViewJson(appData, brainPrefix, sDir, narratorMember);
    const rawBoard = parseBoardFile(join(sDir, "board.jsonl"), brainPrefix);

    const postStatsByAgent = new Map();
    const firstBriefByMember = new Map();
    const latestBriefByMember = new Map();
    let head = 0;
    let latestTs = parseTimestamp(swarmMeta.created_at) ?? membersFile.mtime ?? 0;

    for (const m of rawBoard) {
      const seq = Number(m.seq) || 0;
      if (seq > head) head = seq;
      const agent = String(m.agent ?? "");
      const text = String(m.text ?? "");
      const time = typeof m.time === "string" ? m.time : "";
      const ts = parseTimestamp(time);
      if (ts && ts > latestTs) latestTs = ts;
      const control = Boolean(m.control && typeof m.control === "object" && !Array.isArray(m.control));
      const channel = typeof m.channel === "string" && m.channel && m.channel !== "main" ? m.channel : null;
      const kind = typeof m.kind === "string" ? m.kind : control ? "control" : "post";
      const { mentions, all } = control ? { mentions: [], all: false } : mentionsOf(text, names);

      messages.push({
        id: `agy:${swarmId}:${seq}`,
        harness: "agy",
        swarmId,
        swarmTitle,
        seq,
        agent,
        kind,
        text,
        time,
        ts,
        mentions,
        all,
        channel,
        control,
      });

      if (control) continue;
      const st = postStatsByAgent.get(agent) ?? {
        posts: 0,
        lastPostSeq: 0,
        lastPostTs: null,
        lastPostText: "",
        lastDoneSeq: 0,
        lastDoneTs: null,
        lastDoneText: "",
        lastBlockedSeq: 0,
        lastBlockedText: "",
        lastReviewSeq: 0,
        lastReviewText: "",
        lastBriefSentSeq: 0,
      };
      st.posts += 1;
      st.lastPostSeq = seq;
      st.lastPostTs = ts ?? st.lastPostTs;
      st.lastPostText = text;
      if (kind !== "brief") {
        const tags = extractLeadingTags(text);
        if (tags.done) {
          st.lastDoneSeq = seq;
          st.lastDoneText = text;
          st.lastDoneTs = ts ?? st.lastDoneTs;
        }
        if (tags.blocked) {
          st.lastBlockedSeq = seq;
          st.lastBlockedText = text;
        }
        if (tags.review) {
          st.lastReviewSeq = seq;
          st.lastReviewText = text;
        }
      }
      if (agent === "coordinator" && kind === "brief" && seq > st.lastBriefSentSeq) {
        st.lastBriefSentSeq = seq;
      }
      postStatsByAgent.set(agent, st);

      if (agent === "coordinator") {
        const directTarget = /^@([^\s,:]+)/.exec(text)?.[1];
        if (kind === "brief" && directTarget && rawMembers[directTarget]) {
          if (!firstBriefByMember.has(directTarget)) firstBriefByMember.set(directTarget, { text, ts, seq });
          latestBriefByMember.set(directTarget, { text, ts, seq });
        } else {
          for (const target of mentions) {
            if (!firstBriefByMember.has(target)) firstBriefByMember.set(target, { text, ts, seq });
            latestBriefByMember.set(target, { text, ts, seq });
          }
        }
      }
    }

    let workspace = coordSummary?.workspace || "";
    let activeCount = 0;
    let waitingCount = 0;
    let attentionCount = 0;
    let killedCount = 0;

    for (const name of names) {
      const m = rawMembers[name];
      const convId = typeof m.conversation_id === "string" ? m.conversation_id : "";
      const role = roleOf(name, m);
      const isRole = isRoleWorker(name, m);
      const memberSummary = convId ? summaryById.get(convId) ?? null : null;
      if (!workspace && memberSummary?.workspace) workspace = memberSummary.workspace;

      const postStats = postStatsByAgent.get(name) ?? {
        posts: 0,
        lastPostSeq: 0,
        lastPostTs: null,
        lastPostText: "",
        lastDoneSeq: 0,
        lastDoneTs: null,
        lastDoneText: "",
        lastBlockedSeq: 0,
        lastBlockedText: "",
        lastReviewSeq: 0,
        lastReviewText: "",
        lastBriefSentSeq: 0,
      };

      const tr = convId ? readTranscriptSummary(appData, brainPrefix, convId, now) : null;
      const convDir = convId ? brainPath(appData, convId) : null;
      const convDirMissing = Boolean(convDir && !existsSync(convDir));
      const effectivelyKilled = Boolean(
        m.killed ||
          m.desired_state === "KILLED" ||
          m.phase === "KILLED" ||
          Number(memberSummary?.killed) === 1 ||
          (convId &&
            convId !== swarmId &&
            (Number(m.last_read_seq) > 0 ||
              Number(m.wait_since) > 0 ||
              Number(m.last_nudged_seq) > 0 ||
              postStats.posts > 0) &&
            !memberSummary &&
            !tr &&
            convDirMissing)
      );
      const effectiveMember = effectivelyKilled === Boolean(m.killed) ? m : { ...m, killed: true };

      const firstBrief = firstBriefByMember.get(name) ?? null;
      const latestBrief = latestBriefByMember.get(name) ?? firstBrief;
      const ws = findWorkstreamForMember(viewJson, name);
      const { status, column, attentionKind, attentionReason, background } = classifySwarmMember({
        m: effectiveMember,
        name,
        role,
        isRole,
        tr,
        memberSummary,
        postStats,
        latestBrief,
        ws,
        now,
      });

      if (effectivelyKilled) killedCount += 1;
      else if (column === "needs_attention") attentionCount += 1;
      else if (status === "working") activeCount += 1;
      else waitingCount += 1;

      const lastReadSeq = Number(m.last_read_seq) || 0;
      const unread = Math.max(0, head - lastReadSeq);
      const taskTitle =
        (planJson?.tasks && typeof planJson.tasks[name] === "string" && planJson.tasks[name].trim()) ||
        (latestBrief ? extractBriefGoal(latestBrief.text) : "") ||
        (typeof ws?.title === "string" && ws.title.trim()) ||
        (typeof memberSummary?.title === "string" && memberSummary.title.trim()) ||
        (role === "coordinator" ? swarmTitle : name);

      let summary = "";
      if (column === "needs_attention") {
        summary = attentionReason || "Needs attention";
      } else if (column === "in_progress") {
        summary = tr?.activity || (latestBrief ? extractBriefGoal(latestBrief.text) : "") || "Working";
      } else if (column === "in_review") {
        summary = tr?.activity || (postStats.lastReviewText ? cleanPostSummary(postStats.lastReviewText) : "") || "In review";
      } else if (column === "done") {
        summary =
          (postStats.lastDoneText ? cleanPostSummary(postStats.lastDoneText) : "") ||
          (postStats.lastPostText ? cleanPostSummary(postStats.lastPostText) : "") ||
          tr?.replySummary ||
          "Completed";
      } else {
        const wakeLabel =
          m.wake_mode === "anything"
            ? "Waiting for any post"
            : m.wake_mode === "mentions"
              ? "Waiting for @mentions"
              : "Ready";
        summary = role === "monitor" ? `Monitor · ${wakeLabel}` : role === "coordinator" ? `Coordinator · ${wakeLabel}` : wakeLabel;
      }

      const doneAt =
        column === "done"
          ? postStats.lastDoneTs ?? postStats.lastPostTs ?? tr?.mtime ?? memberSummary?.updatedAt ?? null
          : null;
      const briefTs = latestBrief?.ts ?? firstBrief?.ts ?? null;
      const turnaroundMs =
        briefTs && doneAt && doneAt >= briefTs
          ? doneAt - briefTs
          : briefTs && postStats.lastPostTs && postStats.lastPostTs >= briefTs && column === "done"
            ? postStats.lastPostTs - briefTs
            : null;
      const updatedAt = Math.max(
        tr?.mtime ?? 0,
        postStats.lastPostTs ?? 0,
        memberSummary?.updatedAt ?? 0,
        briefTs ?? 0
      ) || createdAtMs || null;
      if (updatedAt && updatedAt > latestTs) latestTs = updatedAt;

      const model =
        (typeof m.model === "string" && m.model) ||
        (typeof m.applied_model === "string" && m.applied_model) ||
        (typeof m.desired_model === "string" && m.desired_model) ||
        "";

      cards.push({
        id: `agy:swarm:${swarmId}:${name}`,
        harness: "agy",
        kind: "swarm",
        swarmId,
        swarmTitle,
        conversationId: convId,
        name,
        role,
        isRoleWorker: isRole,
        model,
        title: taskTitle,
        summary,
        brief: capText(latestBrief?.text ?? ""),
        workspace: memberSummary?.workspace || workspace,
        workspaceMode: typeof m.workspace_mode === "string" ? m.workspace_mode : "",
        column,
        status,
        wakeMode: typeof m.wake_mode === "string" ? m.wake_mode : "",
        killed: effectivelyKilled,
        background,
        activity: tr?.activity ?? "",
        activityKind: tr?.activityKind ?? "",
        attentionKind,
        attentionReason,
        steps: tr?.steps ?? Number(memberSummary?.step_count) ?? 0,
        posts: postStats.posts,
        unread,
        lastReadSeq,
        lastPostSeq: postStats.lastPostSeq,
        lastPostTs: postStats.lastPostTs,
        briefTs,
        startedAt: firstBrief?.ts ?? createdAtMs ?? null,
        doneAt,
        turnaroundMs,
        transcriptMtime: tr?.mtime ?? null,
        updatedAt,
        herdrTerminal: null,
        herdrPane: null,
        herdrSpace: null,
        herdrStatus: null,
        herdrMatch: null,
        workstreamState: typeof ws?.state === "string" ? ws.state : null,
      });
    }

    swarms.push({
      id: swarmId,
      harness: "agy",
      title: swarmTitle,
      workspace,
      backend: typeof swarmMeta.backend === "string" ? swarmMeta.backend : "local",
      createdAt: typeof swarmMeta.created_at === "string" ? swarmMeta.created_at : null,
      createdAtMs: createdAtMs ?? null,
      updatedAt: latestTs || membersFile.mtime || 0,
      head,
      messageCount: rawBoard.filter((m) => !(m.control && typeof m.control === "object")).length,
      memberCount: names.length,
      activeCount,
      waitingCount,
      attentionCount,
      killedCount,
      headline: typeof viewJson?.headline === "string" ? viewJson.headline : null,
      phase:
        viewJson?.phase && typeof viewJson.phase === "object" && typeof viewJson.phase.label === "string"
          ? {
              label: viewJson.phase.label,
              index: Number(viewJson.phase.index) || 0,
              total: Number(viewJson.phase.total) || 0,
            }
          : null,
    });
  }

  for (const row of directRows) {
    const convId = row.conversation_id;
    const killed = Number(row.killed) === 1;
    const tr = readTranscriptSummary(appData, brainPrefix, convId, now);
    const exec = resolveExecutionState({ tr, dbRow: row, now });
    const isWorking = !killed && (exec.dbRunning || exec.background || (exec.transcriptFresherThanDb && tr ? !tr.idle : false));
    const failure = killed ? null : tr?.failure ?? null;
    const stuck =
      !killed &&
      !exec.dbWaiting &&
      isWorking &&
      !exec.background &&
      Boolean(tr?.mtime) &&
      now - tr.mtime > STUCK_MS;
    const updatedAt = Math.max(row.updatedAt ?? 0, tr?.mtime ?? 0) || null;

    let attentionKind = null;
    let attentionReason = "";
    if (!killed) {
      if (failure) {
        attentionKind = failure.kind;
        attentionReason = failure.text;
      } else if (exec.dbWaiting) {
        attentionKind = "blocked";
        attentionReason = "Waiting for user approval or step";
      } else if (tr?.replyAsk && !isWorking && (!updatedAt || now - updatedAt <= QUESTION_WINDOW_MS)) {
        attentionKind = "question";
        attentionReason = tr.replyAsk;
      } else if (stuck) {
        attentionKind = "stuck";
        attentionReason = "No transcript progress for over 10m";
      }
    }

    let column = "done";
    let status = "idle";
    if (killed) {
      column = "done";
      status = "killed";
    } else if (attentionKind) {
      column = "needs_attention";
      status = isWorking ? "working" : "waiting";
    } else if (isWorking) {
      column = "in_progress";
      status = "working";
    } else if ((Number(row.step_count) || 0) === 0 && !tr?.steps) {
      column = "ready";
      status = "waiting";
    } else {
      column = "done";
      status = "idle";
    }

    const title =
      (typeof row.title === "string" && row.title.trim()) ||
      (typeof row.preview === "string" && oneLine(row.preview, 90)) ||
      "Direct session";
    const summary =
      column === "needs_attention"
        ? attentionReason
        : column === "in_progress"
          ? tr?.activity || "Working"
          : tr?.replySummary || (typeof row.preview === "string" ? oneLine(row.preview, 150) : "") || "Idle session";

    cards.push({
      id: `agy:direct:${convId}`,
      harness: "agy",
      kind: "direct",
      swarmId: null,
      swarmTitle: null,
      conversationId: convId,
      name: row.workspace ? basename(row.workspace) : convId.slice(0, 8),
      role: "direct",
      isRoleWorker: false,
      model: "",
      title,
      summary,
      brief: capText(typeof row.preview === "string" ? row.preview : ""),
      workspace: row.workspace || "",
      workspaceMode: "",
      column,
      status,
      wakeMode: "",
      killed,
      background: exec.background,
      activity: tr?.activity ?? "",
      activityKind: tr?.activityKind ?? "",
      attentionKind,
      attentionReason,
      steps: Math.max(Number(row.step_count) || 0, tr?.steps ?? 0),
      posts: 0,
      unread: 0,
      lastReadSeq: 0,
      lastPostSeq: 0,
      lastPostTs: null,
      briefTs: null,
      startedAt: null,
      doneAt: column === "done" ? updatedAt : null,
      turnaroundMs: null,
      transcriptMtime: tr?.mtime ?? null,
      updatedAt,
      herdrTerminal: null,
      herdrPane: null,
      herdrSpace: null,
      herdrStatus: null,
      herdrMatch: null,
      workstreamState: null,
    });
  }

  swarms.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  messages.sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0) || a.seq - b.seq);

  return {
    harness: "agy",
    etag: nextEtag,
    collectedAt: now,
    source: appData,
    swarms,
    cards,
    messages,
  };
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--app-data" && argv[i + 1]) {
      opts.appData = argv[++i];
    } else if (arg === "--max-direct" && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n >= 0) opts.maxDirect = Math.floor(n);
    } else if (arg === "--now" && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n > 0) opts.now = n;
    } else if (arg === "--etag" && argv[i + 1]) {
      opts.etag = argv[++i];
    }
  }
  return opts;
}

const isMain = process.argv[1] && pathToFileURL(resolvePath(process.argv[1])).href === import.meta.url;
if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.appData && !isAbsolute(opts.appData)) {
    process.stderr.write("agy-collect: --app-data must be an absolute path\n");
    process.exit(1);
  }
  collectAgy(opts)
    .then((snapshot) => {
      process.stdout.write(JSON.stringify(snapshot));
    })
    .catch((err) => {
      process.stderr.write(`agy-collect: ${err?.message ?? String(err)}\n`);
      process.exit(1);
    });
}
