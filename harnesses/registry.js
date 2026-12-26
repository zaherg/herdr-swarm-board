// Registry of harness adapters for Swarm Board.
// To add another harness (e.g. Claude Code, Codex, Pi, OpenCode), implement
// the HarnessAdapter contract from ./types.js and append it to HARNESSES.

import { agyHarness } from "./agy.js";

/** @type {import("./types.js").HarnessAdapter[]} */
export const HARNESSES = [agyHarness];

const BY_ID = new Map(HARNESSES.map((h) => [h.id, h]));

export function getHarness(id) {
  return BY_ID.get(id) ?? null;
}

const snapshotCache = new Map();
const statusCache = new Map();
let snapshotVersion = 0;

export async function collectFromHarnesses(enabledIds, opts = {}) {
  const targets = HARNESSES.filter((h) => enabledIds.includes(h.id));
  const enabledKey = targets.map((h) => h.id).sort().join(",");
  const callerEnabledChanged = opts.prevEnabledKey !== undefined && opts.prevEnabledKey !== enabledKey;
  let anyUpdated = Boolean(opts.force);

  const errors = [];

  await Promise.all(
    targets.map(async (harness) => {
      try {
        const forceHarness = Boolean(opts.force) || !snapshotCache.has(harness.id);
        const snap = await harness.collect({ ...opts, force: forceHarness });
        if (snap?.unchanged && snapshotCache.has(harness.id)) {
          const prevStatus = statusCache.get(harness.id);
          const cached = snapshotCache.get(harness.id);
          if (prevStatus?.ok === false) {
            statusCache.set(harness.id, {
              ok: true,
              label: harness.label,
              swarms: cached.swarms.length,
              cards: cached.cards.length,
              messages: cached.messages.length,
              collectedAt: snap.collectedAt,
              error: null,
            });
            anyUpdated = true;
          } else if (prevStatus) {
            statusCache.set(harness.id, { ...prevStatus, ok: true, collectedAt: snap.collectedAt, error: null });
          }
          return;
        }
        snapshotCache.set(harness.id, snap);
        statusCache.set(harness.id, {
          ok: true,
          label: harness.label,
          swarms: snap.swarms.length,
          cards: snap.cards.length,
          messages: snap.messages.length,
          collectedAt: snap.collectedAt,
          error: null,
        });
        anyUpdated = true;
      } catch (err) {
        const message = String(err?.message ?? err);
        const prevStatus = statusCache.get(harness.id);
        statusCache.set(harness.id, {
          ok: false,
          label: harness.label,
          swarms: 0,
          cards: 0,
          messages: 0,
          collectedAt: Date.now(),
          error: message,
        });
        errors.push(`${harness.label}: ${message}`);
        if (!prevStatus || prevStatus.ok !== false || prevStatus.error !== message) {
          anyUpdated = true;
        }
      }
    })
  );

  if (anyUpdated) snapshotVersion += 1;
  const changed =
    Boolean(opts.force) ||
    callerEnabledChanged ||
    opts.sinceVersion === undefined ||
    opts.sinceVersion !== snapshotVersion;

  const harnessStatus = {};
  if (!changed) {
    for (const h of targets) {
      if (statusCache.has(h.id)) harnessStatus[h.id] = statusCache.get(h.id);
    }
    return {
      changed: false,
      version: snapshotVersion,
      enabledKey,
      collectedAt: Date.now(),
      harnessStatus,
      errors,
    };
  }

  const swarms = [];
  const cards = [];
  const messages = [];
  for (const h of targets) {
    if (statusCache.has(h.id)) harnessStatus[h.id] = statusCache.get(h.id);
    const snap = snapshotCache.get(h.id);
    if (!snap) continue;
    for (const s of snap.swarms) swarms.push({ ...s, harness: h.id });
    for (const c of snap.cards) cards.push({ ...c, harness: h.id });
    for (const m of snap.messages) messages.push({ ...m, harness: h.id });
  }

  swarms.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  messages.sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0) || a.seq - b.seq);

  return {
    changed: true,
    version: snapshotVersion,
    enabledKey,
    collectedAt: Date.now(),
    swarms,
    cards,
    messages,
    harnessStatus,
    errors,
  };
}
