// Swarm Board: Kanban dashboard for agent swarms and direct CLI sessions.
// Currently ships with the Agy CLI adapter (harnesses/agy.js); additional
// harness adapters register in harnesses/registry.js.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState } from "gpui-base";
import { checking, closeOverlay, home, nextCommand, notify, props, setShared, settings, shared, theme, window as appWindow } from "herdr";
import { HARNESSES, collectFromHarnesses, getHarness } from "./harnesses/registry.js";
import { computeMetrics, doneTimestamp } from "./harnesses/types.js";
import { boardPalette } from "./ui/theme.js";
import { renderHeader, renderMetricsStrip, renderBoard, renderDetailDrawer, renderFeed, renderCrew } from "./ui/components.js";

const ACTIVE_POLL_MS = 3000;
const IDLE_POLL_MS = 10_000;
const CONFIRM_KILL_TIMEOUT_MS = 6000;

export default class SwarmBoard extends View {
  init(_props, cx) {
    this.view = "board";
    this.scope = "all";
    this.selectedSwarmId = null; // null = auto-select once first snapshot arrives
    this.enabledHarnesses = HARNESSES.map((h) => h.id);
    this.live = true;
    this.loading = false;
    this.lastPollAt = 0;
    this.snapshotVersion = 0;
    this.lastEnabledKey = "";
    this.refreshSeq = 0;
    this.pendingRefresh = null;
    this.errors = [];
    this.snapshot = { collectedAt: 0, swarms: [], cards: [], messages: [], harnessStatus: {} };
    this.selectedCardId = null;
    this.expandedColumns = new Set();
    this.expandedMessages = new Set();
    this.showKilled = false;
    this.showAllMessages = false;
    this.doneRange = shared("swarm-board.doneRange") === "all" ? "all" : "today";
    const savedCleared = shared("swarm-board.doneClearedBefore");
    this.doneClearedBefore =
      typeof savedCleared === "number" && Number.isFinite(savedCleared) && savedCleared > 0
        ? savedCleared
        : 0;
    this.feedMemberFilter = null;
    this.feedSearchText = "";
    this.openPopover = null;
    this.copiedId = null;
    this.copiedTimer = null;
    this.confirmKill = null;
    this.confirmKillTimer = null;
    this.killingKey = null;
    this.dims = { width: 1280, height: 800 };
    this.wasVisible = true;
    this.handle = cx.focus_handle();

    this.feedSearch = InputState.new({ placeholder: "Filter posts or @member" });
    this.feedSearch.on("change", (_e, cx) => {
      this.feedSearchText = this.feedSearch.value();
      cx.notify();
    });
    this.feedSearch.on("focus", (_e, cx) => {
      this.searching = true;
      cx.notify();
    });
    this.feedSearch.on("blur", (_e, cx) => {
      this.searching = false;
      cx.notify();
    });

    if (checking()) return;

    this.refresh(cx, { force: true });
    this.timer = cx.timer.every(ACTIVE_POLL_MS, (cx) => {
      if (!this.live || this.loading) return;
      if (appWindow()?.visible === false) {
        this.wasVisible = false;
        return;
      }
      const hasActive = (this.snapshot.cards ?? []).some(
        (c) => c.column === "in_progress" || c.column === "in_review"
      );
      const interval = hasActive ? ACTIVE_POLL_MS : IDLE_POLL_MS;
      if (Date.now() - this.lastPollAt < interval - 100) return;
      this.refresh(cx, { silent: this.snapshot.collectedAt > 0 });
    });

    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "refresh") {
          this.refresh(cx, { force: true });
        } else if (cmd === "focus") {
          this.handle.focus();
          cx.notify();
        }
      }
    });
  }

  close() {
    this.timer?.cancel?.();
    this.timer = null;
    this.confirmKillTimer?.cancel?.();
    this.confirmKillTimer = null;
    this.copiedTimer?.cancel?.();
    this.copiedTimer = null;
    this.feedSearch?.release?.();
    this.handle?.release?.();
  }

  getDoneRange() {
    const val = shared("swarm-board.doneRange");
    if (val === "all") return "all";
    if (val === "today") return "today";
    return this.doneRange || "today";
  }

  getDoneClearedBefore() {
    const val = shared("swarm-board.doneClearedBefore");
    if (typeof val === "number" && Number.isFinite(val) && val >= 0) return val;
    return this.doneClearedBefore || 0;
  }

  setDoneRange(range, cx) {
    const next = range === "all" ? "all" : "today";
    this.doneRange = next;
    this.expandedColumns.delete("done");
    if (!checking()) setShared("swarm-board.doneRange", next);
    cx.notify();
  }

  clearDone(visibleDoneCards, cx) {
    const maxStamp = visibleDoneCards.reduce((m, c) => Math.max(m, doneTimestamp(c)), 0);
    const cutoff = Math.max(Date.now(), maxStamp);
    this.doneClearedBefore = cutoff;
    if (this.selectedCardId && visibleDoneCards.some((c) => c.id === this.selectedCardId)) {
      this.selectedCardId = null;
    }
    if (!checking()) setShared("swarm-board.doneClearedBefore", cutoff);
    cx.notify();
  }

  restoreDone(cx) {
    this.doneClearedBefore = 0;
    if (!checking()) setShared("swarm-board.doneClearedBefore", 0);
    cx.notify();
  }

  chooseDefaultSwarm(swarms) {
    if (this.selectedSwarmId !== null) {
      if (this.selectedSwarmId === "all") return "all";
      if (swarms.some((s) => s.id === this.selectedSwarmId)) return this.selectedSwarmId;
      return "all";
    }
    if (!swarms.length) return "all";
    const activeSwarm = swarms.find((s) => s.activeCount > 0 || s.attentionCount > 0);
    if (activeSwarm) return activeSwarm.id;
    return "all";
  }

  refresh(cx, { silent = false, force = false } = {}) {
    if (this.loading) {
      if (force) this.pendingRefresh = { force: true, silent: false };
      return;
    }
    this.loading = true;
    this.lastPollAt = Date.now();
    const seq = ++this.refreshSeq;
    if (!silent) cx.notify();
    cx.spawn(async (asyncCx) => {
      let shouldNotify = !silent;
      try {
        const data = await collectFromHarnesses(this.enabledHarnesses, {
          maxDirect: 24,
          force,
          sinceVersion: this.snapshotVersion,
          prevEnabledKey: this.lastEnabledKey,
        });
        if (seq !== this.refreshSeq) return;
        if (data.changed) {
          this.snapshot = {
            collectedAt: data.collectedAt,
            swarms: data.swarms,
            cards: data.cards,
            messages: data.messages,
            harnessStatus: data.harnessStatus,
          };
          this.snapshotVersion = data.version ?? this.snapshotVersion;
          this.lastEnabledKey = data.enabledKey ?? this.lastEnabledKey;
          this.errors = data.errors;
          this.selectedSwarmId = this.chooseDefaultSwarm(data.swarms);
          if (this.selectedCardId && !data.cards.some((c) => c.id === this.selectedCardId)) {
            this.selectedCardId = null;
          }
          shouldNotify = true;
        } else if (data.harnessStatus) {
          this.snapshot = { ...this.snapshot, harnessStatus: data.harnessStatus };
        }
      } catch (err) {
        if (seq !== this.refreshSeq) return;
        this.errors = [String(err?.message ?? err)];
        shouldNotify = true;
      } finally {
        if (seq === this.refreshSeq) {
          this.loading = false;
          if (shouldNotify) asyncCx.notify();
          if (this.pendingRefresh) {
            const next = this.pendingRefresh;
            this.pendingRefresh = null;
            this.refresh(asyncCx, next);
          }
        }
      }
    });
  }

  visibleData() {
    const swarmId = this.selectedSwarmId ?? "all";
    const allSwarms = this.snapshot.swarms ?? [];
    const selectedSwarm = swarmId !== "all" ? allSwarms.find((s) => s.id === swarmId) ?? null : null;

    let cards = this.snapshot.cards ?? [];
    if (selectedSwarm) {
      cards = cards.filter((c) => (c.kind === "swarm" ? c.swarmId === selectedSwarm.id : this.scope === "direct"));
    }
    if (this.scope === "swarm") cards = cards.filter((c) => c.kind === "swarm");
    else if (this.scope === "direct") cards = cards.filter((c) => c.kind === "direct");

    let messages = this.snapshot.messages ?? [];
    if (selectedSwarm) messages = messages.filter((m) => m.swarmId === selectedSwarm.id);

    const members = [...new Set(messages.filter((m) => !m.control && m.agent).map((m) => m.agent))];
    return { selectedSwarm, cards, messages, members };
  }

  openCard(card) {
    const adapter = getHarness(card.harness);
    if (!adapter) return;
    try {
      adapter.openInHerdr(card);
      const overlayId = props()?.overlay;
      if (overlayId) closeOverlay(overlayId);
    } catch (err) {
      notify({ title: "Swarm Board", body: String(err?.message ?? err), level: "error" });
    }
  }

  splitCard(card) {
    const adapter = getHarness(card.harness);
    if (!adapter) return;
    try {
      adapter.splitInHerdr(card);
      const overlayId = props()?.overlay;
      if (overlayId) closeOverlay(overlayId);
    } catch (err) {
      notify({ title: "Swarm Board", body: String(err?.message ?? err), level: "error" });
    }
  }

  armKill(key, kind, id, cx) {
    if (this.killingKey) return;
    this.confirmKillTimer?.cancel?.();
    this.confirmKill = { key, kind, id };
    cx.notify();
    this.confirmKillTimer = cx.timer.after(CONFIRM_KILL_TIMEOUT_MS, (timerCx) => {
      if (this.confirmKill?.key === key) {
        this.confirmKill = null;
        this.confirmKillTimer = null;
        timerCx.notify();
      }
    });
  }

  cancelKill(cx) {
    this.confirmKillTimer?.cancel?.();
    this.confirmKillTimer = null;
    if (!this.confirmKill) return;
    this.confirmKill = null;
    cx.notify();
  }

  executeKillCard(card, cx) {
    const key = `card:${card.id}`;
    if (this.killingKey) return;
    const adapter = getHarness(card.harness);
    if (!adapter?.killCard) {
      notify({ title: "Swarm Board", body: `Kill is not supported for ${card.harness}.`, level: "error" });
      this.cancelKill(cx);
      return;
    }
    this.confirmKillTimer?.cancel?.();
    this.confirmKillTimer = null;
    this.confirmKill = null;
    this.killingKey = key;
    const killSeq = ++this.refreshSeq;
    this.loading = true;
    cx.notify();
    cx.spawn(async (asyncCx) => {
      try {
        const res = await adapter.killCard(card);
        if (this.selectedCardId === card.id) this.selectedCardId = null;
        notify({ title: "Swarm Board", body: res?.message || "Removed conversation.", level: "info" });
      } catch (err) {
        notify({ title: "Swarm Board", body: String(err?.message ?? err), level: "error" });
      } finally {
        this.killingKey = null;
        this.pendingRefresh = null;
        if (this.refreshSeq === killSeq) this.loading = false;
        asyncCx.notify();
        this.refresh(asyncCx, { force: true });
      }
    });
  }

  executeKillSwarm(swarm, cx) {
    const key = `swarm:${swarm.id}`;
    if (this.killingKey) return;
    const adapter = getHarness(swarm.harness);
    if (!adapter?.killSwarm) {
      notify({ title: "Swarm Board", body: `Kill swarm is not supported for ${swarm.harness}.`, level: "error" });
      this.cancelKill(cx);
      return;
    }
    const swarmCards = (this.snapshot.cards ?? []).filter(
      (c) => c.kind === "swarm" && c.swarmId === swarm.id
    );
    this.confirmKillTimer?.cancel?.();
    this.confirmKillTimer = null;
    this.confirmKill = null;
    this.killingKey = key;
    const killSeq = ++this.refreshSeq;
    this.loading = true;
    cx.notify();
    cx.spawn(async (asyncCx) => {
      try {
        const res = await adapter.killSwarm(swarm, swarmCards);
        if (this.selectedSwarmId === swarm.id) this.selectedSwarmId = "all";
        this.selectedCardId = null;
        this.feedMemberFilter = null;
        notify({ title: "Swarm Board", body: res?.message || "Removed swarm.", level: "info" });
      } catch (err) {
        notify({ title: "Swarm Board", body: String(err?.message ?? err), level: "error" });
      } finally {
        this.killingKey = null;
        this.pendingRefresh = null;
        if (this.refreshSeq === killSeq) this.loading = false;
        asyncCx.notify();
        this.refresh(asyncCx, { force: true });
      }
    });
  }

  copyCardId(card, cx) {
    if (!card?.conversationId) return;
    cx.write_to_clipboard(card.conversationId);
    const id = card.id;
    this.copiedId = id;
    this.copiedTimer?.cancel?.();
    cx.notify();
    this.copiedTimer = cx.timer.after(1500, (timerCx) => {
      if (this.copiedId === id) {
        this.copiedId = null;
        this.copiedTimer = null;
        timerCx.notify();
      }
    });
  }

  onKeyDown(e, cx) {
    if (this.searching) {
      if (e.key === "escape") {
        this.feedSearch.blur();
        cx.stop_propagation();
      }
      return;
    }
    const m = e.modifiers ?? {};
    if (m.platform || m.control || m.alt) return;
    if (e.key === "escape") {
      if (this.confirmKill) {
        this.cancelKill(cx);
        cx.stop_propagation();
        return;
      }
      if (this.openPopover) this.openPopover = null;
      else if (this.selectedCardId) this.selectedCardId = null;
      else return;
    } else if (e.key === "r") {
      this.refresh(cx, { force: true });
      cx.stop_propagation();
      return;
    } else if (e.key === "1") {
      this.view = "board";
    } else if (e.key === "2") {
      this.view = "feed";
    } else if (e.key === "3") {
      this.view = "crew";
    } else {
      return;
    }
    cx.stop_propagation();
    cx.notify();
  }

  render(renderCx) {
    // Restart polling if the window just became visible again.
    const visible = appWindow()?.visible !== false;
    if (!checking() && visible && !this.wasVisible && this.live && !this.loading) {
      this.wasVisible = true;
      renderCx.spawn(async (cx) => {
        await cx.sleep(0);
        this.refresh(cx, { silent: this.snapshot.collectedAt > 0 });
      });
    } else {
      this.wasVisible = visible;
    }

    const t = theme();
    const darkHint = typeof settings()?.dark === "boolean" ? settings().dark : undefined;
    const p = boardPalette(t, darkHint);
    const zoom = Number(settings()?.zoom) || 1;
    const logicalWidth = (this.dims?.width ?? 1280) / zoom;
    const compact = logicalWidth < 920;
    const narrowBoard = logicalWidth < (this.selectedCardId ? 1360 : 1040);
    const now = Date.now();
    const homeDir = home();

    const { selectedSwarm, cards, messages, members } = this.visibleData();
    const metrics = computeMetrics(cards, messages, this.snapshot.swarms ?? [], now);
    const doneRange = this.getDoneRange();
    const doneClearedBefore = this.getDoneClearedBefore();
    const selectedCard = this.selectedCardId ? this.snapshot.cards.find((c) => c.id === this.selectedCardId) ?? null : null;
    const selectedCardSwarm =
      selectedCard?.kind === "swarm" && selectedCard.swarmId
        ? (this.snapshot.swarms ?? []).find((s) => s.id === selectedCard.swarmId) ?? null
        : null;

    const showEmpty =
      !this.loading &&
      !this.errors.length &&
      this.snapshot.swarms.length === 0 &&
      this.snapshot.cards.length === 0;

    return v_flex()
      .id("swarm-board-root")
      .size_full()
      .min_h(0)
      .min_w(0)
      .bg(p.canvasBg)
      .text_color(p.fg)
      .overflow_hidden()
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.onKeyDown(e, cx))
      .on_size_change((size, cx) => {
        if (Math.abs(size.width - this.dims.width) > 4 || Math.abs(size.height - this.dims.height) > 4) {
          this.dims = size;
          cx.notify();
        }
      })
      .child(
        renderHeader({
          p,
          view: this.view,
          scope: this.scope,
          swarms: this.snapshot.swarms ?? [],
          selectedSwarmId: this.selectedSwarmId ?? "all",
          metrics,
          harnesses: HARNESSES,
          enabledHarnesses: this.enabledHarnesses,
          harnessStatus: this.snapshot.harnessStatus,
          live: this.live,
          loading: this.loading,
          openPopover: this.openPopover,
          compact,
          confirmKill: this.confirmKill,
          killingKey: this.killingKey,
          now,
          onSetView: (view, cx) => {
            this.view = view;
            this.openPopover = null;
            this.confirmKillTimer?.cancel?.();
            this.confirmKillTimer = null;
            this.confirmKill = null;
            cx.notify();
          },
          onSetScope: (scope, cx) => {
            this.scope = scope;
            this.confirmKillTimer?.cancel?.();
            this.confirmKillTimer = null;
            this.confirmKill = null;
            cx.notify();
          },
          onSelectSwarm: (id, cx) => {
            this.selectedSwarmId = id;
            this.openPopover = null;
            this.selectedCardId = null;
            this.feedMemberFilter = null;
            this.cancelKill(cx);
            cx.notify();
          },
          onToggleHarness: (id, cx) => {
            const on = this.enabledHarnesses.includes(id);
            if (on && this.enabledHarnesses.length === 1) return;
            this.enabledHarnesses = on
              ? this.enabledHarnesses.filter((x) => x !== id)
              : [...this.enabledHarnesses, id];
            this.refresh(cx, { force: true });
          },
          onToggleLive: (cx) => {
            this.live = !this.live;
            if (this.live) this.refresh(cx, { force: true });
            else cx.notify();
          },
          onRefresh: (cx) => this.refresh(cx, { force: true }),
          onSetPopover: (name, cx) => {
            this.openPopover = name;
            cx.notify();
          },
          onArmKillSwarm: (swarm, cx) => this.armKill(`swarm:${swarm.id}`, "swarm", swarm.id, cx),
          onConfirmKillSwarm: (swarm, cx) => this.executeKillSwarm(swarm, cx),
          onCancelKill: (cx) => this.cancelKill(cx),
        })
      )
      .child(
        v_flex()
          .id("sb-body")
          .flex_1()
          .min_h(0)
          .min_w(0)
          .p(14)
          .gap(12)
          .when(this.errors.length > 0, (el) =>
            el.child(
              h_flex()
                .flex_none()
                .px(12)
                .py(8)
                .gap(8)
                .items_center()
                .rounded(9)
                .bg(p.columns.needs_attention.headerBg)
                .border_1()
                .border_color(p.blocked)
                .text_size(12)
                .text_color(p.columns.needs_attention.headerInk)
                .child(div().flex_1().min_w(0).whitespace_normal().child(this.errors.join(" | ")))
            )
          )
          .child(renderMetricsStrip({ p, metrics, selectedSwarm, scope: this.scope, compact }))
          .when(showEmpty, (el) =>
            el.child(
              v_flex()
                .flex_1()
                .items_center()
                .justify_center()
                .gap(8)
                .rounded(12)
                .bg(p.cardBg)
                .border_1()
                .border_color(p.border)
                .child(div().text_size(15).font_semibold().text_color(p.fg).child("No swarms or recent sessions found"))
                .child(div().text_size(12.5).text_color(p.dim).child("Start an agy swarm with /swarm or open a session to see cards here."))
            )
          )
          .when(!showEmpty, (el) =>
            el.child(
              h_flex()
                .id("sb-workspace")
                .flex_1()
                .min_h(0)
                .min_w(0)
                .gap(12)
                .child(
                  div()
                    .flex_1()
                    .h_full()
                    .min_w(0)
                    .min_h(0)
                    .when(this.view === "board", (box) =>
                      box.child(
                        renderBoard({
                          p,
                          cards,
                          swarms: this.snapshot.swarms ?? [],
                          selectedCardId: this.selectedCardId,
                          expandedColumns: this.expandedColumns,
                          doneRange,
                          doneClearedBefore,
                          narrow: narrowBoard,
                          now,
                          confirmKill: this.confirmKill,
                          killingKey: this.killingKey,
                          onSetDoneRange: (range, cx) => this.setDoneRange(range, cx),
                          onClearDone: (visibleDone, cx) => this.clearDone(visibleDone, cx),
                          onRestoreDone: (cx) => this.restoreDone(cx),
                          onSelectCard: (id, cx) => {
                            this.selectedCardId = this.selectedCardId === id ? null : id;
                            cx.notify();
                          },
                          onOpenCard: (card) => this.openCard(card),
                          onFeedCard: (card, cx) => {
                            if (card.swarmId) this.selectedSwarmId = card.swarmId;
                            this.feedMemberFilter = card.name;
                            this.feedSearchText = "";
                            this.feedSearch.set_value("");
                            this.view = "feed";
                            cx.notify();
                          },
                          onToggleExpand: (colId, cx) => {
                            if (this.expandedColumns.has(colId)) this.expandedColumns.delete(colId);
                            else this.expandedColumns.add(colId);
                            cx.notify();
                          },
                          onArmKillCard: (card, cx) => this.armKill(`card:${card.id}`, "card", card.id, cx),
                          onConfirmKillCard: (card, cx) => this.executeKillCard(card, cx),
                          onArmKillSwarm: (swarm, cx) => this.armKill(`swarm:${swarm.id}`, "swarm", swarm.id, cx),
                          onConfirmKillSwarm: (swarm, cx) => this.executeKillSwarm(swarm, cx),
                          onCancelKill: (cx) => this.cancelKill(cx),
                        })
                      )
                    )
                    .when(this.view === "feed", (box) =>
                      box.child(
                        renderFeed({
                          p,
                          messages,
                          searchInput: this.feedSearch,
                          searchValue: this.feedSearchText,
                          memberFilter: this.feedMemberFilter,
                          members,
                          showAllMessages: this.showAllMessages,
                          expandedMessages: this.expandedMessages,
                          now,
                          onSetMember: (name, cx) => {
                            this.feedMemberFilter = name;
                            cx.notify();
                          },
                          onClearFilters: (cx) => {
                            this.feedMemberFilter = null;
                            this.feedSearchText = "";
                            this.feedSearch.set_value("");
                            cx.notify();
                          },
                          onToggleShowAll: (cx) => {
                            this.showAllMessages = !this.showAllMessages;
                            cx.notify();
                          },
                          onToggleExpandMsg: (msgId, cx) => {
                            if (this.expandedMessages.has(msgId)) this.expandedMessages.delete(msgId);
                            else this.expandedMessages.add(msgId);
                            cx.notify();
                          },
                        })
                      )
                    )
                    .when(this.view === "crew", (box) =>
                      box.child(
                        renderCrew({
                          p,
                          cards,
                          swarms: this.snapshot.swarms ?? [],
                          showKilled: this.showKilled,
                          confirmKill: this.confirmKill,
                          killingKey: this.killingKey,
                          now,
                          onToggleShowKilled: (cx) => {
                            this.showKilled = !this.showKilled;
                            cx.notify();
                          },
                          onSelectCard: (id, cx) => {
                            this.selectedCardId = this.selectedCardId === id ? null : id;
                            cx.notify();
                          },
                          onOpenCard: (card) => this.openCard(card),
                          onFeedCard: (card, cx) => {
                            if (card.swarmId) this.selectedSwarmId = card.swarmId;
                            this.feedMemberFilter = card.name;
                            this.feedSearchText = "";
                            this.feedSearch.set_value("");
                            this.view = "feed";
                            cx.notify();
                          },
                          onArmKillCard: (card, cx) => this.armKill(`card:${card.id}`, "card", card.id, cx),
                          onConfirmKillCard: (card, cx) => this.executeKillCard(card, cx),
                          onArmKillSwarm: (swarm, cx) => this.armKill(`swarm:${swarm.id}`, "swarm", swarm.id, cx),
                          onConfirmKillSwarm: (swarm, cx) => this.executeKillSwarm(swarm, cx),
                          onCancelKill: (cx) => this.cancelKill(cx),
                        })
                      )
                    )
                )
                .when(Boolean(selectedCard), (row) =>
                  row.child(
                    renderDetailDrawer({
                      p,
                      card: selectedCard,
                      swarm: selectedCardSwarm,
                      messages: this.snapshot.messages ?? [],
                      homeDir,
                      copiedId: this.copiedId,
                      confirmKill: this.confirmKill,
                      killingKey: this.killingKey,
                      now,
                      onClose: (cx) => {
                        this.selectedCardId = null;
                        cx.notify();
                      },
                      onOpen: (card) => this.openCard(card),
                      onSplit: (card) => this.splitCard(card),
                      onCopyId: (card, cx) => this.copyCardId(card, cx),
                      onFeed: (card, cx) => {
                        if (card.swarmId) this.selectedSwarmId = card.swarmId;
                        this.feedMemberFilter = card.name;
                        this.feedSearchText = "";
                        this.feedSearch.set_value("");
                        this.view = "feed";
                        cx.notify();
                      },
                      onArmKillCard: (card, cx) => this.armKill(`card:${card.id}`, "card", card.id, cx),
                      onConfirmKillCard: (card, cx) => this.executeKillCard(card, cx),
                      onArmKillSwarm: (swarm, cx) => this.armKill(`swarm:${swarm.id}`, "swarm", swarm.id, cx),
                      onConfirmKillSwarm: (swarm, cx) => this.executeKillSwarm(swarm, cx),
                      onCancelKill: (cx) => this.cancelKill(cx),
                    })
                  )
                )
            )
          )
      );
  }
}
