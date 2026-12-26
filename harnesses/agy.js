// Antigravity (agy) CLI harness adapter for Swarm Board.
// Runs collectors/agy-collect.mjs read-only, then reconciles cards against
// live Herdr panes and agents.

import { appHome, agents, exec, panes, run, settings, spaces, terminals as herdrTerminals } from "herdr";
import { isSafeConversationId } from "./types.js";

const COLLECT_TIMEOUT = 15_000;
const WSL_EXEC = `file=$(wslpath -a -u "$1") || exit 1
case "$file" in /*) ;; *) echo "wslpath did not return an absolute collector path" >&2; exit 1 ;; esac
shift
exec node "$file" "$@"`;

function normalizePath(p) {
  if (typeof p !== "string" || !p) return "";
  return p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p;
}

function isAgyEntry(entry) {
  const key = entry?.program?.key ?? "";
  const app = String(entry?.app ?? "").toLowerCase();
  return key === "antigravity" || /\b(agy|antigravity)\b/.test(app);
}

function extractConversationIdFromArgv(argv) {
  if (!Array.isArray(argv)) return null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] ?? "");
    let candidate = null;
    if ((arg === "--conversation" || arg === "--resume") && i + 1 < argv.length) {
      candidate = String(argv[i + 1] ?? "");
    } else if (arg.startsWith("--conversation=")) {
      candidate = arg.slice("--conversation=".length);
    } else if (arg.startsWith("--resume=")) {
      candidate = arg.slice("--resume=".length);
    }
    if (candidate && isSafeConversationId(candidate)) return candidate;
  }
  return null;
}

let lastEtag = null;
let lastRawSnapshot = null;
let lastHerdrSig = null;
let lastMaxDirect = null;

function readHerdrTerminals() {
  const liveAgents = agents().filter(isAgyEntry);
  const livePanes = panes().filter((p) => p.terminal && isAgyEntry(p));
  const rawByAddr = new Map(herdrTerminals().map((t) => [t.address, t]));
  const spaceMap = new Map(spaces().map((s) => [s.id, s]));

  const terminals = [];
  const seen = new Set();
  for (const a of liveAgents) {
    const pane = livePanes.find((p) => p.pane === a.pane) ?? null;
    const space = spaceMap.get(a.space) ?? null;
    const cwd = normalizePath(pane?.cwd || space?.folder || "");
    const conversationId = extractConversationIdFromArgv(rawByAddr.get(a.address)?.argv);
    if (!cwd && !conversationId) continue;
    seen.add(a.address);
    terminals.push({
      terminal: a.address,
      pane: a.pane ?? null,
      space: a.space_name || space?.name || null,
      status: a.status ?? null,
      cwd,
      conversationId,
    });
  }
  for (const p of livePanes) {
    if (seen.has(p.terminal)) continue;
    const cwd = normalizePath(p.cwd || "");
    const conversationId = extractConversationIdFromArgv(rawByAddr.get(p.terminal)?.argv);
    if (!cwd && !conversationId) continue;
    terminals.push({
      terminal: p.terminal,
      pane: p.pane ?? null,
      space: null,
      status: p.status ?? null,
      cwd,
      conversationId,
    });
  }
  const sig = terminals
    .map((t) => `${t.terminal}:${t.pane}:${t.space}:${t.status}:${t.cwd}:${t.conversationId ?? ""}`)
    .sort()
    .join("|");
  return { terminals, sig };
}

function isCwdMatchEligible(card, now) {
  if (card.killed) return false;
  if (card.kind === "swarm" && card.role !== "coordinator" && card.column !== "in_progress" && card.column !== "in_review") {
    return false;
  }
  if (card.column === "in_progress" || card.column === "in_review") return true;
  if (card.column === "needs_attention") {
    return Boolean(card.updatedAt && now - card.updatedAt <= 2 * 60 * 60 * 1000);
  }
  if (card.kind === "direct") {
    return Boolean(card.updatedAt && now - card.updatedAt <= 15 * 60 * 1000);
  }
  return false;
}

function reconcileWithHerdr(snapshot, terminals, now = Date.now()) {
  if (!terminals.length) return snapshot;

  const usedTerminals = new Set();
  const matched = new Map();

  // Pass 1: exact match by conversation ID parsed from terminal argv.
  const exactOrder = [...snapshot.cards].sort((a, b) => Number(a.killed) - Number(b.killed));
  const termByConvId = new Map();
  for (const t of terminals) {
    if (t.conversationId && !termByConvId.has(t.conversationId)) {
      termByConvId.set(t.conversationId, t);
    }
  }
  for (const card of exactOrder) {
    if (!card.conversationId) continue;
    const term = termByConvId.get(card.conversationId);
    if (!term || usedTerminals.has(term.terminal)) continue;
    usedTerminals.add(term.terminal);
    matched.set(card.id, { term, match: "exact", soleInCwd: false });
  }

  // Pass 2: cautious cwd fallback only for terminals without a known conversation ID.
  const cwdTerminals = terminals.filter((t) => !t.conversationId && !usedTerminals.has(t.terminal) && t.cwd);
  if (cwdTerminals.length) {
    const byCwd = new Map();
    for (const t of cwdTerminals) {
      const list = byCwd.get(t.cwd) ?? [];
      list.push(t);
      byCwd.set(t.cwd, list);
    }

    const eligibleCards = snapshot.cards.filter((c) => !matched.has(c.id) && isCwdMatchEligible(c, now));
    const eligibleCountByCwd = new Map();
    for (const c of eligibleCards) {
      const cwd = normalizePath(c.workspace);
      if (!cwd) continue;
      eligibleCountByCwd.set(cwd, (eligibleCountByCwd.get(cwd) ?? 0) + 1);
    }

    const cwdOrder = [...eligibleCards].sort((a, b) => {
      const rank = (c) => {
        if (c.kind === "direct" && c.column === "in_progress") return 0;
        if (c.kind === "direct" && c.column === "needs_attention") return 1;
        if (c.role === "coordinator" && c.column === "in_progress") return 2;
        if (c.kind === "direct") return 3;
        return 4;
      };
      return rank(a) - rank(b) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
    });

    for (const card of cwdOrder) {
      const cwd = normalizePath(card.workspace);
      if (!cwd) continue;
      const pool = byCwd.get(cwd);
      if (!pool?.length) continue;
      const isOldIdleOrDone = (card.column === "done" || card.status === "idle") && (!card.updatedAt || now - card.updatedAt > 2 * 60 * 1000);
      const allowedPool = pool.filter((t) => !usedTerminals.has(t.terminal) && !(isOldIdleOrDone && t.status === "working"));
      if (!allowedPool.length) continue;
      const candidate =
        allowedPool.find((t) => (card.column === "in_progress" ? t.status === "working" : true)) ??
        allowedPool[0];
      usedTerminals.add(candidate.terminal);
      matched.set(card.id, {
        term: candidate,
        match: "cwd",
        soleInCwd: eligibleCountByCwd.get(cwd) === 1,
      });
    }
  }

  const changedSwarms = new Set();
  const cards = snapshot.cards.map((card) => {
    const info = matched.get(card.id);
    if (!info) return card;
    const { term, match, soleInCwd } = info;
    const next = {
      ...card,
      herdrTerminal: term.terminal,
      herdrPane: term.pane,
      herdrSpace: term.space,
      herdrStatus: term.status,
      herdrMatch: match,
    };
    const canPromote = !next.killed && (match === "exact" || (next.kind === "direct" && soleInCwd));
    if (canPromote) {
      if (term.status === "blocked") {
        next.column = "needs_attention";
        next.status = "waiting";
        if (!next.attentionKind) next.attentionKind = "blocked";
        next.attentionReason = next.attentionReason || "Waiting for input in Herdr";
        next.summary = next.attentionReason;
      } else if (term.status === "idle" && next.kind === "direct" && next.column === "done") {
        next.column = "ready";
        next.status = "waiting";
      } else if (match === "exact" && term.status === "working" && (next.column === "ready" || next.column === "done")) {
        next.column = "in_progress";
        next.status = "working";
        if (!next.activity) next.summary = "Working in Herdr";
      }
    }
    if (next.kind === "swarm" && next.swarmId && (next.column !== card.column || next.status !== card.status)) {
      changedSwarms.add(next.swarmId);
    }
    return next;
  });

  if (!changedSwarms.size) return { ...snapshot, cards };

  const swarms = snapshot.swarms.map((swarm) => {
    if (!changedSwarms.has(swarm.id)) return swarm;
    let activeCount = 0;
    let waitingCount = 0;
    let attentionCount = 0;
    let killedCount = 0;
    for (const c of cards) {
      if (c.kind !== "swarm" || c.swarmId !== swarm.id) continue;
      if (c.killed) killedCount += 1;
      else if (c.column === "needs_attention") attentionCount += 1;
      else if (c.status === "working") activeCount += 1;
      else waitingCount += 1;
    }
    return { ...swarm, activeCount, waitingCount, attentionCount, killedCount };
  });

  return { ...snapshot, swarms, cards };
}

async function runCollector(args) {
  const file = `${appHome()}/mods/swarm-board/collectors/agy-collect.mjs`;
  if (!settings()?.wsl) return exec("node", [file, ...args], { timeout: COLLECT_TIMEOUT });
  return exec("sh", ["-c", WSL_EXEC, "sh", file.replaceAll("/", "\\"), ...args], { timeout: COLLECT_TIMEOUT });
}

export async function runAgyClean(ids) {
  const uniqueIds = [
    ...new Set(
      (Array.isArray(ids) ? ids : []).filter(
        (id) => typeof id === "string" && id.length > 0 && !id.startsWith("-") && isSafeConversationId(id)
      )
    ),
  ];
  if (!uniqueIds.length) {
    throw new Error("No valid conversation IDs to remove.");
  }
  const args = ["conversations", "clean", "--yes", ...uniqueIds];
  const r = !settings()?.wsl
    ? await exec("agy", args, { timeout: 20_000 })
    : await exec("sh", ["-c", 'exec agy "$@"', "sh", ...args], { timeout: 20_000 });
  if (r.code !== 0) {
    const msg = (r.stderr || r.stdout || "").trim() || `exit code ${r.code}`;
    throw new Error(`agy clean failed: ${msg}`);
  }
  lastEtag = null;
  lastRawSnapshot = null;
  lastHerdrSig = null;
  return uniqueIds.length;
}

export const agyHarness = {
  id: "agy",
  label: "Agy CLI",
  icon: "icons/antigravity.svg",
  description: "Antigravity CLI swarms and sessions",

  async collect(opts = {}) {
    const args = [];
    const maxDirect = Number.isFinite(opts.maxDirect) && opts.maxDirect >= 0 ? Math.floor(opts.maxDirect) : null;
    if (maxDirect !== null) {
      args.push("--max-direct", String(maxDirect));
    }
    if (maxDirect !== lastMaxDirect) {
      lastEtag = null;
      lastRawSnapshot = null;
      lastHerdrSig = null;
    }
    if (!opts.force && lastEtag && lastRawSnapshot) {
      args.push("--etag", lastEtag);
    }
    const r = await runCollector(args);
    if (r.code !== 0) {
      const msg = (r.stderr || "").trim() || `exit code ${r.code}`;
      throw new Error(`Agy collector failed: ${msg}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(r.stdout);
    } catch (err) {
      throw new Error(`Agy collector returned invalid JSON: ${String(err?.message ?? err)}`);
    }
    const { terminals, sig } = readHerdrTerminals();
    if (parsed?.unchanged && lastRawSnapshot) {
      if (sig === lastHerdrSig) {
        return {
          harness: "agy",
          unchanged: true,
          etag: lastEtag,
          collectedAt: Number(parsed.collectedAt) || Date.now(),
        };
      }
      lastHerdrSig = sig;
      return reconcileWithHerdr(lastRawSnapshot, terminals);
    }
    const raw = {
      harness: "agy",
      etag: typeof parsed?.etag === "string" ? parsed.etag : null,
      collectedAt: Number(parsed?.collectedAt) || Date.now(),
      source: parsed?.source ?? null,
      swarms: Array.isArray(parsed?.swarms) ? parsed.swarms : [],
      cards: Array.isArray(parsed?.cards) ? parsed.cards : [],
      messages: Array.isArray(parsed?.messages) ? parsed.messages : [],
    };
    lastEtag = raw.etag;
    lastRawSnapshot = raw;
    lastHerdrSig = sig;
    lastMaxDirect = maxDirect;
    return reconcileWithHerdr(raw, terminals);
  },

  openInHerdr(card) {
    if (card?.herdrPane) {
      run("pane.focus", { pane: card.herdrPane });
      return;
    }
    if (card?.herdrTerminal) {
      run("agent.focus", { terminal: card.herdrTerminal });
      return;
    }
    if (isSafeConversationId(card?.conversationId)) {
      const args = { argv: ["agy", "--conversation", card.conversationId] };
      if (card.workspace) args.folder = card.workspace;
      run("tab.new", args);
    }
  },

  splitInHerdr(card) {
    if (!isSafeConversationId(card?.conversationId)) return;
    const args = {
      place: "right",
      argv: ["agy", "--conversation", card.conversationId],
    };
    if (card.workspace) args.folder = card.workspace;
    run("terminal.open", args);
  },

  async killCard(card) {
    const exactTerminal = card?.herdrTerminal && card.herdrMatch === "exact" ? card.herdrTerminal : null;
    if (exactTerminal) {
      run("terminal.kill", { terminal: exactTerminal });
    }
    if (card?.conversationId && isSafeConversationId(card.conversationId) && !card.conversationId.startsWith("-")) {
      await runAgyClean([card.conversationId]);
      return { ok: true, message: `Removed ${card.name || card.title}` };
    }
    if (exactTerminal) {
      return { ok: true, message: `Killed terminal ${exactTerminal}` };
    }
    throw new Error("No conversation ID or exact live terminal match to kill.");
  },

  async killSwarm(swarm, swarmCards = []) {
    const killedTerminals = new Set();
    for (const c of swarmCards) {
      if (c?.herdrTerminal && c.herdrMatch === "exact" && !killedTerminals.has(c.herdrTerminal)) {
        killedTerminals.add(c.herdrTerminal);
        run("terminal.kill", { terminal: c.herdrTerminal });
      }
    }
    const ids = [swarm?.id, ...swarmCards.map((c) => c?.conversationId)];
    const count = await runAgyClean(ids);
    return { ok: true, message: `Removed swarm "${swarm?.title || swarm?.id}" (${count} conversation${count === 1 ? "" : "s"})` };
  },
};
