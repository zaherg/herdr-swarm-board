// Shared constants, formatters, metrics, and adapter contracts for Swarm Board.
// Future harness adapters (Claude Code, Codex, Pi, OpenCode) emit the same
// HarnessSnapshot shape so the UI stays harness-agnostic.

/**
 * @typedef {"ready" | "in_progress" | "needs_attention" | "in_review" | "done"} ColumnId
 * @typedef {"board" | "feed" | "crew"} ViewId
 * @typedef {"all" | "swarm" | "direct"} ScopeId
 * @typedef {"quota" | "error" | "stuck" | "question" | "blocked" | null} AttentionKind
 *
 * @typedef {Object} SwarmSummary
 * @property {string} id
 * @property {string} harness
 * @property {string} title
 * @property {string} workspace
 * @property {string} backend
 * @property {string | null} createdAt
 * @property {number | null} createdAtMs
 * @property {number} updatedAt
 * @property {number} head
 * @property {number} messageCount
 * @property {number} memberCount
 * @property {number} activeCount
 * @property {number} waitingCount
 * @property {number} attentionCount
 * @property {number} killedCount
 * @property {string | null} headline
 * @property {{ label: string, index: number, total: number } | null} phase
 *
 * @typedef {Object} BoardCard
 * @property {string} id
 * @property {string} harness
 * @property {"swarm" | "direct"} kind
 * @property {string | null} swarmId
 * @property {string | null} swarmTitle
 * @property {string} conversationId
 * @property {string} name
 * @property {string} role
 * @property {boolean} isRoleWorker
 * @property {string} model
 * @property {string} title
 * @property {string} summary
 * @property {string} brief
 * @property {string} workspace
 * @property {string} workspaceMode
 * @property {ColumnId} column
 * @property {"working" | "waiting" | "killed" | "idle"} status
 * @property {string} wakeMode
 * @property {boolean} killed
 * @property {boolean} background
 * @property {string} activity
 * @property {"tool" | "thinking" | ""} activityKind
 * @property {AttentionKind} attentionKind
 * @property {string} attentionReason
 * @property {number} steps
 * @property {number} posts
 * @property {number} unread
 * @property {number} lastReadSeq
 * @property {number} lastPostSeq
 * @property {number | null} lastPostTs
 * @property {number | null} briefTs
 * @property {number | null} startedAt
 * @property {number | null} doneAt
 * @property {number | null} turnaroundMs
 * @property {number | null} transcriptMtime
 * @property {number | null} updatedAt
 * @property {string | null} herdrTerminal
 * @property {string | null} herdrPane
 * @property {string | null} herdrSpace
 * @property {string | null} herdrStatus
 * @property {"exact" | "cwd" | null} [herdrMatch]
 * @property {string | null} workstreamState
 *
 * @typedef {Object} BoardMessage
 * @property {string} id
 * @property {string} harness
 * @property {string} swarmId
 * @property {string} swarmTitle
 * @property {number} seq
 * @property {string} agent
 * @property {string} kind
 * @property {string} text
 * @property {string} time
 * @property {number | null} ts
 * @property {string[]} mentions
 * @property {boolean} all
 * @property {string | null} channel
 * @property {boolean} control
 *
 * @typedef {Object} HarnessSnapshot
 * @property {string} harness
 * @property {number} collectedAt
 * @property {string | null} source
 * @property {SwarmSummary[]} swarms
 * @property {BoardCard[]} cards
 * @property {BoardMessage[]} messages
 *
 * @typedef {Object} HarnessAdapter
 * @property {string} id
 * @property {string} label
 * @property {string} icon
 * @property {string} description
 * @property {(opts?: { maxDirect?: number }) => Promise<HarnessSnapshot>} collect
 * @property {(card: BoardCard) => void} openInHerdr
 * @property {(card: BoardCard) => void} splitInHerdr
 * @property {((card: BoardCard) => Promise<{ ok: boolean, message: string }>) | undefined} [killCard]
 * @property {((swarm: SwarmSummary, cards: BoardCard[]) => Promise<{ ok: boolean, message: string }>) | undefined} [killSwarm]
 */

export const COLUMNS = [
  { id: "ready", label: "Ready", tone: "neutral" },
  { id: "in_progress", label: "In progress", tone: "working" },
  { id: "needs_attention", label: "Needs attention", tone: "blocked" },
  { id: "in_review", label: "In review", tone: "review" },
  { id: "done", label: "Done", tone: "done" },
];

export const VIEWS = [
  { id: "board", label: "Board", icon: "mods/swarm-board/icons/board.svg" },
  { id: "feed", label: "Feed", icon: "mods/swarm-board/icons/chat.svg" },
  { id: "crew", label: "Crew", icon: "mods/swarm-board/icons/users.svg" },
];

export const SCOPES = [
  { id: "all", label: "All" },
  { id: "swarm", label: "Swarm" },
  { id: "direct", label: "Direct" },
];

const SAFE_CONV_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/;

export function isSafeConversationId(id) {
  if (typeof id !== "string" || !SAFE_CONV_ID_RE.test(id)) return false;
  if (id.includes("\\") || id.includes("\0")) return false;
  return !id.split("/").some((seg) => seg === "." || seg === "..");
}

export function clip(text, max = 140) {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(1, max - 3)).trimEnd()}...`;
}

export function truncateMultiline(text, max = 2400) {
  const str = String(text ?? "").trim();
  if (!str) return "";
  if (str.length <= max) return str;
  return `${str.slice(0, Math.max(1, max - 3)).trimEnd()}...`;
}

export function formatDuration(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "--";
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (totalMin < 60) return sec > 0 ? `${totalMin}m ${sec}s` : `${totalMin}m`;
  const hours = Math.floor(totalMin / 60);
  const min = totalMin % 60;
  if (hours < 24) return min > 0 ? `${hours}h ${min}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

export function formatAgo(ts, now = Date.now()) {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return "";
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 45) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

export function formatClock(ts, now = Date.now()) {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  const cur = new Date(now);
  const sameDay =
    d.getFullYear() === cur.getFullYear() &&
    d.getMonth() === cur.getMonth() &&
    d.getDate() === cur.getDate();
  const hh = d.getHours();
  const mm = String(d.getMinutes()).padStart(2, "0");
  const period = hh >= 12 ? "PM" : "AM";
  const h12 = hh % 12 === 0 ? 12 : hh % 12;
  const clock = `${h12}:${mm} ${period}`;
  if (sameDay) return clock;
  const mon = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getMonth()];
  return `${mon} ${d.getDate()}, ${clock}`;
}

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function clockOnly(d) {
  const hh = d.getHours();
  const mm = String(d.getMinutes()).padStart(2, "0");
  const period = hh >= 12 ? "PM" : "AM";
  const h12 = hh % 12 === 0 ? 12 : hh % 12;
  return `${h12}:${mm} ${period}`;
}

export function formatCardTime(ts, now = Date.now()) {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  const cur = new Date(now);
  const sameDay =
    d.getFullYear() === cur.getFullYear() &&
    d.getMonth() === cur.getMonth() &&
    d.getDate() === cur.getDate();
  if (sameDay) {
    const ago = formatAgo(ts, now);
    return ago ? `${clockOnly(d)} · ${ago}` : clockOnly(d);
  }
  const yesterday = new Date(cur);
  yesterday.setDate(cur.getDate() - 1);
  if (
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate()
  ) {
    return `Yesterday ${clockOnly(d)}`;
  }
  if (d.getFullYear() === cur.getFullYear()) {
    return `${SHORT_MONTHS[d.getMonth()]} ${d.getDate()}, ${clockOnly(d)}`;
  }
  return `${SHORT_MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
}

export function formatFullDateTime(ts, now = Date.now()) {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  const base = `${SHORT_MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}, ${clockOnly(d)}`;
  const ago = formatAgo(ts, now);
  return ago ? `${base} (${ago})` : base;
}

export function shortPath(path, homeDir) {
  if (typeof path !== "string" || !path) return "";
  if (homeDir && path === homeDir) return "~";
  if (homeDir && path.startsWith(homeDir + "/")) return `~${path.slice(homeDir.length)}`;
  return path;
}

export function shortModel(model) {
  if (typeof model !== "string" || !model.trim()) return "";
  const raw = model.trim();
  const match = /^gemini-(?:\d+(?:\.\d+)?-)?([a-z]+)(?:-([a-z]+))?$/i.exec(raw);
  if (match) {
    const family = match[1][0].toUpperCase() + match[1].slice(1);
    return match[2] ? `${family} ${match[2]}` : family;
  }
  const parts = raw.split("-");
  if (parts.length <= 2) return raw;
  return parts.slice(0, 3).join("-");
}

function startOfLocalDay(now) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function doneTimestamp(card) {
  const stamp = card?.doneAt ?? card?.lastPostTs ?? card?.updatedAt ?? 0;
  return typeof stamp === "number" && Number.isFinite(stamp) && stamp > 0 ? stamp : 0;
}

export function filterDoneCards(doneCards, { range = "today", clearedBefore = 0, now = Date.now() } = {}) {
  const dayStart = startOfLocalDay(now);
  const cutoff =
    typeof clearedBefore === "number" && Number.isFinite(clearedBefore) && clearedBefore > 0
      ? clearedBefore
      : 0;
  const visible = [];
  let hiddenByDateCount = 0;
  let clearedTotalCount = 0;

  for (const card of doneCards) {
    const stamp = doneTimestamp(card);
    if (cutoff > 0 && stamp <= cutoff) {
      clearedTotalCount += 1;
      continue;
    }
    if (range === "today" && stamp < dayStart) {
      hiddenByDateCount += 1;
      continue;
    }
    visible.push(card);
  }

  return { visible, hiddenByDateCount, clearedTotalCount };
}

export function computeMetrics(cards, messages, swarms, now = Date.now()) {
  const dayStart = startOfLocalDay(now);
  const taskCards = cards.filter((c) => !c.isRoleWorker);
  const doneCards = taskCards.filter((c) => c.column === "done");
  const closedToday = doneCards.filter((c) => {
    const stamp = c.doneAt ?? c.lastPostTs ?? c.updatedAt ?? 0;
    return stamp >= dayStart;
  }).length;
  const closedAllTime = doneCards.length;

  const nonControl = messages.filter((m) => !m.control);
  const postsTotal = nonControl.length;
  const postsToday = nonControl.filter((m) => (m.ts ?? 0) >= dayStart).length;
  const totalSteps = cards.reduce((sum, c) => sum + (Number(c.steps) || 0), 0);

  const turnarounds = doneCards
    .map((c) => c.turnaroundMs)
    .filter((v) => typeof v === "number" && Number.isFinite(v) && v >= 0);
  const avgTurnaroundMs = turnarounds.length
    ? Math.round(turnarounds.reduce((sum, v) => sum + v, 0) / turnarounds.length)
    : null;

  const scores = new Map();
  for (const c of taskCards) {
    if (c.kind === "direct" && c.role === "direct") continue;
    if (c.role === "coordinator") continue;
    const key = c.name || c.title;
    const prev = scores.get(key) ?? {
      name: c.name || c.title,
      role: c.role || c.model || "worker",
      model: c.model || "",
      done: 0,
      posts: 0,
      steps: 0,
    };
    if (c.column === "done") prev.done += 1;
    prev.posts += Number(c.posts) || 0;
    prev.steps += Number(c.steps) || 0;
    scores.set(key, prev);
  }
  const ranked = [...scores.values()].sort((a, b) =>
    b.done - a.done || b.posts - a.posts || b.steps - a.steps || a.name.localeCompare(b.name)
  );
  const mvp = ranked[0] && (ranked[0].done > 0 || ranked[0].posts > 0 || ranked[0].steps > 0)
    ? ranked[0]
    : null;

  const progressTotal = taskCards.length;
  const progressDone = doneCards.length;

  const workingCount = cards.filter((c) => c.column === "in_progress").length;
  const attentionCount = cards.filter((c) => c.column === "needs_attention").length;
  const reviewCount = cards.filter((c) => c.column === "in_review").length;
  const readyCount = cards.filter((c) => c.column === "ready").length;
  const liveCount = cards.filter((c) => !c.killed && c.column !== "done").length;

  return {
    closedToday,
    closedAllTime,
    postsToday,
    postsTotal,
    totalSteps,
    avgTurnaroundMs,
    mvp,
    progressDone,
    progressTotal,
    workingCount,
    attentionCount,
    reviewCount,
    readyCount,
    liveCount,
    swarmCount: swarms.length,
  };
}
