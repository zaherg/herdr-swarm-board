// Pure GPUI element builders for Swarm Board (header, metrics strip, Kanban board,
// detail drawer, board feed, and crew roster).
// Every interactive handler forwards GPUI's live event `cx` to its callback so
// callers never close over a stale render context.

import { div, svg, image } from "gpui-kit";
import { h_flex, v_flex, Popover, Input, TextView } from "gpui-base";
import {
  COLUMNS,
  VIEWS,
  SCOPES,
  clip,
  filterDoneCards,
  formatCardTime,
  formatClock,
  formatDuration,
  formatFullDateTime,
  shortModel,
  shortPath,
  truncateMultiline,
} from "../harnesses/types.js";
import { alpha, avatarColor, avatarInitials } from "./theme.js";

const ICONS = "mods/swarm-board/icons";
const READY_COLLAPSE_LIMIT = 8;
const DONE_COLLAPSE_LIMIT = 12;
const FEED_PAGE_SIZE = 30;
const FEED_PREVIEW_CHARS = 340;

const ATTENTION_LABELS = {
  quota: "Quota",
  error: "Error",
  stuck: "Stuck",
  question: "Question",
  blocked: "Blocked",
};

function icon(name, size, color) {
  return svg(`${ICONS}/${name}.svg`).size(size).flex_none().text_color(color);
}

function avatar(name, size = 26) {
  const c = avatarColor(name);
  const initials = avatarInitials(name);
  return div()
    .size(size)
    .flex_none()
    .rounded_full()
    .bg(c.bg)
    .text_color(c.fg)
    .flex()
    .items_center()
    .justify_center()
    .text_size(Math.max(9.5, Math.round(size * 0.4)))
    .font_semibold()
    .child(initials);
}

function cardSubtitle(card) {
  const parts = [];
  if (card.kind === "direct") {
    parts.push("Agy session");
  } else {
    const model = shortModel(card.model);
    if (model) parts.push(model);
    if (card.role && card.role !== "worker") parts.push(card.role);
    else if (!model) parts.push("worker");
  }
  return parts.join(" · ");
}

function statusDot(color, size = 7) {
  return div().size(size).flex_none().rounded_full().bg(color);
}

function progressBar(pct, p) {
  const clamped = Math.max(0, Math.min(100, pct));
  return div()
    .relative()
    .h(7)
    .w_full()
    .rounded_full()
    .bg(p.pillBg)
    .overflow_hidden()
    .when(clamped > 0, (track) =>
      track.child(div().h_full().w(`${clamped}%`).rounded_full().bg(p.done))
    );
}

function stopProp(_e, cx) {
  cx.stop_propagation();
}

function cardTimestamp(card, now) {
  const stamp = card.column === "done" ? card.doneAt ?? card.lastPostTs ?? card.updatedAt : card.updatedAt ?? card.startedAt;
  return {
    label: formatCardTime(stamp, now),
    full: formatFullDateTime(stamp, now),
  };
}

function renderKillControl({
  id,
  killKey,
  label,
  confirmLabel,
  height = 28,
  p,
  confirmKill,
  killingKey,
  onArm,
  onConfirm,
  onCancel,
}) {
  const armed = confirmKill?.key === killKey;
  const busy = killingKey === killKey;

  if (busy) {
    return h_flex()
      .id(`${id}-busy`)
      .h(height)
      .px(9)
      .gap(5)
      .flex_none()
      .items_center()
      .rounded(7)
      .bg(alpha(p.blocked, 0.14))
      .border_1()
      .border_color(alpha(p.blocked, 0.35))
      .text_size(11)
      .font_semibold()
      .text_color(p.columns.needs_attention.headerInk)
      .child(svg(`${ICONS}/spinner.svg`).size(11).flex_none().text_color(p.blocked).spin(900))
      .child("Killing...");
  }

  if (armed) {
    return h_flex()
      .flex_none()
      .gap(4)
      .items_center()
      .child(
        h_flex()
          .id(`${id}-confirm`)
          .h(height)
          .px(9)
          .gap(4)
          .items_center()
          .rounded(7)
          .bg(p.blocked)
          .text_size(11)
          .font_semibold()
          .text_color("#ffffff")
          .cursor_pointer()
          .hover((s) => s.opacity(0.9))
          .on_mouse_down("left", stopProp)
          .on_click((_e, cx) => {
            cx.stop_propagation();
            onConfirm(cx);
          })
          .child(icon("kill", 11.5, "#ffffff"))
          .child(confirmLabel)
      )
      .child(
        div()
          .id(`${id}-cancel`)
          .size(height)
          .flex_none()
          .flex()
          .items_center()
          .justify_center()
          .rounded(7)
          .bg(p.pillBg)
          .border_1()
          .border_color(p.border)
          .cursor_pointer()
          .hover((s) => s.bg(p.cardHover))
          .tooltip("Cancel kill (Esc)")
          .on_mouse_down("left", stopProp)
          .on_click((_e, cx) => {
            cx.stop_propagation();
            onCancel(cx);
          })
          .child(icon("close", 11, p.muted))
      );
  }

  return h_flex()
    .id(id)
    .h(height)
    .px(9)
    .gap(4)
    .flex_none()
    .items_center()
    .rounded(7)
    .bg(alpha(p.blocked, 0.12))
    .border_1()
    .border_color(alpha(p.blocked, 0.28))
    .text_size(11)
    .font_semibold()
    .text_color(p.columns.needs_attention.headerInk)
    .cursor_pointer()
    .hover((s) => s.bg(alpha(p.blocked, 0.22)))
    .on_mouse_down("left", stopProp)
    .on_click((_e, cx) => {
      cx.stop_propagation();
      onArm(cx);
    })
    .child(icon("kill", 11.5, p.columns.needs_attention.headerInk))
    .child(label);
}

export function renderHeader({
  p,
  view,
  scope,
  swarms,
  selectedSwarmId,
  metrics,
  harnesses,
  enabledHarnesses,
  harnessStatus,
  live,
  loading,
  openPopover,
  compact,
  confirmKill,
  killingKey,
  now,
  onSetView,
  onSetScope,
  onSelectSwarm,
  onToggleHarness,
  onToggleLive,
  onRefresh,
  onSetPopover,
  onArmKillSwarm,
  onConfirmKillSwarm,
  onCancelKill,
}) {
  const selectedSwarm =
    selectedSwarmId && selectedSwarmId !== "all"
      ? swarms.find((s) => s.id === selectedSwarmId) ?? null
      : null;
  const swarmLabel = selectedSwarm
    ? clip(selectedSwarm.title, compact ? 18 : 26)
    : swarms.length
      ? `All swarms (${swarms.length})`
      : "All sessions";

  const activeHarnessCount = enabledHarnesses.length;
  const primaryHarness = harnesses.find((h) => enabledHarnesses.includes(h.id)) ?? harnesses[0];
  const harnessLabel =
    activeHarnessCount === 1 && primaryHarness
      ? primaryHarness.label
      : `${activeHarnessCount} harnesses`;

  const viewTabs = h_flex()
    .flex_none()
    .items_center()
    .gap(2)
    .p(2)
    .rounded(9)
    .bg(p.pillBg)
    .children(
      VIEWS.map((v) => {
        const active = view === v.id;
        return h_flex()
          .id(`sb-view-${v.id}`)
          .h(26)
          .px(compact ? 8 : 10)
          .gap(5)
          .items_center()
          .rounded(7)
          .cursor_pointer()
          .text_size(12)
          .font_medium()
          .when(active, (el) => el.bg(p.solidBg).text_color(p.solidFg))
          .when(!active, (el) => el.text_color(p.muted).hover((s) => s.bg(p.cardHover).text_color(p.fg)))
          .on_click((_e, cx) => onSetView(v.id, cx))
          .child(svg(v.icon).size(12.5).flex_none().text_color(active ? p.solidFg : p.muted))
          .when(!compact || active, (el) => el.child(v.label));
      })
    );

  const statusPill = h_flex()
    .flex_none()
    .h(28)
    .px(10)
    .gap(9)
    .items_center()
    .rounded(99)
    .bg(p.cardBg)
    .border_1()
    .border_color(p.border)
    .text_size(11.5)
    .font_medium()
    .child(
      h_flex()
        .gap(5)
        .items_center()
        .text_color(p.columns.in_progress.headerInk)
        .child(statusDot(p.working, 6))
        .child(`${metrics.workingCount} working`)
    )
    .child(
      h_flex()
        .gap(5)
        .items_center()
        .text_color(metrics.attentionCount > 0 ? p.columns.needs_attention.headerInk : p.dim)
        .child(statusDot(metrics.attentionCount > 0 ? p.blocked : p.dim, 6))
        .child(`${metrics.attentionCount} to check`)
    )
    .child(
      h_flex()
        .gap(5)
        .items_center()
        .text_color(p.columns.done.headerInk)
        .child(statusDot(p.done, 6))
        .child(`${metrics.liveCount} live`)
    );

  const buildSwarmMenu = () =>
    v_flex()
      .id("sb-swarm-menu")
      .w(340)
      .p(5)
      .gap(2)
      .rounded(10)
      .bg(p.popoverBg)
      .border_1()
      .border_color(p.border)
      .shadow_lg()
      .child(
        h_flex()
          .id("sb-swarm-opt-all")
          .w_full()
          .px(9)
          .py(7)
          .gap(8)
          .items_center()
          .rounded(7)
          .cursor_pointer()
          .bg(selectedSwarmId === "all" ? p.pillBg : "#00000000")
          .hover((s) => s.bg(p.cardHover))
          .on_click((_e, cx) => onSelectSwarm("all", cx))
          .child(icon("layers", 13, p.muted))
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .child(div().text_size(12.5).font_medium().text_color(p.fg).child("All swarms and sessions"))
              .child(div().text_size(11).text_color(p.dim).child(`${swarms.length} swarm${swarms.length === 1 ? "" : "s"} across enabled harnesses`))
          )
          .when(selectedSwarmId === "all", (el) => el.child(icon("check", 13, p.accent)))
      )
      .when(swarms.length > 0, (el) => el.child(div().h(1).my(2).bg(p.border)))
      .children(
        swarms.map((s) => {
          const selected = selectedSwarmId === s.id;
          const dotColor = s.attentionCount > 0 ? p.blocked : s.activeCount > 0 ? p.working : p.done;
          const stamp = formatCardTime(s.updatedAt, now);
          const fullStamp = formatFullDateTime(s.updatedAt, now);
          return h_flex()
            .id(`sb-swarm-opt-${s.id}`)
            .w_full()
            .px(9)
            .py(7)
            .gap(8)
            .items_center()
            .rounded(7)
            .cursor_pointer()
            .bg(selected ? p.pillBg : "#00000000")
            .hover((st) => st.bg(p.cardHover))
            .when(Boolean(fullStamp), (el) => el.tooltip(fullStamp))
            .on_click((_e, cx) => onSelectSwarm(s.id, cx))
            .child(statusDot(dotColor, 7))
            .child(
              v_flex()
                .flex_1()
                .min_w(0)
                .gap(1)
                .child(div().min_w(0).truncate().text_size(12.5).font_medium().text_color(p.fg).child(s.title))
                .child(
                  div()
                    .min_w(0)
                    .truncate()
                    .text_size(11)
                    .text_color(p.dim)
                    .child(`${s.memberCount} members · ${s.messageCount} posts${stamp ? ` · ${stamp}` : ""}`)
                )
            )
            .when(selected, (el) => el.child(icon("check", 13, p.accent)));
        })
      );

  const swarmPicker = Popover.new("sb-swarm-popover")
    .anchor("top_right")
    .open(openPopover === "swarm")
    .on_open_change((open, cx) => onSetPopover(open ? "swarm" : null, cx))
    .trigger(
      h_flex()
        .id("sb-swarm-trigger")
        .h(28)
        .px(10)
        .gap(6)
        .items_center()
        .rounded(8)
        .bg(p.cardBg)
        .border_1()
        .border_color(openPopover === "swarm" ? p.accent : p.border)
        .cursor_pointer()
        .hover((s) => s.bg(p.cardHover))
        .child(icon("layers", 13, p.muted))
        .child(div().max_w(compact ? 120 : 185).truncate().text_size(12).font_medium().text_color(p.fg).child(swarmLabel))
        .child(icon("chevron-down", 12, p.dim))
    )
    .content(openPopover === "swarm" ? buildSwarmMenu() : div());

  const scopeToggle = h_flex()
    .flex_none()
    .items_center()
    .p(2)
    .gap(2)
    .rounded(9)
    .bg(p.pillBg)
    .children(
      SCOPES.map((s) => {
        const active = scope === s.id;
        return div()
          .id(`sb-scope-${s.id}`)
          .h(24)
          .px(9)
          .flex()
          .items_center()
          .rounded(7)
          .cursor_pointer()
          .text_size(11.5)
          .font_medium()
          .when(active, (el) => el.bg(p.cardBg).text_color(p.fg).border_1().border_color(p.border))
          .when(!active, (el) => el.text_color(p.muted).hover((st) => st.text_color(p.fg)))
          .on_click((_e, cx) => onSetScope(s.id, cx))
          .child(s.label);
      })
    );

  const buildHarnessMenu = () =>
    v_flex()
      .id("sb-harness-menu")
      .w(270)
      .p(6)
      .gap(4)
      .rounded(10)
      .bg(p.popoverBg)
      .border_1()
      .border_color(p.border)
      .shadow_lg()
      .child(div().px(8).py(2).text_size(11).font_semibold().text_color(p.dim).child("Harnesses"))
      .children(
        harnesses.map((h) => {
          const on = enabledHarnesses.includes(h.id);
          const st = harnessStatus?.[h.id];
          return h_flex()
            .id(`sb-harness-${h.id}`)
            .w_full()
            .px(8)
            .py(7)
            .gap(8)
            .items_center()
            .rounded(7)
            .cursor_pointer()
            .bg(on ? p.pillBg : "#00000000")
            .hover((s) => s.bg(p.cardHover))
            .on_click((_e, cx) => onToggleHarness(h.id, cx))
            .child(image(h.icon).size(16).flex_none())
            .child(
              v_flex()
                .flex_1()
                .min_w(0)
                .gap(1)
                .child(div().text_size(12.5).font_medium().text_color(p.fg).child(h.label))
                .child(
                  div()
                    .text_size(11)
                    .text_color(st?.ok === false ? p.blocked : p.dim)
                    .truncate()
                    .child(
                      st?.ok === false
                        ? st.error || "Collector error"
                        : st
                          ? `${st.swarms} swarms · ${st.cards} cards`
                          : h.description
                    )
                )
            )
            .child(statusDot(on ? p.done : p.dim, 7));
        })
      )
      .child(div().h(1).my(2).bg(p.border))
      .child(
        div()
          .px(8)
          .py(3)
          .text_size(11)
          .text_color(p.dim)
          .whitespace_normal()
          .child("Add new adapters in harnesses/registry.js to track other CLIs.")
      );

  const harnessPicker = Popover.new("sb-harness-popover")
    .anchor("top_right")
    .open(openPopover === "harness")
    .on_open_change((open, cx) => onSetPopover(open ? "harness" : null, cx))
    .trigger(
      h_flex()
        .id("sb-harness-trigger")
        .h(28)
        .px(9)
        .gap(6)
        .items_center()
        .rounded(8)
        .bg(p.cardBg)
        .border_1()
        .border_color(openPopover === "harness" ? p.accent : p.border)
        .cursor_pointer()
        .hover((s) => s.bg(p.cardHover))
        .tooltip("Enabled agent harnesses")
        .when(Boolean(primaryHarness?.icon), (el) => el.child(image(primaryHarness.icon).size(14).flex_none()))
        .when(!compact, (el) => el.child(div().text_size(12).font_medium().text_color(p.fg).child(harnessLabel)))
    )
    .content(openPopover === "harness" ? buildHarnessMenu() : div());

  const liveBtn = h_flex()
    .id("sb-live-toggle")
    .h(28)
    .px(9)
    .gap(5)
    .items_center()
    .rounded(8)
    .bg(live ? p.cardBg : p.pillBg)
    .border_1()
    .border_color(p.border)
    .cursor_pointer()
    .hover((s) => s.bg(p.cardHover))
    .tooltip(live ? "Live polling enabled. Click to pause." : "Polling paused. Click to resume.")
    .on_click((_e, cx) => onToggleLive(cx))
    .child(statusDot(live ? p.done : p.dim, 6))
    .child(div().text_size(12).font_medium().text_color(live ? p.fg : p.muted).child(live ? "Live" : "Paused"));

  const refreshBtn = h_flex()
    .id("sb-refresh")
    .size(28)
    .flex_none()
    .items_center()
    .justify_center()
    .rounded(8)
    .bg(p.cardBg)
    .border_1()
    .border_color(p.border)
    .cursor_pointer()
    .hover((s) => s.bg(p.cardHover))
    .tooltip("Refresh now (R)")
    .on_click((_e, cx) => onRefresh(cx))
    .child(
      loading
        ? svg(`${ICONS}/spinner.svg`).size(13).flex_none().text_color(p.working).spin(900)
        : icon("refresh", 13, p.muted)
    );

  return h_flex()
    .id("sb-header")
    .w_full()
    .flex_none()
    .px(16)
    .py(10)
    .gap(10)
    .flex_wrap()
    .items_center()
    .justify_between()
    .bg(p.barBg)
    .border_b(1)
    .border_color(p.border)
    .child(
      h_flex()
        .gap(12)
        .items_center()
        .flex_wrap()
        .child(
          h_flex()
            .gap(7)
            .items_center()
            .flex_none()
            .child(div().size(24).rounded(6).bg(p.solidBg).flex().items_center().justify_center().child(icon("swarm", 14, p.solidFg)))
            .child(div().text_size(15).font_bold().text_color(p.fg).child("Swarm Board"))
        )
        .child(viewTabs)
        .when(!compact, (el) => el.child(statusPill))
    )
    .child(
      h_flex()
        .gap(7)
        .items_center()
        .flex_wrap()
        .child(swarmPicker)
        .when(Boolean(selectedSwarm), (el) =>
          el.child(
            renderKillControl({
              id: "sb-header-kill-swarm",
              killKey: `swarm:${selectedSwarm.id}`,
              label: "Kill swarm",
              confirmLabel: "Confirm kill swarm?",
              height: 28,
              p,
              confirmKill,
              killingKey,
              onArm: (cx) => onArmKillSwarm(selectedSwarm, cx),
              onConfirm: (cx) => onConfirmKillSwarm(selectedSwarm, cx),
              onCancel: onCancelKill,
            })
          )
        )
        .child(scopeToggle)
        .child(harnessPicker)
        .child(liveBtn)
        .child(refreshBtn)
    );
}

export function renderMetricsStrip({ p, metrics, selectedSwarm, scope, compact }) {
  const pct = metrics.progressTotal > 0 ? Math.round((metrics.progressDone / metrics.progressTotal) * 100) : 0;
  const cell = (key, label, body, last = false) =>
    v_flex()
      .id(`sb-metric-${key}`)
      .flex_1()
      .min_w(0)
      .px(14)
      .py(10)
      .gap(3)
      .justify_center()
      .when(!last, (el) => el.border_r(1).border_color(p.border))
      .child(div().text_size(11).text_color(p.dim).truncate().child(label))
      .child(body);

  return h_flex()
    .id("sb-metrics")
    .w_full()
    .flex_none()
    .rounded(12)
    .bg(p.cardBg)
    .border_1()
    .border_color(p.border)
    .overflow_hidden()
    .child(
      cell(
        "closed",
        "Closed today",
        h_flex()
          .gap(5)
          .items_end()
          .child(div().text_size(18).font_bold().text_color(p.fg).child(String(metrics.closedToday)))
          .child(div().pb(2).text_size(12).text_color(p.dim).truncate().child(`/ ${metrics.closedAllTime} all-time`))
      )
    )
    .child(
      cell(
        "posts",
        "Board posts",
        h_flex()
          .gap(5)
          .items_end()
          .child(div().text_size(18).font_bold().text_color(p.fg).child(String(metrics.postsTotal)))
          .child(div().pb(2).text_size(12).text_color(p.dim).truncate().child(`${metrics.totalSteps} steps`))
      )
    )
    .child(
      cell(
        "turnaround",
        "Avg turnaround",
        div().text_size(18).font_bold().text_color(p.fg).truncate().child(formatDuration(metrics.avgTurnaroundMs))
      )
    )
    .when(!compact, (el) =>
      el.child(
        cell(
          "mvp",
          "Top worker",
          metrics.mvp
            ? h_flex()
                .gap(7)
                .items_center()
                .child(avatar(metrics.mvp.name, 22))
                .child(
                  v_flex()
                    .min_w(0)
                    .child(div().min_w(0).truncate().text_size(13).font_semibold().text_color(p.fg).child(metrics.mvp.name))
                    .child(div().min_w(0).truncate().text_size(10.5).text_color(p.dim).child(`${metrics.mvp.done} done · ${metrics.mvp.posts} posts`))
                )
            : div().text_size(13).text_color(p.dim).child("No workers yet")
        )
      )
    )
    .child(
      v_flex()
        .id("sb-metric-progress")
        .flex_grow(1)
        .min_w(compact ? 160 : 230)
        .px(14)
        .py(10)
        .gap(5)
        .justify_center()
        .child(
          h_flex()
            .justify_between()
            .items_center()
            .gap(8)
            .child(
              div()
                .text_size(11)
                .font_semibold()
                .text_color(p.fg)
                .truncate()
                .child(selectedSwarm?.phase?.label ? clip(selectedSwarm.phase.label, 22) : "Task progress")
            )
            .child(
              div()
                .px(7)
                .h(20)
                .flex()
                .items_center()
                .rounded(99)
                .bg(p.pillBg)
                .border_1()
                .border_color(p.border)
                .text_size(10.5)
                .font_medium()
                .text_color(p.muted)
                .child(scope === "direct" ? "Direct scope" : `${metrics.swarmCount} swarm${metrics.swarmCount === 1 ? "" : "s"}`)
            )
        )
        .child(progressBar(pct, p))
        .child(div().text_size(10.5).text_color(p.dim).child(`${metrics.progressDone} / ${metrics.progressTotal} done · ${pct}%`))
    );
}

function renderCard({
  card,
  swarm,
  p,
  selected,
  now,
  confirmKill,
  killingKey,
  onSelect,
  onOpen,
  onFeed,
  onArmKillCard,
  onConfirmKillCard,
  onArmKillSwarm,
  onConfirmKillSwarm,
  onCancelKill,
}) {
  const colStyle = p.columns[card.column] ?? p.columns.ready;
  const subtitle = cardSubtitle(card);
  const stamp = cardTimestamp(card, now);
  const frame = v_flex()
    .id(`sb-card-${card.id}`)
    .relative()
    .w_full()
    .flex_none()
    .rounded(10)
    .bg(p.cardBg)
    .border_1()
    .border_color(selected ? p.accent : p.border)
    .overflow_hidden()
    .cursor_pointer()
    .hover((s) => s.bg(p.cardHover))
    .on_click((_e, cx) => onSelect(card.id, cx));

  if (card.column === "ready") {
    return frame
      .px(10)
      .py(9)
      .when(Boolean(stamp.full), (el) => el.tooltip(stamp.full))
      .child(
        h_flex()
          .gap(9)
          .items_center()
          .child(avatar(card.name, 26))
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .gap(1)
              .child(div().min_w(0).truncate().text_size(12.5).font_semibold().text_color(p.fg).child(card.name))
              .child(
                div()
                  .min_w(0)
                  .truncate()
                  .text_size(11)
                  .text_color(p.dim)
                  .child(stamp.label ? `${subtitle} · ${stamp.label}` : subtitle)
              )
          )
          .child(icon("chevron-right", 13, p.dim))
      );
  }

  if (card.column === "in_progress") {
    const snippet = card.activity || card.summary;
    const elapsed = card.briefTs && now >= card.briefTs ? formatDuration(now - card.briefTs) : "";
    return frame
      .p(11)
      .gap(7)
      .child(div().min_w(0).whitespace_normal().text_size(12.5).font_semibold().line_height("17px").text_color(p.fg).child(clip(card.title, 78)))
      .when(Boolean(snippet && snippet !== card.title), (el) =>
        el.child(div().min_w(0).whitespace_normal().text_size(11.5).line_height("16px").text_color(p.muted).child(clip(snippet, 105)))
      )
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .justify_between()
          .child(
            h_flex()
              .min_w(0)
              .gap(5)
              .items_center()
              .child(svg(`${ICONS}/spinner.svg`).size(11).flex_none().text_color(p.working).spin(900))
              .child(
                div()
                  .text_size(11)
                  .font_medium()
                  .text_color(colStyle.headerInk)
                  .truncate()
                  .child(card.background ? "Working · bg task" : elapsed ? `Working for ${elapsed}` : "Working")
              )
          )
          .when(Boolean(stamp.label), (el) =>
            el.child(
              div()
                .flex_none()
                .text_size(10.5)
                .text_color(p.dim)
                .tooltip(stamp.full)
                .child(stamp.label)
            )
          )
      )
      .child(
        h_flex()
          .pt(2)
          .gap(8)
          .items_center()
          .child(avatar(card.name, 22))
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .child(div().min_w(0).truncate().text_size(11.5).font_semibold().text_color(p.fg).child(card.name))
              .child(div().min_w(0).truncate().text_size(10.5).text_color(p.dim).child(subtitle))
          )
          .child(icon("chevron-right", 13, p.dim))
      );
  }

  if (card.column === "needs_attention") {
    const badgeText = ATTENTION_LABELS[card.attentionKind] || "Attention";
    const actionLabel = card.herdrPane || card.herdrTerminal ? "Open in Herdr" : "Resume in Herdr";
    return frame
      .pl(13)
      .pr(11)
      .py(11)
      .gap(8)
      .child(div().absolute().top(0).bottom(0).left(0).w(3).bg(p.blocked))
      .child(
        h_flex()
          .gap(6)
          .items_start()
          .justify_between()
          .child(div().flex_1().min_w(0).whitespace_normal().text_size(12.5).font_semibold().line_height("17px").text_color(p.fg).child(clip(card.title, 72)))
          .child(
            div()
              .flex_none()
              .px(5)
              .h(18)
              .flex()
              .items_center()
              .rounded(4)
              .bg(alpha(p.blocked, 0.16))
              .text_size(10)
              .font_semibold()
              .text_color(colStyle.headerInk)
              .child(badgeText)
          )
      )
      .when(Boolean(card.attentionReason), (el) =>
        el.child(div().min_w(0).whitespace_normal().text_size(11.5).line_height("16px").text_color(p.muted).child(clip(card.attentionReason, 105)))
      )
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(avatar(card.name, 22))
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .child(div().min_w(0).truncate().text_size(11.5).font_semibold().text_color(p.fg).child(card.name))
              .child(
                div()
                  .min_w(0)
                  .truncate()
                  .text_size(10.5)
                  .text_color(p.dim)
                  .when(Boolean(stamp.full), (el) => el.tooltip(stamp.full))
                  .child(stamp.label ? `${subtitle} · ${stamp.label}` : subtitle)
              )
          )
          .child(icon("chevron-right", 13, p.dim))
      )
      .child(
        h_flex()
          .w_full()
          .gap(6)
          .items_center()
          .child(
            h_flex()
              .id(`sb-open-${card.id}`)
              .flex_1()
              .min_w(0)
              .h(30)
              .gap(5)
              .items_center()
              .justify_center()
              .rounded(7)
              .bg(colStyle.buttonBg)
              .border_1()
              .border_color(alpha(colStyle.buttonInk, 0.2))
              .text_size(11.5)
              .font_semibold()
              .text_color(colStyle.buttonInk)
              .cursor_pointer()
              .hover((s) => s.bg(alpha(p.done, 0.24)))
              .on_mouse_down("left", stopProp)
              .on_click((_e, cx) => {
                cx.stop_propagation();
                onOpen(card, cx);
              })
              .child(icon("external", 12, colStyle.buttonInk))
              .child(div().truncate().child(actionLabel))
          )
          .child(
            (() => {
              const isCoordKill = card.role === "coordinator" && Boolean(swarm);
              return renderKillControl({
                id: isCoordKill ? `sb-kill-swarm-${swarm.id}` : `sb-kill-${card.id}`,
                killKey: isCoordKill ? `swarm:${swarm.id}` : `card:${card.id}`,
                label: isCoordKill ? "Kill swarm" : "Kill",
                confirmLabel: isCoordKill ? `Confirm kill ${swarm.memberCount}?` : "Confirm kill",
                height: 30,
                p,
                confirmKill,
                killingKey,
                onArm: (cx) => (isCoordKill ? onArmKillSwarm(swarm, cx) : onArmKillCard(card, cx)),
                onConfirm: (cx) => (isCoordKill ? onConfirmKillSwarm(swarm, cx) : onConfirmKillCard(card, cx)),
                onCancel: onCancelKill,
              });
            })()
          )
      );
  }

  if (card.column === "in_review") {
    return frame
      .p(11)
      .gap(7)
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .justify_between()
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .child(statusDot(p.review, 7))
              .child(div().text_size(10.5).font_semibold().text_color(colStyle.headerInk).child("In review"))
          )
          .when(Boolean(stamp.label), (el) =>
            el.child(div().text_size(10.5).text_color(p.dim).tooltip(stamp.full).child(stamp.label))
          )
      )
      .child(div().min_w(0).whitespace_normal().text_size(12.5).font_semibold().line_height("17px").text_color(p.fg).child(clip(card.title, 78)))
      .when(Boolean(card.summary), (el) =>
        el.child(div().min_w(0).whitespace_normal().text_size(11.5).line_height("16px").text_color(p.muted).child(clip(card.summary, 100)))
      )
      .child(
        h_flex()
          .pt(2)
          .gap(8)
          .items_center()
          .child(avatar(card.name, 22))
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .child(div().min_w(0).truncate().text_size(11.5).font_semibold().text_color(p.fg).child(card.name))
              .child(div().min_w(0).truncate().text_size(10.5).text_color(p.dim).child(subtitle))
          )
          .child(icon("chevron-right", 13, p.dim))
      );
  }

  // Done column card
  const showActions = card.kind === "swarm" && card.posts > 0;
  return frame
    .child(
      v_flex()
        .p(11)
        .gap(6)
        .child(div().min_w(0).whitespace_normal().text_size(12.5).font_semibold().line_height("17px").text_color(p.fg).child(clip(card.title, 78)))
        .when(Boolean(card.summary && card.summary !== card.title), (el) =>
          el.child(div().min_w(0).whitespace_normal().text_size(11.5).line_height("16px").text_color(p.muted).child(clip(card.summary, 105)))
        )
        .child(
          h_flex()
            .pt(3)
            .gap(8)
            .items_center()
            .child(avatar(card.name, 22))
            .child(
              v_flex()
                .flex_1()
                .min_w(0)
                .child(div().min_w(0).truncate().text_size(11.5).font_semibold().text_color(p.fg).child(card.name))
                .child(
                  div()
                    .min_w(0)
                    .truncate()
                    .text_size(10.5)
                    .text_color(p.dim)
                    .when(Boolean(stamp.full), (el) => el.tooltip(stamp.full))
                    .child(stamp.label || subtitle)
                )
            )
            .child(icon("chevron-right", 13, p.dim))
        )
    )
    .when(showActions, (el) =>
      el.child(
        h_flex()
          .px(11)
          .py(7)
          .gap(12)
          .items_center()
          .border_t(1)
          .border_color(p.border)
          .child(
            h_flex()
              .id(`sb-feed-link-${card.id}`)
              .gap(4)
              .items_center()
              .text_size(11)
              .font_medium()
              .text_color(p.muted)
              .hover((s) => s.text_color(p.fg))
              .cursor_pointer()
              .on_mouse_down("left", stopProp)
              .on_click((_e, cx) => {
                cx.stop_propagation();
                onFeed(card, cx);
              })
              .child(icon("chat", 11.5, p.dim))
              .child("Board")
          )
          .when(Boolean(card.conversationId), (row) =>
            row.child(
              h_flex()
                .id(`sb-resume-link-${card.id}`)
                .gap(4)
                .items_center()
                .text_size(11)
                .font_medium()
                .text_color(p.muted)
                .hover((s) => s.text_color(p.fg))
                .cursor_pointer()
                .on_mouse_down("left", stopProp)
                .on_click((_e, cx) => {
                  cx.stop_propagation();
                  onOpen(card, cx);
                })
                .child(icon("external", 11.5, p.dim))
                .child(card.herdrPane || card.herdrTerminal ? "Focus" : "Resume")
            )
          )
      )
    );
}

export function renderBoard({
  p,
  cards,
  swarms = [],
  selectedCardId,
  expandedColumns,
  doneRange = "today",
  doneClearedBefore = 0,
  narrow,
  now,
  confirmKill,
  killingKey,
  onSetDoneRange,
  onClearDone,
  onRestoreDone,
  onSelectCard,
  onOpenCard,
  onFeedCard,
  onToggleExpand,
  onArmKillCard,
  onConfirmKillCard,
  onArmKillSwarm,
  onConfirmKillSwarm,
  onCancelKill,
}) {
  const swarmMap = new Map(swarms.map((s) => [s.id, s]));
  const byCol = new Map(COLUMNS.map((c) => [c.id, []]));
  for (const card of cards) {
    const bucket = byCol.get(card.column) ?? byCol.get("ready");
    bucket.push(card);
  }
  const sortStamp = (c) =>
    c.column === "done"
      ? c.doneAt ?? c.lastPostTs ?? c.updatedAt ?? 0
      : c.updatedAt ?? c.startedAt ?? 0;
  for (const list of byCol.values()) {
    list.sort((a, b) => sortStamp(b) - sortStamp(a) || a.name.localeCompare(b.name));
  }

  const columns = COLUMNS.map((col) => {
    const style = p.columns[col.id];
    const rawItems = byCol.get(col.id) ?? [];
    const doneState =
      col.id === "done"
        ? filterDoneCards(rawItems, { range: doneRange, clearedBefore: doneClearedBefore, now })
        : null;
    const items = doneState ? doneState.visible : rawItems;
    const hiddenByDateCount = doneState ? doneState.hiddenByDateCount : 0;
    const clearedTotalCount = doneState ? doneState.clearedTotalCount : 0;
    const expanded = expandedColumns.has(col.id);
    const collapseAt =
      col.id === "ready" ? READY_COLLAPSE_LIMIT : col.id === "done" ? DONE_COLLAPSE_LIMIT : Infinity;
    const limit = !expanded ? collapseAt : items.length;
    const visible = items.slice(0, limit);
    const remaining = items.length - visible.length;
    const canCollapse = Number.isFinite(collapseAt) && expanded && items.length > collapseAt;
    const headerLabel = col.id === "done" && doneRange === "today" ? "Done today" : col.label;
    const emptyText =
      col.id === "done" && clearedTotalCount > 0 && hiddenByDateCount === 0
        ? "Done list cleared"
        : col.id === "done" && doneRange === "today" && hiddenByDateCount > 0
          ? "No cards done today"
          : "No cards";
    const headerPill = (id, label, tip, onClick) =>
      div()
        .id(id)
        .h(20)
        .px(6)
        .flex()
        .flex_none()
        .items_center()
        .rounded(5)
        .bg(alpha(style.headerInk, 0.12))
        .text_size(10.5)
        .font_medium()
        .text_color(style.headerInk)
        .cursor_pointer()
        .hover((s) => s.bg(alpha(style.headerInk, 0.22)))
        .tooltip(tip)
        .on_mouse_down("left", stopProp)
        .on_click((_e, cx) => {
          cx.stop_propagation();
          onClick(cx);
        })
        .child(label);

    return v_flex()
      .id(`sb-col-${col.id}`)
      .when(!narrow, (el) => el.flex_1().min_w(190))
      .when(narrow, (el) => el.w(240).flex_none())
      .h_full()
      .min_h(0)
      .gap(9)
      .child(
        h_flex()
          .h(32)
          .px(11)
          .gap(6)
          .flex_none()
          .items_center()
          .justify_between()
          .rounded(8)
          .bg(style.headerBg)
          .child(div().min_w(0).truncate().text_size(12.5).font_semibold().text_color(style.headerInk).child(headerLabel))
          .child(
            h_flex()
              .flex_none()
              .gap(5)
              .items_center()
              .when(col.id === "done", (row) =>
                row
                  .child(
                    headerPill(
                      "sb-done-range",
                      doneRange === "today" ? "All" : "Today",
                      doneRange === "today" ? "Show all completed cards" : "Show only cards completed today",
                      (cx) => onSetDoneRange(doneRange === "today" ? "all" : "today", cx)
                    )
                  )
                  .when(items.length > 0, (r) =>
                    r.child(
                      headerPill(
                        "sb-done-clear",
                        "Clear",
                        "Hide completed cards from this column (does not delete sessions)",
                        (cx) => onClearDone(items, cx)
                      )
                    )
                  )
                  .when(items.length === 0 && clearedTotalCount > 0, (r) =>
                    r.child(
                      headerPill(
                        "sb-done-restore",
                        "Restore",
                        "Restore cleared done cards",
                        (cx) => onRestoreDone(cx)
                      )
                    )
                  )
              )
              .child(div().text_size(12).font_semibold().text_color(style.headerInk).child(String(items.length)))
          )
      )
      .child(
        v_flex()
          .id(`sb-col-scroll-${col.id}`)
          .flex_1()
          .min_h(0)
          .overflow_y_scrollbar()
          .mode("hover")
          .pr(2)
          .pb(12)
          .gap(8)
          .when(items.length === 0, (el) =>
            el.child(div().px(6).py(8).text_size(12).text_color(p.dim).child(emptyText))
          )
          .children(
            visible.map((card) =>
              renderCard({
                card,
                swarm: card.swarmId ? swarmMap.get(card.swarmId) ?? null : null,
                p,
                selected: card.id === selectedCardId,
                now,
                confirmKill,
                killingKey,
                onSelect: onSelectCard,
                onOpen: onOpenCard,
                onFeed: onFeedCard,
                onArmKillCard,
                onConfirmKillCard,
                onArmKillSwarm,
                onConfirmKillSwarm,
                onCancelKill,
              })
            )
          )
          .when(remaining > 0 || canCollapse, (el) =>
            el.child(
              div()
                .id(`sb-more-${col.id}`)
                .px(8)
                .py(5)
                .rounded(7)
                .text_size(11.5)
                .font_medium()
                .text_color(p.muted)
                .hover((s) => s.bg(p.pillBg).text_color(p.fg))
                .cursor_pointer()
                .on_click((_e, cx) => onToggleExpand(col.id, cx))
                .child(remaining > 0 ? `Show ${remaining} more` : "Show less")
            )
          )
          .when(col.id === "done" && doneRange === "today" && hiddenByDateCount > 0, (el) =>
            el.child(
              div()
                .id("sb-done-show-older")
                .px(8)
                .py(5)
                .rounded(7)
                .text_size(11.5)
                .font_medium()
                .text_color(p.muted)
                .hover((s) => s.bg(p.pillBg).text_color(p.fg))
                .cursor_pointer()
                .on_click((_e, cx) => onSetDoneRange("all", cx))
                .child(`Show ${hiddenByDateCount} older`)
            )
          )
          .when(col.id === "done" && clearedTotalCount > 0, (el) =>
            el.child(
              div()
                .id("sb-done-restore-link")
                .px(8)
                .py(5)
                .rounded(7)
                .text_size(11.5)
                .font_medium()
                .text_color(p.muted)
                .hover((s) => s.bg(p.pillBg).text_color(p.fg))
                .cursor_pointer()
                .on_click((_e, cx) => onRestoreDone(cx))
                .child(`Restore ${clearedTotalCount} cleared`)
            )
          )
      );
  });

  return h_flex()
    .id("sb-board-columns")
    .size_full()
    .min_h(0)
    .gap(12)
    .items_start()
    .when(narrow, (el) => el.overflow_x_scroll())
    .children(columns);
}

export function renderDetailDrawer({
  p,
  card,
  swarm,
  messages,
  homeDir,
  copiedId,
  confirmKill,
  killingKey,
  now,
  onClose,
  onOpen,
  onSplit,
  onCopyId,
  onFeed,
  onArmKillCard,
  onConfirmKillCard,
  onArmKillSwarm,
  onConfirmKillSwarm,
  onCancelKill,
}) {
  const col = COLUMNS.find((c) => c.id === card.column) ?? COLUMNS[0];
  const colStyle = p.columns[col.id];
  const updatedFull = formatFullDateTime(card.updatedAt, now);
  const startedFull = formatFullDateTime(card.startedAt ?? card.briefTs, now);
  const memberPosts =
    card.kind === "swarm"
      ? messages
          .filter((m) => !m.control && m.swarmId === card.swarmId && m.agent === card.name)
          .slice(-8)
          .reverse()
      : [];

  const stat = (label, value) =>
    v_flex()
      .flex_1()
      .min_w(0)
      .px(8)
      .py(6)
      .rounded(7)
      .bg(p.pillBg)
      .gap(1)
      .child(div().text_size(10).text_color(p.dim).child(label))
      .child(div().text_size(12).font_semibold().text_color(p.fg).truncate().child(String(value)));

  return v_flex()
    .id("sb-detail")
    .w(370)
    .flex_none()
    .h_full()
    .min_h(0)
    .rounded(12)
    .bg(p.cardBg)
    .border_1()
    .border_color(p.border)
    .shadow_sm()
    .overflow_hidden()
    .child(
      h_flex()
        .flex_none()
        .px(14)
        .py(11)
        .gap(10)
        .items_center()
        .border_b(1)
        .border_color(p.border)
        .child(avatar(card.name, 30))
        .child(
          v_flex()
            .flex_1()
            .min_w(0)
            .gap(1)
            .child(div().min_w(0).truncate().text_size(13.5).font_semibold().text_color(p.fg).child(card.name))
            .child(div().min_w(0).truncate().text_size(11).text_color(p.dim).child(cardSubtitle(card)))
        )
        .child(
          div()
            .flex_none()
            .px(7)
            .h(20)
            .flex()
            .items_center()
            .rounded(99)
            .bg(colStyle.headerBg)
            .text_size(10.5)
            .font_semibold()
            .text_color(colStyle.headerInk)
            .child(col.label)
        )
        .child(
          div()
            .id("sb-detail-close")
            .size(24)
            .flex_none()
            .flex()
            .items_center()
            .justify_center()
            .rounded(6)
            .cursor_pointer()
            .hover((s) => s.bg(p.cardHover))
            .on_click((_e, cx) => onClose(cx))
            .child(icon("close", 13, p.muted))
        )
    )
    .child(
      v_flex()
        .id("sb-detail-body")
        .flex_1()
        .min_h(0)
        .overflow_y_scrollbar()
        .mode("hover")
        .p(14)
        .gap(12)
        .child(div().whitespace_normal().text_size(13.5).font_semibold().line_height("19px").text_color(p.fg).child(card.title))
        .when(Boolean(card.attentionReason), (el) =>
          el.child(
            h_flex()
              .p(10)
              .gap(8)
              .items_start()
              .rounded(8)
              .bg(alpha(p.blocked, 0.12))
              .border_1()
              .border_color(alpha(p.blocked, 0.3))
              .child(icon("alert", 14, p.blocked))
              .child(
                v_flex()
                  .flex_1()
                  .min_w(0)
                  .gap(2)
                  .child(
                    div()
                      .text_size(11.5)
                      .font_semibold()
                      .text_color(p.columns.needs_attention.headerInk)
                      .child(ATTENTION_LABELS[card.attentionKind] || "Needs attention")
                  )
                  .child(div().whitespace_normal().text_size(11.5).text_color(p.fg).child(card.attentionReason))
              )
          )
        )
        .child(
          h_flex()
            .gap(6)
            .flex_wrap()
            .child(
              h_flex()
                .id("sb-detail-open")
                .h(28)
                .px(10)
                .gap(5)
                .items_center()
                .rounded(7)
                .bg(p.solidBg)
                .text_color(p.solidFg)
                .text_size(11.5)
                .font_medium()
                .cursor_pointer()
                .on_click((_e, cx) => onOpen(card, cx))
                .child(icon("external", 12, p.solidFg))
                .child(card.herdrPane || card.herdrTerminal ? "Open in Herdr" : "Resume in tab")
            )
            .when(Boolean(card.conversationId), (el) =>
              el.child(
                h_flex()
                  .id("sb-detail-split")
                  .h(28)
                  .px(9)
                  .gap(5)
                  .items_center()
                  .rounded(7)
                  .bg(p.pillBg)
                  .border_1()
                  .border_color(p.border)
                  .text_color(p.fg)
                  .text_size(11.5)
                  .font_medium()
                  .cursor_pointer()
                  .hover((s) => s.bg(p.cardHover))
                  .on_click((_e, cx) => onSplit(card, cx))
                  .child(icon("split", 12, p.muted))
                  .child("Split")
              )
            )
            .when(Boolean(card.conversationId), (el) =>
              el.child(
                h_flex()
                  .id("sb-detail-copy")
                  .h(28)
                  .px(9)
                  .gap(5)
                  .items_center()
                  .rounded(7)
                  .bg(p.pillBg)
                  .border_1()
                  .border_color(p.border)
                  .text_color(p.fg)
                  .text_size(11.5)
                  .font_medium()
                  .cursor_pointer()
                  .hover((s) => s.bg(p.cardHover))
                  .on_click((_e, cx) => onCopyId(card, cx))
                  .child(icon(copiedId === card.id ? "check" : "copy", 12, copiedId === card.id ? p.done : p.muted))
                  .child(copiedId === card.id ? "Copied" : "Copy ID")
              )
            )
            .when(card.kind === "swarm" && card.posts > 0, (el) =>
              el.child(
                h_flex()
                  .id("sb-detail-feed")
                  .h(28)
                  .px(9)
                  .gap(5)
                  .items_center()
                  .rounded(7)
                  .bg(p.pillBg)
                  .border_1()
                  .border_color(p.border)
                  .text_color(p.fg)
                  .text_size(11.5)
                  .font_medium()
                  .cursor_pointer()
                  .hover((s) => s.bg(p.cardHover))
                  .on_click((_e, cx) => onFeed(card, cx))
                  .child(icon("chat", 12, p.muted))
                  .child("Feed")
              )
            )
            .when(!(card.role === "coordinator" && swarm) && Boolean(card.conversationId || card.herdrTerminal), (el) =>
              el.child(
                renderKillControl({
                  id: `sb-detail-kill-${card.id}`,
                  killKey: `card:${card.id}`,
                  label: "Kill",
                  confirmLabel: "Confirm kill",
                  height: 28,
                  p,
                  confirmKill,
                  killingKey,
                  onArm: (cx) => onArmKillCard(card, cx),
                  onConfirm: (cx) => onConfirmKillCard(card, cx),
                  onCancel: onCancelKill,
                })
              )
            )
            .when(Boolean(card.kind === "swarm" && swarm), (el) =>
              el.child(
                renderKillControl({
                  id: `sb-detail-kill-swarm-${swarm.id}`,
                  killKey: `swarm:${swarm.id}`,
                  label: `Kill swarm (${swarm.memberCount})`,
                  confirmLabel: `Confirm kill ${swarm.memberCount}?`,
                  height: 28,
                  p,
                  confirmKill,
                  killingKey,
                  onArm: (cx) => onArmKillSwarm(swarm, cx),
                  onConfirm: (cx) => onConfirmKillSwarm(swarm, cx),
                  onCancel: onCancelKill,
                })
              )
            )
        )
        .child(
          h_flex()
            .gap(6)
            .child(stat("Steps", card.steps))
            .child(stat("Posts", card.posts))
            .child(stat("Unread", card.unread))
            .child(stat("Turnaround", formatDuration(card.turnaroundMs)))
        )
        .child(
          v_flex()
            .gap(4)
            .when(Boolean(updatedFull), (el) =>
              el.child(div().text_size(11).text_color(p.dim).child(`Updated: ${updatedFull}`))
            )
            .when(Boolean(startedFull), (el) =>
              el.child(div().text_size(11).text_color(p.dim).child(`Started: ${startedFull}`))
            )
            .when(Boolean(card.swarmTitle), (el) =>
              el.child(div().text_size(11).text_color(p.dim).child(`Swarm: ${card.swarmTitle}`))
            )
            .when(Boolean(card.workspace), (el) =>
              el.child(div().text_size(11).text_color(p.dim).truncate().child(`Folder: ${shortPath(card.workspace, homeDir)}`))
            )
            .when(Boolean(card.herdrTerminal), (el) =>
              el.child(
                div()
                  .text_size(11)
                  .text_color(p.done)
                  .child(`Live terminal: ${card.herdrTerminal}${card.herdrSpace ? ` (${card.herdrSpace})` : ""}${card.herdrMatch === "cwd" ? " · folder match" : ""}`)
              )
            )
            .when(Boolean(card.activity), (el) =>
              el.child(
                div()
                  .text_size(11)
                  .text_color(p.muted)
                  .whitespace_normal()
                  .child(`${card.status === "working" ? "Activity" : "Last activity"}: ${card.activity}`)
              )
            )
        )
        .when(Boolean(card.brief), (el) =>
          el.child(
            v_flex()
              .pt(8)
              .gap(5)
              .border_t(1)
              .border_color(p.border)
              .child(div().text_size(11).font_semibold().text_color(p.dim).child("Brief / Prompt"))
              .child(
                div()
                  .text_size(12)
                  .text_color(p.fg)
                  .whitespace_normal()
                  .child(TextView.markdown(`sb-brief-${card.id}`, truncateMultiline(card.brief, 2400)).raw_html(false).selectable(true))
              )
          )
        )
        .when(memberPosts.length > 0, (el) =>
          el.child(
            v_flex()
              .pt(8)
              .gap(7)
              .border_t(1)
              .border_color(p.border)
              .child(div().text_size(11).font_semibold().text_color(p.dim).child(`Recent board posts (${memberPosts.length})`))
              .children(
                memberPosts.map((m) =>
                  v_flex()
                    .id(`sb-detail-post-${m.id}`)
                    .p(8)
                    .gap(4)
                    .rounded(7)
                    .bg(p.pillBg)
                    .child(
                      h_flex()
                        .justify_between()
                        .items_center()
                        .child(div().text_size(10.5).font_semibold().text_color(p.muted).child(`#${m.seq}`))
                        .child(div().text_size(10.5).text_color(p.dim).child(formatClock(m.ts, now)))
                    )
                    .child(div().text_size(11.5).text_color(p.fg).whitespace_normal().child(clip(m.text, 420)))
                )
              )
          )
        )
    );
}

export function renderFeed({
  p,
  messages,
  searchInput,
  searchValue,
  memberFilter,
  members,
  showAllMessages,
  expandedMessages,
  now,
  onSetMember,
  onClearFilters,
  onToggleShowAll,
  onToggleExpandMsg,
}) {
  const q = searchValue.trim().toLowerCase();
  const nonControl = messages.filter((m) => !m.control);
  const filtered = nonControl.filter((m) => {
    if (memberFilter && m.agent !== memberFilter) return false;
    if (q && !`${m.agent} ${m.text} #${m.seq}`.toLowerCase().includes(q)) return false;
    return true;
  });
  const total = filtered.length;
  const start = showAllMessages ? 0 : Math.max(0, total - FEED_PAGE_SIZE);
  const shown = filtered.slice(start);
  const hasFilters = Boolean(memberFilter || q);
  const chipMembers = members.slice(0, 10);
  if (memberFilter && !chipMembers.includes(memberFilter) && members.includes(memberFilter)) {
    chipMembers.push(memberFilter);
  }
  const showSwarmLabel = new Set(shown.map((m) => m.swarmId).filter(Boolean)).size > 1;

  return v_flex()
    .id("sb-feed")
    .size_full()
    .min_h(0)
    .gap(10)
    .child(
      h_flex()
        .flex_none()
        .p(10)
        .gap(8)
        .flex_wrap()
        .items_center()
        .rounded(10)
        .bg(p.cardBg)
        .border_1()
        .border_color(p.border)
        .child(
          h_flex()
            .id("sb-feed-search")
            .w(240)
            .h(28)
            .px(8)
            .gap(6)
            .items_center()
            .rounded(7)
            .bg(p.pillBg)
            .border_1()
            .border_color(p.border)
            .on_click(() => searchInput.focus())
            .child(icon("search", 12, p.dim))
            .child(div().flex_1().min_w(0).child(Input.new(searchInput).w_full().text_size(12).text_color(p.fg)))
        )
        .children(
          chipMembers.map((name) => {
            const active = memberFilter === name;
            return div()
              .id(`sb-feed-chip-${name}`)
              .h(24)
              .px(8)
              .flex()
              .items_center()
              .rounded(99)
              .cursor_pointer()
              .text_size(11.5)
              .font_medium()
              .when(active, (el) => el.bg(p.solidBg).text_color(p.solidFg))
              .when(!active, (el) => el.bg(p.pillBg).text_color(p.muted).hover((s) => s.text_color(p.fg)))
              .on_click((_e, cx) => onSetMember(active ? null : name, cx))
              .child(name);
          })
        )
        .when(hasFilters, (el) =>
          el.child(
            div()
              .id("sb-feed-clear")
              .px(8)
              .h(24)
              .flex()
              .items_center()
              .rounded(6)
              .cursor_pointer()
              .text_size(11.5)
              .text_color(p.accent)
              .hover((s) => s.bg(p.pillBg))
              .on_click((_e, cx) => onClearFilters(cx))
              .child("Clear filters")
          )
        )
        .child(div().flex_1())
        .child(div().text_size(11.5).text_color(p.dim).child(`${total} post${total === 1 ? "" : "s"}`))
    )
    .child(
      v_flex()
        .id("sb-feed-list")
        .flex_1()
        .min_h(0)
        .overflow_y_scrollbar()
        .mode("hover")
        .gap(8)
        .pb(12)
        .when(start > 0, (el) =>
          el.child(
            div()
              .id("sb-feed-earlier")
              .px(10)
              .py(6)
              .rounded(8)
              .bg(p.pillBg)
              .text_size(11.5)
              .font_medium()
              .text_color(p.muted)
              .cursor_pointer()
              .hover((s) => s.text_color(p.fg))
              .on_click((_e, cx) => onToggleShowAll(cx))
              .child(`Show ${start} earlier post${start === 1 ? "" : "s"}`)
          )
        )
        .when(shown.length === 0, (el) =>
          el.child(
            div()
              .p(20)
              .rounded(10)
              .bg(p.cardBg)
              .border_1()
              .border_color(p.border)
              .text_size(12.5)
              .text_color(p.dim)
              .child("No board posts match the current filter.")
          )
        )
        .children(
          shown.map((m) => {
            const isLong = m.text.length > FEED_PREVIEW_CHARS;
            const expanded = expandedMessages.has(m.id);
            return v_flex()
              .id(`sb-msg-${m.id}`)
              .p(12)
              .gap(6)
              .rounded(10)
              .bg(p.cardBg)
              .border_1()
              .border_color(p.border)
              .child(
                h_flex()
                  .gap(8)
                  .items_center()
                  .child(avatar(m.agent, 22))
                  .child(div().text_size(12.5).font_semibold().text_color(p.fg).child(m.agent))
                  .when(m.all || m.mentions.length > 0, (el) =>
                    el.child(
                      div()
                        .text_size(11)
                        .text_color(p.dim)
                        .truncate()
                        .child(`-> ${m.all ? "@all" : m.mentions.map((n) => `@${n}`).join(" ")}`)
                    )
                  )
                  .child(div().flex_1())
                  .when(showSwarmLabel && Boolean(m.swarmTitle), (el) =>
                    el.child(
                      div()
                        .max_w(160)
                        .truncate()
                        .px(5)
                        .h(18)
                        .flex()
                        .items_center()
                        .rounded(4)
                        .bg(p.pillBg)
                        .text_size(10)
                        .text_color(p.dim)
                        .child(clip(m.swarmTitle, 28))
                    )
                  )
                  .child(
                    div()
                      .px(5)
                      .h(18)
                      .flex()
                      .items_center()
                      .rounded(4)
                      .bg(p.pillBg)
                      .text_size(10.5)
                      .text_color(p.dim)
                      .child(`#${m.seq}`)
                  )
                  .child(div().text_size(11).text_color(p.dim).child(formatClock(m.ts, now)))
              )
              .child(
                expanded
                  ? div()
                      .text_size(12.5)
                      .text_color(p.fg)
                      .whitespace_normal()
                      .child(TextView.markdown(`sb-msg-md-${m.id}`, m.text).raw_html(false).selectable(true))
                  : div()
                      .text_size(12.5)
                      .line_height("18px")
                      .text_color(p.fg)
                      .whitespace_normal()
                      .child(clip(m.text, FEED_PREVIEW_CHARS))
              )
              .when(isLong, (el) =>
                el.child(
                  div()
                    .id(`sb-msg-toggle-${m.id}`)
                    .text_size(11.5)
                    .font_medium()
                    .text_color(p.accent)
                    .cursor_pointer()
                    .hover((s) => s.text_color(p.fg))
                    .on_click((_e, cx) => onToggleExpandMsg(m.id, cx))
                    .child(expanded ? "Collapse" : "Show full post")
                )
              );
          })
        )
    );
}

export function renderCrew({
  p,
  cards,
  swarms = [],
  showKilled,
  confirmKill,
  killingKey,
  now,
  onToggleShowKilled,
  onSelectCard,
  onOpenCard,
  onFeedCard,
  onArmKillCard,
  onConfirmKillCard,
  onArmKillSwarm,
  onConfirmKillSwarm,
  onCancelKill,
}) {
  const swarmMap = new Map(swarms.map((s) => [s.id, s]));
  const killedCount = cards.filter((c) => c.killed).length;
  const visible = cards
    .filter((c) => showKilled || !c.killed)
    .slice()
    .sort((a, b) => {
      const rank = (c) => {
        if (c.column === "needs_attention") return 0;
        if (c.column === "in_review") return 1;
        if (c.column === "in_progress") return 2;
        if (c.column === "ready") return 3;
        if (!c.killed) return 4;
        return 5;
      };
      return rank(a) - rank(b) || (a.role === "coordinator" ? -1 : b.role === "coordinator" ? 1 : 0) || a.name.localeCompare(b.name);
    });

  return v_flex()
    .id("sb-crew")
    .size_full()
    .min_h(0)
    .gap(10)
    .child(
      h_flex()
        .flex_none()
        .px(12)
        .py(8)
        .justify_between()
        .items_center()
        .rounded(10)
        .bg(p.cardBg)
        .border_1()
        .border_color(p.border)
        .child(div().text_size(12.5).font_semibold().text_color(p.fg).child(`${visible.length} shown · ${cards.length} total`))
        .when(killedCount > 0, (el) =>
          el.child(
            div()
              .id("sb-crew-killed-toggle")
              .px(9)
              .h(24)
              .flex()
              .items_center()
              .rounded(7)
              .cursor_pointer()
              .text_size(11.5)
              .font_medium()
              .bg(showKilled ? p.solidBg : p.pillBg)
              .text_color(showKilled ? p.solidFg : p.muted)
              .on_click((_e, cx) => onToggleShowKilled(cx))
              .child(showKilled ? `Hide killed (${killedCount})` : `Show killed (${killedCount})`)
          )
        )
    )
    .child(
      v_flex()
        .id("sb-crew-list")
        .flex_1()
        .min_h(0)
        .overflow_y_scrollbar()
        .mode("hover")
        .gap(7)
        .pb(12)
        .children(
          visible.map((c) => {
            const col = COLUMNS.find((x) => x.id === c.column) ?? COLUMNS[0];
            const style = p.columns[col.id];
            const stamp = formatCardTime(c.updatedAt, now);
            const fullStamp = formatFullDateTime(c.updatedAt, now);
            const dot = c.killed ? p.dim : c.column === "needs_attention" ? p.blocked : c.column === "in_progress" ? p.working : c.column === "in_review" ? p.review : p.done;
            return h_flex()
              .id(`sb-crew-${c.id}`)
              .p(11)
              .gap(10)
              .items_center()
              .rounded(10)
              .bg(p.cardBg)
              .border_1()
              .border_color(p.border)
              .cursor_pointer()
              .hover((s) => s.bg(p.cardHover))
              .when(c.killed, (el) => el.opacity(0.65))
              .on_click((_e, cx) => onSelectCard(c.id, cx))
              .child(statusDot(dot, 8))
              .child(avatar(c.name, 28))
              .child(
                v_flex()
                  .flex_1()
                  .min_w(0)
                  .gap(2)
                  .child(
                    h_flex()
                      .gap(6)
                      .items_center()
                      .child(div().text_size(12.5).font_semibold().text_color(p.fg).truncate().child(c.name))
                      .child(
                        div()
                          .px(5)
                          .h(17)
                          .flex()
                          .items_center()
                          .rounded(4)
                          .bg(style.headerBg)
                          .text_size(10)
                          .font_semibold()
                          .text_color(style.headerInk)
                          .child(c.killed ? "killed" : col.label)
                      )
                      .when(Boolean(c.role && c.role !== "worker"), (el) =>
                        el.child(
                          div()
                            .px(5)
                            .h(17)
                            .flex()
                            .items_center()
                            .rounded(4)
                            .bg(p.pillBg)
                            .text_size(10)
                            .text_color(p.dim)
                            .child(c.role)
                        )
                      )
                  )
                  .child(
                    div()
                      .min_w(0)
                      .truncate()
                      .text_size(11.5)
                      .text_color(p.muted)
                      .child(c.activity || c.attentionReason || c.summary)
                  )
              )
              .child(
                v_flex()
                  .flex_none()
                  .items_end()
                  .gap(2)
                  .when(Boolean(fullStamp), (el) => el.tooltip(fullStamp))
                  .child(
                    div()
                      .text_size(11)
                      .text_color(p.dim)
                      .child(stamp ? `${shortModel(c.model) || c.kind} · ${stamp}` : shortModel(c.model) || c.kind)
                  )
                  .child(div().text_size(10.5).text_color(p.dim).child(`${c.steps} steps · ${c.posts} posts${c.unread ? ` · ${c.unread} unread` : ""}`))
              )
              .when(c.kind === "swarm" && c.posts > 0, (el) =>
                el.child(
                  div()
                    .id(`sb-crew-feed-${c.id}`)
                    .px(8)
                    .h(26)
                    .flex()
                    .items_center()
                    .rounded(7)
                    .bg(p.pillBg)
                    .text_size(11)
                    .font_medium()
                    .text_color(p.muted)
                    .hover((s) => s.text_color(p.fg))
                    .cursor_pointer()
                    .on_mouse_down("left", stopProp)
                    .on_click((_e, cx) => {
                      cx.stop_propagation();
                      onFeedCard(c, cx);
                    })
                    .child("Feed")
                )
              )
              .child(
                div()
                  .id(`sb-crew-open-${c.id}`)
                  .px(8)
                  .h(26)
                  .flex()
                  .items_center()
                  .rounded(7)
                  .bg(p.pillBg)
                  .border_1()
                  .border_color(p.border)
                  .text_size(11)
                  .font_medium()
                  .text_color(p.fg)
                  .hover((s) => s.bg(p.cardHover))
                  .cursor_pointer()
                  .on_mouse_down("left", stopProp)
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    onOpenCard(c, cx);
                  })
                  .child(c.herdrPane || c.herdrTerminal ? "Focus" : "Open")
              )
              .when(!c.killed && Boolean(c.conversationId || c.herdrTerminal), (el) =>
                el.child(
                  (() => {
                    const swarm = c.swarmId ? swarmMap.get(c.swarmId) ?? null : null;
                    const isCoordKill = c.role === "coordinator" && Boolean(swarm);
                    return renderKillControl({
                      id: isCoordKill ? `sb-crew-kill-swarm-${swarm.id}` : `sb-crew-kill-${c.id}`,
                      killKey: isCoordKill ? `swarm:${swarm.id}` : `card:${c.id}`,
                      label: isCoordKill ? "Kill swarm" : "Kill",
                      confirmLabel: isCoordKill ? `Confirm kill ${swarm.memberCount}?` : "Confirm",
                      height: 26,
                      p,
                      confirmKill,
                      killingKey,
                      onArm: (cx) => (isCoordKill ? onArmKillSwarm(swarm, cx) : onArmKillCard(c, cx)),
                      onConfirm: (cx) => (isCoordKill ? onConfirmKillSwarm(swarm, cx) : onConfirmKillCard(c, cx)),
                      onCancel: onCancelKill,
                    });
                  })()
                )
              );
          })
        )
    );
}
