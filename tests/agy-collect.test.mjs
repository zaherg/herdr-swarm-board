import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
  backgroundCommands,
  collectAgy,
  isUiOnlySystemMessage,
  isValidConversationId,
  mentionsOf,
  replyQuestion,
  summarizeTranscriptLines,
  turnEnded,
} from "../collectors/agy-collect.mjs";
import {
  clip,
  computeMetrics,
  doneTimestamp,
  filterDoneCards,
  formatAgo,
  formatCardTime,
  formatDuration,
  formatFullDateTime,
  isSafeConversationId,
  shortModel,
  shortPath,
  truncateMultiline,
} from "../harnesses/types.js";

function writeJson(path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2), "utf-8");
}

function writeJsonl(path, lines) {
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf-8");
}

function makeMemberDirs(appData, convId) {
  const logs = join(appData, "brain", convId, ".system_generated", "logs");
  const msgs = join(appData, "brain", convId, ".system_generated", "messages", "undelivered");
  mkdirSync(logs, { recursive: true });
  mkdirSync(msgs, { recursive: true });
  return {
    transcript: join(logs, "transcript.jsonl"),
    messagesDir: join(appData, "brain", convId, ".system_generated", "messages"),
    undeliveredDir: msgs,
  };
}

function setMtime(path, ms) {
  const d = new Date(ms);
  utimesSync(path, d, d);
}

describe("validation helpers", () => {
  it("accepts flat and qualified IDs and rejects traversal", () => {
    assert.equal(isValidConversationId("6f1d9b17-9078-41db-9514-f45a071cf67d"), true);
    assert.equal(isValidConversationId("v1/realm/user@host/leaf-1"), true);
    assert.equal(isValidConversationId("../etc/passwd"), false);
    assert.equal(isValidConversationId("v1/realm/../leaf"), false);
    assert.equal(isSafeConversationId("abc-123"), true);
    assert.equal(isSafeConversationId("v1/realm/user@host/leaf-1"), true);
    assert.equal(isSafeConversationId("a/../b"), false);
    assert.equal(isSafeConversationId("a\\b"), false);
    assert.equal(isSafeConversationId(""), false);
    assert.equal(truncateMultiline("line1\nline2\nline3", 40), "line1\nline2\nline3");
    assert.equal(truncateMultiline("line1\nline2\nline3", 12), "line1\nlin...");
  });

  it("formats durations, relative ages, models, paths, and clips cleanly", () => {
    assert.equal(formatDuration(74_000), "1m 14s");
    assert.equal(formatDuration(373_000), "6m 13s");
    assert.equal(formatDuration(null), "--");
    assert.equal(formatAgo(1000, 1000 + 20_000), "just now");
    assert.equal(formatAgo(1000, 1000 + 125_000), "2m ago");
    assert.equal(shortModel("gemini-4-hydrogen-xhigh"), "Hydrogen xhigh");
    assert.equal(shortModel("gemini-4-neon-high"), "Neon high");
    assert.equal(shortPath("/Users/alex/repo", "/Users/alex"), "~/repo");
    assert.equal(clip("one   two   three   four", 12), "one two t...");

    const now = new Date(2026, 11, 26, 13, 30, 0).getTime();
    const todayTs = new Date(2026, 11, 26, 13, 25, 0).getTime();
    const yesterdayTs = new Date(2026, 11, 25, 22, 44, 0).getTime();
    const earlierYearTs = new Date(2026, 11, 20, 9, 5, 0).getTime();
    const lastYearTs = new Date(2025, 11, 24, 15, 0, 0).getTime();
    assert.equal(formatCardTime(todayTs, now), "1:25 PM · 5m ago");
    assert.equal(formatCardTime(yesterdayTs, now), "Yesterday 10:44 PM");
    assert.equal(formatCardTime(earlierYearTs, now), "Dec 20, 9:05 AM");
    assert.equal(formatCardTime(lastYearTs, now), "Dec 24, 2025");
    assert.equal(formatFullDateTime(yesterdayTs, now), "Dec 25, 2026, 10:44 PM (14h ago)");
  });

  it("filters done cards by today/all range and non-destructive clearedBefore cutoff", () => {
    const now = new Date(2026, 11, 26, 14, 15, 0).getTime();
    const todayLate = new Date(2026, 11, 26, 13, 30, 0).getTime();
    const todayEarly = new Date(2026, 11, 26, 0, 5, 0).getTime();
    const yesterday = new Date(2026, 11, 25, 23, 55, 0).getTime();
    const threeDaysAgo = new Date(2026, 11, 23, 12, 0, 0).getTime();

    const doneCards = [
      { id: "c1", doneAt: todayLate },
      { id: "c2", doneAt: null, lastPostTs: todayEarly },
      { id: "c3", doneAt: null, lastPostTs: null, updatedAt: yesterday },
      { id: "c4", doneAt: threeDaysAgo },
    ];
    assert.equal(doneTimestamp(doneCards[0]), todayLate);
    assert.equal(doneTimestamp(doneCards[1]), todayEarly);
    assert.equal(doneTimestamp(doneCards[2]), yesterday);

    const todayOnly = filterDoneCards(doneCards, { range: "today", clearedBefore: 0, now });
    assert.deepEqual(todayOnly.visible.map((c) => c.id), ["c1", "c2"]);
    assert.equal(todayOnly.hiddenByDateCount, 2);
    assert.equal(todayOnly.clearedTotalCount, 0);

    const allRange = filterDoneCards(doneCards, { range: "all", clearedBefore: 0, now });
    assert.deepEqual(allRange.visible.map((c) => c.id), ["c1", "c2", "c3", "c4"]);
    assert.equal(allRange.hiddenByDateCount, 0);
    assert.equal(allRange.clearedTotalCount, 0);

    // Exact cutoff boundary hides c2, c3, c4 while keeping newer c1.
    const cleared = filterDoneCards(doneCards, { range: "all", clearedBefore: todayEarly, now });
    assert.deepEqual(cleared.visible.map((c) => c.id), ["c1"]);
    assert.equal(cleared.hiddenByDateCount, 0);
    assert.equal(cleared.clearedTotalCount, 3);

    const restored = filterDoneCards(doneCards, { range: "today", clearedBefore: 0, now });
    assert.deepEqual(restored.visible.map((c) => c.id), ["c1", "c2"]);
    assert.equal(restored.clearedTotalCount, 0);
    assert.equal(restored.hiddenByDateCount, 2);
  });

  it("detects mentions and copy prefixes accurately", () => {
    const res = mentionsOf("ping @worker and @all, not foo@worker.dev", ["worker-1", "monitor"]);
    assert.deepEqual(res.mentions, ["worker-1"]);
    assert.equal(res.all, true);
  });
});

describe("transcript state helpers", () => {
  it("treats render-only SYSTEM_SDK messages as turn-neutral", () => {
    const uiCard = { type: "SYSTEM_MESSAGE", source: "SYSTEM_SDK", status: "DONE", content: "" };
    assert.equal(isUiOnlySystemMessage(uiCard), true);
    const lines = [
      JSON.stringify({ type: "USER_INPUT", step_index: 0, content: "hi" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 1, content: "Done.", tool_calls: [] }),
      JSON.stringify(uiCard),
    ];
    assert.equal(turnEnded(lines), true);
  });

  it("recognizes parked swarm_wait batches and ignores non-wait tool batches", () => {
    const parked = [
      JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 10, tool_calls: [{ name: "swarm_wait", args: {} }] }),
      JSON.stringify({ type: "GENERIC", step_index: 11, status: "DONE", content: "waiting" }),
    ];
    assert.equal(turnEnded(parked), true);

    const working = [
      JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 10, tool_calls: [{ name: "run_command", args: { toolSummary: "Run tests" } }] }),
      JSON.stringify({ type: "GENERIC", step_index: 11, status: "RUNNING", content: "Started" }),
    ];
    assert.equal(turnEnded(working), false);
  });

  it("tracks running background commands until killed or stopped", () => {
    const runningLines = [
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 4,
        tool_calls: [{ name: "run_command", args: { toolSummary: "\"Run build\"", IsDaemon: "false" } }],
      }),
      JSON.stringify({
        type: "GENERIC",
        step_index: 5,
        status: "RUNNING",
        content: "Started background task with task id: conv/task-42",
      }),
    ];
    assert.deepEqual(backgroundCommands(runningLines), [["conv/task-42", "Run build"]]);

    const stoppedLines = [
      ...runningLines,
      JSON.stringify({
        type: "SYSTEM_MESSAGE",
        step_index: 6,
        content: "[Message] sender=conv/task-42 content=Task id \"conv/task-42\" finished with exit 0",
      }),
    ];
    assert.deepEqual(backgroundCommands(stoppedLines), []);
  });

  it("extracts trailing user questions and ignores questions in code blocks", () => {
    assert.equal(replyQuestion("```js\nconst x = a ? b : c;\n```\nAll done."), "");
    assert.equal(replyQuestion("Checked everything.\nShould I deploy to staging?"), "Should I deploy to staging?");
  });

  it("classifies quota errors immediately and settled tool errors after 60s", () => {
    const now = 1_700_000_000_000;
    const quotaLines = [
      JSON.stringify({ type: "ERROR_MESSAGE", step_index: 2, status: "ERROR", error: "429 RESOURCE_EXHAUSTED quota" }),
    ];
    const q = summarizeTranscriptLines(quotaLines, now - 1000, false, now);
    assert.equal(q.failure?.kind, "quota");

    const toolLines = [
      JSON.stringify({ type: "GENERIC", step_index: 2, status: "ERROR", error: "ENOENT file missing" }),
    ];
    assert.equal(summarizeTranscriptLines(toolLines, now - 5_000, false, now).failure, null);
    assert.equal(summarizeTranscriptLines(toolLines, now - 65_000, false, now).failure?.kind, "error");
  });

  it("ignores user-canceled steps and canceled error messages", () => {
    const now = 1_700_000_000_000;
    const canceledStep = [
      JSON.stringify({ type: "USER_INPUT", step_index: 0, content: "run build" }),
      JSON.stringify({ type: "GENERIC", step_index: 1, status: "CANCELED", error: "aborted" }),
    ];
    assert.equal(turnEnded(canceledStep), true);
    assert.equal(summarizeTranscriptLines(canceledStep, now - 120_000, false, now).failure, null);

    const canceledErr = [
      JSON.stringify({ type: "ERROR_MESSAGE", step_index: 2, status: "ERROR", error: "context canceled by user" }),
    ];
    assert.equal(summarizeTranscriptLines(canceledErr, now - 1_000, false, now).failure, null);
  });
});

describe("collectAgy end-to-end", () => {
  it("classifies all 5 columns, computes turnaround, deduplicates coordinators, and guards symlinks", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "swarm-board-test-"));
    const outside = mkdtempSync(join(tmpdir(), "swarm-board-outside-"));
    try {
      const now = Date.parse("2026-12-26T10:30:00Z");
      const swarmId = "11111111-1111-1111-1111-111111111111";
      const workerWorkId = "22222222-2222-2222-2222-222222222222";
      const workerDoneId = "33333333-3333-3333-3333-333333333333";
      const workerErrId = "44444444-4444-4444-4444-444444444444";
      const workerReviewId = "55555555-5555-5555-5555-555555555555";
      const workerStuckId = "66666666-6666-6666-6666-666666666666";
      const monitorId = "77777777-7777-7777-7777-777777777777";
      const directRunId = "88888888-8888-8888-8888-888888888888";
      const directDoneId = "99999999-9999-9999-9999-999999999999";

      const swarmDir = join(tmp, "brain", swarmId, ".system_generated", "swarm");
      mkdirSync(swarmDir, { recursive: true });
      writeJson(join(swarmDir, "swarm.json"), { version: 1, backend: "local", swarm_id: swarmId, created_at: "2026-12-26T10:00:00Z" });
      writeJson(join(swarmDir, "plan.json"), {
        goal: { title: "Ship dashboard", line: "Build swarm dashboard" },
        tasks: {
          "ui-worker": "Implement board columns",
          "api-worker": "Build collector",
          "err-worker": "Fix quota retry",
          "verifier": "Verify UI layout",
          "stuck-worker": "Run long migration",
        },
      });
      writeJson(join(swarmDir, "members.json"), {
        title: "Ship dashboard",
        members: {
          coordinator: { conversation_id: swarmId, role: "coordinator", model: "gemini-4-neon-xhigh", wake_mode: "mentions", last_read_seq: 5, killed: false },
          monitor: { conversation_id: monitorId, role: "worker", model: "gemini-4-neon-high", wake_mode: "anything", last_read_seq: 5, killed: false },
          "ui-worker": { conversation_id: workerWorkId, role: "worker", model: "gemini-4-hydrogen-xhigh", wake_mode: "working", last_read_seq: 4, killed: false },
          "api-worker": { conversation_id: workerDoneId, role: "worker", model: "gemini-4-hydrogen-xhigh", wake_mode: "working", last_read_seq: 5, killed: true },
          "err-worker": { conversation_id: workerErrId, role: "worker", model: "gemini-4-hydrogen-xhigh", wake_mode: "working", last_read_seq: 4, killed: false },
          verifier: { conversation_id: workerReviewId, role: "worker", model: "gemini-4-neon-high", wake_mode: "working", last_read_seq: 5, killed: false },
          "stuck-worker": { conversation_id: workerStuckId, role: "worker", model: "gemini-4-hydrogen-xhigh", wake_mode: "working", last_read_seq: 4, killed: false },
        },
      });

      writeJsonl(join(swarmDir, "board.jsonl"), [
        { seq: 1, agent: "coordinator", kind: "brief", text: "@api-worker Goal: Build collector script", time: "2026-12-26T10:00:00Z" },
        { seq: 2, agent: "coordinator", kind: "brief", text: "@ui-worker Goal: Implement board columns", time: "2026-12-26T10:10:00Z" },
        { seq: 3, agent: "api-worker", text: "@coordinator [done] Collector built and tested", time: "2026-12-26T10:06:00Z" },
        { seq: 4, agent: "coordinator", kind: "brief", text: "@err-worker Goal: Fix quota retry", time: "2026-12-26T10:12:00Z" },
        { seq: 5, agent: "verifier", text: "@coordinator [review] Checking screenshot alignment", time: "2026-12-26T10:25:00Z" },
      ]);

      // Coordinator parked waiting on mentions -> Ready.
      const coordFiles = makeMemberDirs(tmp, swarmId);
      writeJsonl(coordFiles.transcript, [
        { type: "PLANNER_RESPONSE", step_index: 5, tool_calls: [{ name: "swarm_wait", args: {} }] },
        { type: "GENERIC", step_index: 6, status: "DONE", content: "waiting" },
      ]);
      setMtime(coordFiles.transcript, now - 10_000);

      // Monitor parked -> Ready (and role worker).
      const monFiles = makeMemberDirs(tmp, monitorId);
      writeJsonl(monFiles.transcript, [
        { type: "PLANNER_RESPONSE", step_index: 2, tool_calls: [{ name: "swarm_wait", args: {} }] },
        { type: "GENERIC", step_index: 3, status: "DONE", content: "waiting" },
      ]);
      setMtime(monFiles.transcript, now - 10_000);

      // Working member whose turn ended while a background command is still running -> In progress (background=true).
      const uiFiles = makeMemberDirs(tmp, workerWorkId);
      writeJsonl(uiFiles.transcript, [
        { type: "PLANNER_RESPONSE", step_index: 12, tool_calls: [{ name: "run_command", args: { toolSummary: "\"Build UI\"", IsDaemon: "false" } }] },
        { type: "GENERIC", step_index: 13, status: "RUNNING", content: "Started background task with task id: ui/t1" },
        { type: "PLANNER_RESPONSE", step_index: 14, content: "Waiting for build.", tool_calls: [] },
      ]);
      setMtime(uiFiles.transcript, now - 5_000);

      // Done/killed member.
      const apiFiles = makeMemberDirs(tmp, workerDoneId);
      writeJsonl(apiFiles.transcript, [
        { type: "PLANNER_RESPONSE", step_index: 8, content: "All done.", tool_calls: [] },
      ]);
      setMtime(apiFiles.transcript, now - 120_000);

      // Quota error member -> Needs attention.
      const errFiles = makeMemberDirs(tmp, workerErrId);
      writeJsonl(errFiles.transcript, [
        { type: "ERROR_MESSAGE", step_index: 3, status: "ERROR", error: "429 RESOURCE_EXHAUSTED" },
      ]);
      setMtime(errFiles.transcript, now - 5_000);

      // Verifier actively checking -> In review.
      const revFiles = makeMemberDirs(tmp, workerReviewId);
      writeJsonl(revFiles.transcript, [
        { type: "PLANNER_RESPONSE", step_index: 6, tool_calls: [{ name: "read_file", args: { Path: "\"/repo/main.js\"" } }] },
      ]);
      setMtime(revFiles.transcript, now - 5_000);

      // Stuck worker (> 10m without background command) -> Needs attention (stuck).
      const stuckFiles = makeMemberDirs(tmp, workerStuckId);
      writeJsonl(stuckFiles.transcript, [
        { type: "PLANNER_RESPONSE", step_index: 4, thinking: "**Running migration**", tool_calls: [] },
        { type: "SYSTEM_MESSAGE", step_index: 5, content: "Continue" },
      ]);
      setMtime(stuckFiles.transcript, now - 15 * 60 * 1000);

      // Symlink escape attempt outside brain/ must be ignored.
      const secretFile = join(outside, "members.json");
      writeJson(secretFile, { title: "ESCAPED", members: {} });
      const evilDir = join(tmp, "brain", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", ".system_generated", "swarm");
      mkdirSync(evilDir, { recursive: true });
      symlinkSync(secretFile, join(evilDir, "members.json"));

      // Background command cleared via undelivered notice on direct running session -> Done/Ready.
      const directRunFiles = makeMemberDirs(tmp, directRunId);
      writeJsonl(directRunFiles.transcript, [
        { type: "PLANNER_RESPONSE", step_index: 1, tool_calls: [{ name: "run_command", args: { toolSummary: "\"Long job\"", IsDaemon: "false" } }] },
        { type: "GENERIC", step_index: 2, status: "RUNNING", content: "Started background task with task id: d1/bg-9" },
      ]);
      setMtime(directRunFiles.transcript, now - 5_000);

      const directDoneFiles = makeMemberDirs(tmp, directDoneId);
      writeJsonl(directDoneFiles.transcript, [
        { type: "PLANNER_RESPONSE", step_index: 1, tool_calls: [{ name: "run_command", args: { toolSummary: "\"Cleared job\"", IsDaemon: "false" } }] },
        { type: "GENERIC", step_index: 2, status: "RUNNING", content: "Started background task with task id: d2/bg-1" },
        { type: "PLANNER_RESPONSE", step_index: 3, content: "Running in background.", tool_calls: [] },
      ]);
      writeFileSync(join(directDoneFiles.undeliveredDir, "msg-1"), "", "utf-8");
      writeJson(join(directDoneFiles.messagesDir, "msg-1.json"), {
        sender: "d2/bg-1",
        content: 'Task id "d2/bg-1" cancelled',
      });
      setMtime(directDoneFiles.transcript, now - 60_000);

      // SQLite conversation_summaries.db
      const db = new DatabaseSync(join(tmp, "conversation_summaries.db"));
      db.exec(`CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT "",
        preview TEXT NOT NULL DEFAULT "",
        step_count INTEGER NOT NULL DEFAULT 0,
        last_modified_time TEXT NOT NULL,
        workspace_uris TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT "",
        agent_name TEXT NOT NULL DEFAULT "",
        parent_conversation_id TEXT NOT NULL DEFAULT "",
        spawner_conversation_id TEXT NOT NULL DEFAULT "",
        not_fully_idle INTEGER NOT NULL DEFAULT 0,
        killed INTEGER NOT NULL DEFAULT 0,
        has_waiting_steps INTEGER NOT NULL DEFAULT 0,
        non_top_level INTEGER NOT NULL DEFAULT 0,
        coordinator INTEGER NOT NULL DEFAULT 0
      )`);
      const ins = db.prepare(`INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      ins.run(swarmId, "Coordinator Title", "", 7, "2026-12-26T10:25:00Z", '["file:///tmp/demo-repo"]', "CASCADE_RUN_STATUS_IDLE", "", "", "", 0, 0, 0, 0, 0);
      ins.run(directRunId, "Direct active work", "Working on docs", 3, "2026-12-26T10:28:00Z", '["file:///tmp/demo-repo"]', "CASCADE_RUN_STATUS_RUNNING", "", "", "", 1, 0, 0, 0, 0);
      ins.run(directDoneId, "Direct finished", "All checks passed", 5, "2026-12-26T10:20:00Z", '["file:///tmp/demo-repo"]', "CASCADE_RUN_STATUS_IDLE", "", "", "", 0, 0, 0, 0, 0);
      db.close();

      const snap = await collectAgy({ appData: tmp, now });
      assert.equal(snap.swarms.length, 1);
      assert.equal(snap.swarms[0].title, "Ship dashboard");
      assert.equal(snap.swarms[0].workspace, "/tmp/demo-repo");

      const byId = new Map(snap.cards.map((c) => [c.id, c]));
      assert.equal(byId.get(`agy:swarm:${swarmId}:coordinator`).column, "ready");
      assert.equal(byId.get(`agy:swarm:${swarmId}:monitor`).isRoleWorker, true);
      assert.equal(byId.get(`agy:swarm:${swarmId}:ui-worker`).column, "in_progress");
      assert.equal(byId.get(`agy:swarm:${swarmId}:ui-worker`).background, true);
      assert.equal(byId.get(`agy:swarm:${swarmId}:api-worker`).column, "done");
      assert.equal(byId.get(`agy:swarm:${swarmId}:api-worker`).turnaroundMs, 6 * 60 * 1000);
      assert.equal(byId.get(`agy:swarm:${swarmId}:err-worker`).column, "needs_attention");
      assert.equal(byId.get(`agy:swarm:${swarmId}:err-worker`).attentionKind, "quota");
      assert.equal(byId.get(`agy:swarm:${swarmId}:verifier`).column, "in_review");
      assert.equal(byId.get(`agy:swarm:${swarmId}:stuck-worker`).column, "needs_attention");
      assert.equal(byId.get(`agy:swarm:${swarmId}:stuck-worker`).attentionKind, "stuck");

      // Coordinator deduplicated out of direct sessions.
      assert.equal(byId.has(`agy:direct:${swarmId}`), false);
      assert.equal(byId.get(`agy:direct:${directRunId}`).column, "in_progress");
      assert.equal(byId.get(`agy:direct:${directDoneId}`).column, "done");

      const metrics = computeMetrics(snap.cards, snap.messages, snap.swarms, now);
      assert.equal(metrics.closedAllTime, 2);
      assert.equal(metrics.avgTurnaroundMs, 6 * 60 * 1000);
      assert.equal(metrics.postsTotal, 5);
      assert.equal(metrics.mvp.name, "api-worker");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("falls back cleanly when conversation_summaries.db is absent", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "swarm-board-nodb-"));
    try {
      const swarmId = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
      const swarmDir = join(tmp, "brain", swarmId, ".system_generated", "swarm");
      mkdirSync(swarmDir, { recursive: true });
      writeJson(join(swarmDir, "members.json"), {
        title: "No DB Swarm",
        members: {
          coordinator: { conversation_id: swarmId, role: "coordinator", wake_mode: "mentions", killed: false },
        },
      });
      const snap = await collectAgy({ appData: tmp, now: Date.now() });
      assert.equal(snap.swarms.length, 1);
      assert.equal(snap.cards.length, 1);
      assert.equal(snap.cards[0].column, "ready");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("short-circuits unchanged polls with matching etag and detects file changes", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "swarm-board-etag-"));
    try {
      const now = Date.parse("2026-12-26T10:30:00Z");
      const swarmId = "cccccccc-cccc-cccc-cccc-cccccccccccc";
      const swarmDir = join(tmp, "brain", swarmId, ".system_generated", "swarm");
      mkdirSync(swarmDir, { recursive: true });
      writeJson(join(swarmDir, "members.json"), {
        title: "ETag Swarm",
        members: {
          coordinator: { conversation_id: swarmId, role: "coordinator", wake_mode: "mentions", killed: false },
          worker: { conversation_id: swarmId, role: "worker", wake_mode: "working", killed: true },
        },
      });
      const longBrief = `@worker Goal: Check cap\n` + "x".repeat(4000);
      writeJsonl(join(swarmDir, "board.jsonl"), [
        { seq: 1, agent: "coordinator", kind: "brief", text: longBrief, time: "2026-12-26T10:00:00Z" },
        { seq: 2, agent: "worker", text: "@coordinator [done] Updated [README.md](file:///tmp/README.md) cleanly", time: "2026-12-26T10:05:00Z" },
      ]);

      const first = await collectAgy({ appData: tmp, now });
      assert.equal(typeof first.etag, "string");
      assert.ok(first.etag.length > 0);
      assert.equal(Boolean(first.unchanged), false);

      const workerCard = first.cards.find((c) => c.name === "worker");
      assert.ok(workerCard.brief.length <= 2600);
      assert.equal(workerCard.summary.includes("file:///"), false);
      assert.ok(workerCard.summary.includes("README.md"));

      // Same state + same minute bucket -> unchanged fast path.
      const warm = await collectAgy({ appData: tmp, now: now + 5000, etag: first.etag });
      assert.equal(warm.unchanged, true);
      assert.equal(warm.etag, first.etag);
      assert.equal(warm.cards, undefined);

      // Modify board.jsonl -> new etag + full snapshot.
      writeJsonl(join(swarmDir, "board.jsonl"), [
        { seq: 1, agent: "coordinator", kind: "brief", text: longBrief, time: "2026-12-26T10:00:00Z" },
        { seq: 2, agent: "worker", text: "@coordinator [done] Updated [README.md](file:///tmp/README.md) cleanly", time: "2026-12-26T10:05:00Z" },
        { seq: 3, agent: "coordinator", text: "@worker Thanks", time: "2026-12-26T10:06:00Z" },
      ]);
      const updated = await collectAgy({ appData: tmp, now: now + 6000, etag: first.etag });
      assert.equal(Boolean(updated.unchanged), false);
      assert.notEqual(updated.etag, first.etag);
      assert.equal(updated.messages.length, 3);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("treats idle aborted direct sessions as done, hides archived ones, flags stale running ones as stuck, and marks cleaned workers killed", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "swarm-board-kill-rules-"));
    try {
      const now = Date.parse("2026-12-26T13:30:00Z");
      const swarmId = "dddddddd-dddd-dddd-dddd-dddddddddddd";
      const cleanedWorkerId = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee";
      const abortedIdleId = "12121212-1212-1212-1212-121212121212";
      const staleRunningId = "34343434-3434-3434-3434-343434343434";
      const archivedId = "56565656-5656-5656-5656-565656565656";

      const swarmDir = join(tmp, "brain", swarmId, ".system_generated", "swarm");
      mkdirSync(swarmDir, { recursive: true });
      writeJson(join(swarmDir, "swarm.json"), { version: 1, backend: "local", swarm_id: swarmId, created_at: "2026-12-24T10:00:00Z" });
      writeJson(join(swarmDir, "members.json"), {
        title: "Cleanup Test Swarm",
        members: {
          coordinator: { conversation_id: swarmId, role: "coordinator", wake_mode: "mentions", last_read_seq: 1, killed: false },
          "cleaned-worker": { conversation_id: cleanedWorkerId, role: "worker", wake_mode: "working", last_read_seq: 2, killed: false },
        },
      });
      const coordFiles = makeMemberDirs(tmp, swarmId);
      writeJsonl(coordFiles.transcript, [
        { type: "PLANNER_RESPONSE", step_index: 1, tool_calls: [{ name: "swarm_wait", args: {} }] },
        { type: "GENERIC", step_index: 2, status: "DONE", content: "waiting" },
      ]);
      setMtime(coordFiles.transcript, now - 5_000);

      // Aborted mid-turn transcript, but DB explicitly says CASCADE_RUN_STATUS_IDLE -> done (NOT stuck).
      const abortedFiles = makeMemberDirs(tmp, abortedIdleId);
      writeJsonl(abortedFiles.transcript, [
        { type: "USER_INPUT", step_index: 0, content: "run status" },
        { type: "PLANNER_RESPONSE", step_index: 1, tool_calls: [{ name: "call_mcp_tool", args: {} }] },
        { type: "GENERIC", step_index: 2, status: "DONE", content: "ok" },
      ]);
      setMtime(abortedFiles.transcript, now - 30 * 60 * 1000);

      // Running DB session with stale transcript > 10m -> needs_attention (stuck).
      const staleFiles = makeMemberDirs(tmp, staleRunningId);
      writeJsonl(staleFiles.transcript, [
        { type: "USER_INPUT", step_index: 0, content: "long job" },
        { type: "SYSTEM_MESSAGE", step_index: 1, content: "working" },
      ]);
      setMtime(staleFiles.transcript, now - 20 * 60 * 1000);

      // Archived direct session annotation.
      mkdirSync(join(tmp, "annotations"), { recursive: true });
      writeFileSync(join(tmp, "annotations", `${archivedId}.pbtxt`), 'title:"Old"  archived:true\n', "utf-8");

      const db = new DatabaseSync(join(tmp, "conversation_summaries.db"));
      db.exec(`CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT "",
        preview TEXT NOT NULL DEFAULT "",
        step_count INTEGER NOT NULL DEFAULT 0,
        last_modified_time TEXT NOT NULL,
        workspace_uris TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT "",
        agent_name TEXT NOT NULL DEFAULT "",
        parent_conversation_id TEXT NOT NULL DEFAULT "",
        spawner_conversation_id TEXT NOT NULL DEFAULT "",
        not_fully_idle INTEGER NOT NULL DEFAULT 0,
        killed INTEGER NOT NULL DEFAULT 0,
        has_waiting_steps INTEGER NOT NULL DEFAULT 0,
        non_top_level INTEGER NOT NULL DEFAULT 0,
        coordinator INTEGER NOT NULL DEFAULT 0
      )`);
      const ins = db.prepare(`INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      ins.run(swarmId, "Cleanup Test Swarm", "", 3, "2026-12-26T13:20:00Z", '["file:///tmp/demo"]', "CASCADE_RUN_STATUS_IDLE", "", "", "", 0, 0, 0, 0, 0);
      ins.run(abortedIdleId, "Aborted idle session", "Stopped earlier", 3, "2026-12-26T13:00:00Z", '["file:///tmp/demo"]', "CASCADE_RUN_STATUS_IDLE", "", "", "", 0, 0, 0, 0, 0);
      ins.run(staleRunningId, "Stale running session", "Still running", 2, "2026-12-26T13:10:00Z", '["file:///tmp/demo"]', "CASCADE_RUN_STATUS_RUNNING", "", "", "", 1, 0, 0, 0, 0);
      ins.run(archivedId, "Archived session", "Hidden", 2, "2026-12-26T13:25:00Z", '["file:///tmp/demo"]', "CASCADE_RUN_STATUS_IDLE", "", "", "", 0, 0, 0, 0, 0);
      db.close();

      const snap = await collectAgy({ appData: tmp, now });
      const byId = new Map(snap.cards.map((c) => [c.id, c]));

      assert.equal(byId.get(`agy:swarm:${swarmId}:cleaned-worker`).killed, true);
      assert.equal(byId.get(`agy:swarm:${swarmId}:cleaned-worker`).column, "done");
      assert.equal(byId.get(`agy:direct:${abortedIdleId}`).column, "done");
      assert.equal(byId.get(`agy:direct:${abortedIdleId}`).attentionKind, null);
      assert.equal(byId.get(`agy:direct:${staleRunningId}`).column, "needs_attention");
      assert.equal(byId.get(`agy:direct:${staleRunningId}`).attentionKind, "stuck");
      assert.equal(byId.has(`agy:direct:${archivedId}`), false);
      assert.equal(snap.swarms[0].createdAtMs, Date.parse("2026-12-24T10:00:00Z"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("reconciles swarm and direct DB idle/empty/killed states, prevents tag/brief bleed and timestamp smearing, and fixes metrics", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "swarm-board-hardening-"));
    try {
      const now = Date.parse("2026-12-26T14:00:00Z");
      const swarmId = "f1111111-1111-1111-1111-111111111111";
      const idleMidTurnWorkerId = "f2222222-2222-2222-2222-222222222222";
      const emptyStatusWorkerId = "f3333333-3333-3333-3333-333333333333";
      const rebriefedWorkerId = "f4444444-4444-4444-4444-444444444444";
      const askWorkerId = "f5555555-5555-5555-5555-555555555555";
      const orphanBgDirectId = "f6666666-6666-6666-6666-666666666666";
      const emptyStatusDirectId = "f7777777-7777-7777-7777-777777777777";
      const killedDirectId = "f8888888-8888-8888-8888-888888888888";

      const swarmDir = join(tmp, "brain", swarmId, ".system_generated", "swarm");
      mkdirSync(swarmDir, { recursive: true });
      writeJson(join(swarmDir, "swarm.json"), { version: 1, backend: "local", swarm_id: swarmId, created_at: "2026-12-24T09:00:00Z" });
      writeJson(join(swarmDir, "members.json"), {
        title: "Hardening Swarm",
        members: {
          coordinator: { conversation_id: swarmId, role: "coordinator", model: "gemini-4-neon-xhigh", wake_mode: "mentions", last_read_seq: 5, killed: false },
          "idle-worker": { conversation_id: idleMidTurnWorkerId, role: "worker", model: "gemini-4-hydrogen-xhigh", wake_mode: "working", last_read_seq: 2, killed: false },
          "empty-worker": { conversation_id: emptyStatusWorkerId, role: "worker", applied_model: "gemini-4-hydrogen-high", wake_mode: "working", last_read_seq: 2, killed: false },
          "rebrief-worker": { conversation_id: rebriefedWorkerId, role: "worker", model: "gemini-4-hydrogen-xhigh", wake_mode: "working", last_read_seq: 4, killed: false },
          "ask-worker": { conversation_id: askWorkerId, role: "worker", model: "gemini-4-hydrogen-xhigh", wake_mode: "mentions", last_read_seq: 5, killed: false },
        },
      });
      writeJsonl(join(swarmDir, "board.jsonl"), [
        { seq: 1, agent: "coordinator", kind: "brief", text: "@idle-worker Post @coordinator [done] or @coordinator [blocked] when finished", time: "2026-12-24T09:05:00Z" },
        { seq: 2, agent: "coordinator", kind: "brief", text: "@rebrief-worker Phase 1 task", time: "2026-12-24T09:10:00Z" },
        { seq: 3, agent: "rebrief-worker", text: "@coordinator [done] Phase 1 complete", time: "2026-12-24T09:20:00Z" },
        { seq: 4, agent: "coordinator", text: "[done] Phase 1 closed", time: "2026-12-24T09:25:00Z" },
        { seq: 5, agent: "coordinator", kind: "brief", text: "@rebrief-worker Phase 2 task", time: "2026-12-24T10:00:00Z" },
        { seq: 6, agent: "coordinator", text: "[done] Final close", time: "2026-12-24T11:00:00Z" },
      ]);

      // Coordinator transcript ends cleanly, DB IDLE.
      const coordFiles = makeMemberDirs(tmp, swarmId);
      writeJsonl(coordFiles.transcript, [
        { type: "PLANNER_RESPONSE", step_index: 5, content: "All closed.", tool_calls: [] },
      ]);
      setMtime(coordFiles.transcript, Date.parse("2026-12-24T11:00:00Z"));

      // Swarm worker mid-turn transcript + DB IDLE -> waiting/ready (NOT stuck).
      const idleWorkerFiles = makeMemberDirs(tmp, idleMidTurnWorkerId);
      writeJsonl(idleWorkerFiles.transcript, [
        { type: "USER_INPUT", step_index: 0, content: "work" },
        { type: "GENERIC", step_index: 1, status: "DONE", content: "ok" },
      ]);
      setMtime(idleWorkerFiles.transcript, Date.parse("2026-12-24T09:12:00Z"));

      // Swarm worker mid-turn transcript + DB empty status "" -> waiting/ready (NOT stuck), applied_model fallback.
      const emptyWorkerFiles = makeMemberDirs(tmp, emptyStatusWorkerId);
      writeJsonl(emptyWorkerFiles.transcript, [
        { type: "USER_INPUT", step_index: 0, content: "work" },
        { type: "GENERIC", step_index: 1, status: "DONE", content: "ok" },
      ]);
      setMtime(emptyWorkerFiles.transcript, Date.parse("2026-12-24T09:15:00Z"));

      // Worker posted [done] at seq 3 then re-briefed at seq 5 -> no longer done.
      const rebriefFiles = makeMemberDirs(tmp, rebriefedWorkerId);
      writeJsonl(rebriefFiles.transcript, [
        { type: "PLANNER_RESPONSE", step_index: 2, content: "Standing by.", tool_calls: [] },
      ]);
      setMtime(rebriefFiles.transcript, Date.parse("2026-12-24T10:05:00Z"));

      // Worker whose final reply ends with a question -> must NOT trigger Needs attention: Question.
      const askFiles = makeMemberDirs(tmp, askWorkerId);
      writeJsonl(askFiles.transcript, [
        { type: "PLANNER_RESPONSE", step_index: 2, content: "Should I check anything else?", tool_calls: [] },
      ]);
      setMtime(askFiles.transcript, now - 5_000);

      // Direct session with orphaned background command but DB IDLE -> done (NOT in_progress).
      const orphanBgFiles = makeMemberDirs(tmp, orphanBgDirectId);
      writeJsonl(orphanBgFiles.transcript, [
        { type: "PLANNER_RESPONSE", step_index: 1, tool_calls: [{ name: "run_command", args: { toolSummary: "\"Old build\"", IsDaemon: "false" } }] },
        { type: "GENERIC", step_index: 2, status: "RUNNING", content: "Started background task with task id: orphan/t1" },
        { type: "PLANNER_RESPONSE", step_index: 3, content: "Waiting.", tool_calls: [] },
      ]);
      setMtime(orphanBgFiles.transcript, now - 5 * 60 * 1000);

      // Direct session mid-turn transcript + DB empty status "" -> done (NOT stuck).
      const emptyDirectFiles = makeMemberDirs(tmp, emptyStatusDirectId);
      writeJsonl(emptyDirectFiles.transcript, [
        { type: "USER_INPUT", step_index: 0, content: "hello" },
        { type: "GENERIC", step_index: 1, status: "DONE", content: "partial" },
      ]);
      setMtime(emptyDirectFiles.transcript, now - 30 * 60 * 1000);

      // Killed direct session in DB -> killed: true, column: done.
      const killedDirectFiles = makeMemberDirs(tmp, killedDirectId);
      writeJsonl(killedDirectFiles.transcript, [
        { type: "USER_INPUT", step_index: 0, content: "stopped" },
      ]);
      setMtime(killedDirectFiles.transcript, now - 10 * 60 * 1000);

      const db = new DatabaseSync(join(tmp, "conversation_summaries.db"));
      db.exec(`CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT "",
        preview TEXT NOT NULL DEFAULT "",
        step_count INTEGER NOT NULL DEFAULT 0,
        last_modified_time TEXT NOT NULL,
        workspace_uris TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT "",
        agent_name TEXT NOT NULL DEFAULT "",
        parent_conversation_id TEXT NOT NULL DEFAULT "",
        spawner_conversation_id TEXT NOT NULL DEFAULT "",
        not_fully_idle INTEGER NOT NULL DEFAULT 0,
        killed INTEGER NOT NULL DEFAULT 0,
        has_waiting_steps INTEGER NOT NULL DEFAULT 0,
        non_top_level INTEGER NOT NULL DEFAULT 0,
        coordinator INTEGER NOT NULL DEFAULT 0
      )`);
      const ins = db.prepare(`INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      ins.run(swarmId, "Hardening Swarm", "", 6, "2026-12-24T11:00:00Z", '["file:///tmp/demo"]', "CASCADE_RUN_STATUS_IDLE", "", "", "", 0, 0, 0, 0, 0);
      ins.run(idleMidTurnWorkerId, "", "", 2, "2026-12-24T09:12:00Z", '["file:///tmp/demo"]', "CASCADE_RUN_STATUS_IDLE", "", "", "", 0, 0, 0, 1, 0);
      ins.run(emptyStatusWorkerId, "", "", 2, "2026-12-24T09:15:00Z", '["file:///tmp/demo"]', "", "", "", "", 0, 0, 0, 1, 0);
      ins.run(rebriefedWorkerId, "", "", 3, "2026-12-24T10:05:00Z", '["file:///tmp/demo"]', "CASCADE_RUN_STATUS_IDLE", "", "", "", 0, 0, 0, 1, 0);
      ins.run(askWorkerId, "", "", 3, "2026-12-26T13:59:55Z", '["file:///tmp/demo"]', "CASCADE_RUN_STATUS_IDLE", "", "", "", 0, 0, 0, 1, 0);
      ins.run(orphanBgDirectId, "Orphan BG direct", "Done", 4, "2026-12-26T13:55:00Z", '["file:///tmp/demo"]', "CASCADE_RUN_STATUS_IDLE", "", "", "", 0, 0, 0, 0, 0);
      ins.run(emptyStatusDirectId, "Empty status direct", "Old", 2, "2026-12-26T13:30:00Z", '["file:///tmp/demo"]', "", "", "", "", 0, 0, 0, 0, 0);
      ins.run(killedDirectId, "Killed direct", "Killed", 1, "2026-12-26T13:50:00Z", '["file:///tmp/demo"]', "CASCADE_RUN_STATUS_IDLE", "", "", "", 0, 1, 0, 0, 0);
      db.close();

      const snap = await collectAgy({ appData: tmp, now });
      const byId = new Map(snap.cards.map((c) => [c.id, c]));

      const coord = byId.get(`agy:swarm:${swarmId}:coordinator`);
      assert.equal(coord.column, "done");
      assert.equal(coord.doneAt, Date.parse("2026-12-24T11:00:00Z"));
      assert.equal(coord.attentionKind, null);

      const idleW = byId.get(`agy:swarm:${swarmId}:idle-worker`);
      assert.equal(idleW.column, "ready");
      assert.equal(idleW.status, "waiting");
      assert.equal(idleW.attentionKind, null);
      assert.equal(idleW.updatedAt, Date.parse("2026-12-24T09:12:00Z")); // no smearing from 11:00:00Z or 13:59:55Z

      const emptyW = byId.get(`agy:swarm:${swarmId}:empty-worker`);
      assert.equal(emptyW.column, "ready");
      assert.equal(emptyW.status, "waiting");
      assert.equal(emptyW.attentionKind, null);
      assert.equal(emptyW.model, "gemini-4-hydrogen-high");
      assert.equal(emptyW.updatedAt, Date.parse("2026-12-24T09:15:00Z"));

      const rebriefW = byId.get(`agy:swarm:${swarmId}:rebrief-worker`);
      assert.equal(rebriefW.column, "ready");
      assert.equal(rebriefW.updatedAt, Date.parse("2026-12-24T10:05:00Z"));

      const askW = byId.get(`agy:swarm:${swarmId}:ask-worker`);
      assert.equal(askW.column, "ready");
      assert.equal(askW.attentionKind, null);

      const orphanD = byId.get(`agy:direct:${orphanBgDirectId}`);
      assert.equal(orphanD.column, "done");
      assert.equal(orphanD.background, false);

      const emptyD = byId.get(`agy:direct:${emptyStatusDirectId}`);
      assert.equal(emptyD.column, "done");
      assert.equal(emptyD.attentionKind, null);

      const killedD = byId.get(`agy:direct:${killedDirectId}`);
      assert.equal(killedD.killed, true);
      assert.equal(killedD.column, "done");
      assert.equal(killedD.status, "killed");

      // Coordinator excluded from MVP; done direct sessions excluded from liveCount.
      const metrics = computeMetrics(snap.cards, snap.messages, snap.swarms, now);
      assert.equal(metrics.liveCount, 4); // idle-worker, empty-worker, rebrief-worker, ask-worker
      assert.equal(metrics.mvp.name, "rebrief-worker");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("filters swarm coordinators and archived rows before applying maxDirect and invalidates etag on direct transcript/annotation edits", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "swarm-board-direct-etag-"));
    try {
      const now = Date.parse("2026-12-26T14:00:00Z");
      const swarmId = "a1111111-1111-1111-1111-111111111111";
      const archivedId = "a2222222-2222-2222-2222-222222222222";
      const liveDirectId = "a3333333-3333-3333-3333-333333333333";

      const swarmDir = join(tmp, "brain", swarmId, ".system_generated", "swarm");
      mkdirSync(swarmDir, { recursive: true });
      writeJson(join(swarmDir, "members.json"), {
        title: "Filter Swarm",
        members: {
          coordinator: { conversation_id: swarmId, role: "coordinator", wake_mode: "mentions", killed: false },
        },
      });
      mkdirSync(join(tmp, "annotations"), { recursive: true });
      writeFileSync(join(tmp, "annotations", `${archivedId}.pbtxt`), "archived:true\n", "utf-8");

      const directFiles = makeMemberDirs(tmp, liveDirectId);
      writeJsonl(directFiles.transcript, [
        { type: "PLANNER_RESPONSE", step_index: 1, content: "First reply.", tool_calls: [] },
      ]);
      setMtime(directFiles.transcript, now - 10_000);

      const db = new DatabaseSync(join(tmp, "conversation_summaries.db"));
      db.exec(`CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT "",
        preview TEXT NOT NULL DEFAULT "",
        step_count INTEGER NOT NULL DEFAULT 0,
        last_modified_time TEXT NOT NULL,
        workspace_uris TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT "",
        agent_name TEXT NOT NULL DEFAULT "",
        parent_conversation_id TEXT NOT NULL DEFAULT "",
        spawner_conversation_id TEXT NOT NULL DEFAULT "",
        not_fully_idle INTEGER NOT NULL DEFAULT 0,
        killed INTEGER NOT NULL DEFAULT 0,
        has_waiting_steps INTEGER NOT NULL DEFAULT 0,
        non_top_level INTEGER NOT NULL DEFAULT 0,
        coordinator INTEGER NOT NULL DEFAULT 0
      )`);
      const ins = db.prepare(`INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      // Newer than liveDirectId, so naive slice(0, 1) before filtering would drop liveDirectId.
      ins.run(swarmId, "Coordinator", "", 1, "2026-12-26T13:59:59Z", '["file:///tmp/demo"]', "CASCADE_RUN_STATUS_IDLE", "", "", "", 0, 0, 0, 0, 0);
      ins.run(archivedId, "Archived", "", 1, "2026-12-26T13:59:58Z", '["file:///tmp/demo"]', "CASCADE_RUN_STATUS_IDLE", "", "", "", 0, 0, 0, 0, 0);
      ins.run(liveDirectId, "Kept direct", "", 2, "2026-12-26T13:59:50Z", '["file:///tmp/demo"]', "CASCADE_RUN_STATUS_IDLE", "", "", "", 0, 0, 0, 0, 0);
      db.close();

      const first = await collectAgy({ appData: tmp, maxDirect: 1, now });
      assert.ok(first.cards.some((c) => c.id === `agy:direct:${liveDirectId}`));
      assert.equal(first.cards.some((c) => c.id === `agy:direct:${archivedId}`), false);

      const warm = await collectAgy({ appData: tmp, maxDirect: 1, now: now + 1000, etag: first.etag });
      assert.equal(warm.unchanged, true);

      // Update direct transcript only -> etag must change.
      writeJsonl(directFiles.transcript, [
        { type: "PLANNER_RESPONSE", step_index: 1, content: "Updated reply with more text.", tool_calls: [] },
      ]);
      setMtime(directFiles.transcript, now + 2000);
      const afterTr = await collectAgy({ appData: tmp, maxDirect: 1, now: now + 2000, etag: first.etag });
      assert.equal(Boolean(afterTr.unchanged), false);
      assert.notEqual(afterTr.etag, first.etag);

      // Update direct annotation -> etag must change and hide archived session.
      writeFileSync(join(tmp, "annotations", `${liveDirectId}.pbtxt`), "archived:true\n", "utf-8");
      const afterAnn = await collectAgy({ appData: tmp, maxDirect: 1, now: now + 3000, etag: afterTr.etag });
      assert.equal(Boolean(afterAnn.unchanged), false);
      assert.notEqual(afterAnn.etag, afterTr.etag);
      assert.equal(afterAnn.cards.some((c) => c.id === `agy:direct:${liveDirectId}`), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
