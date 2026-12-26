// Theme palette derivation for Swarm Board, working cleanly in both light and dark Herdr themes.

const AVATAR_PALETTE = [
  { bg: "#2563eb", fg: "#ffffff" },
  { bg: "#7c3aed", fg: "#ffffff" },
  { bg: "#db2777", fg: "#ffffff" },
  { bg: "#059669", fg: "#ffffff" },
  { bg: "#d97706", fg: "#ffffff" },
  { bg: "#0891b2", fg: "#ffffff" },
  { bg: "#dc2626", fg: "#ffffff" },
  { bg: "#4f46e5", fg: "#ffffff" },
];

function isHex(c) {
  return typeof c === "string" && /^#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?$/.test(c);
}

function rgb(hex) {
  const clean = isHex(hex) ? hex.slice(1, 7) : "808080";
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

export function mix(hexA, hexB, weight) {
  const a = rgb(hexA);
  const b = rgb(hexB);
  const w = Math.max(0, Math.min(1, weight));
  return (
    "#" +
    a
      .map((v, i) => Math.round(v + (b[i] - v) * w).toString(16).padStart(2, "0"))
      .join("")
  );
}

export function alpha(hex, a) {
  const base = isHex(hex) ? hex.slice(0, 7) : "#808080";
  const byte = Math.round(Math.max(0, Math.min(1, a)) * 255)
    .toString(16)
    .padStart(2, "0");
  return base + byte;
}

export function isLightHex(hex) {
  const [r, g, b] = rgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.45;
}

export function avatarColor(name) {
  const s = String(name ?? "agent");
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return AVATAR_PALETTE[(h >>> 0) % AVATAR_PALETTE.length];
}

export function avatarInitials(name) {
  const clean = String(name ?? "?")
    .replace(/[^a-zA-Z0-9\s_-]/g, "")
    .trim();
  if (!clean) return "?";
  const parts = clean.split(/[\s_-]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return clean.slice(0, 2).toUpperCase();
}

let cachedPaletteKey = null;
let cachedPaletteVal = null;

export function boardPalette(t, darkHint) {
  const key = [
    t.background,
    t.canvas,
    t.surface,
    t.chrome,
    t.border,
    t.foreground,
    t.muted,
    t.dim,
    t.accent,
    t.raised,
    t.hover,
    t.blocked,
    t.ansi1,
    t.ansi2,
    t.ansi3,
    t.ansi4,
    t.solid,
    t.solid_foreground,
    t.popover,
    darkHint,
  ].join("|");
  if (key === cachedPaletteKey && cachedPaletteVal) return cachedPaletteVal;

  const dark = typeof darkHint === "boolean" ? darkHint : !isLightHex(t.background || "#18181b");
  const canvasBg = dark ? mix(t.chrome || t.background, t.canvas || t.background, 0.5) : mix(t.canvas || "#f4f3ee", "#f5f4ef", 0.35);
  const cardBg = dark ? mix(t.surface || t.background, t.raised || t.background, 0.25) : "#ffffff";
  const barBg = dark ? mix(t.chrome || t.background, t.surface || t.background, 0.35) : mix("#faf9f5", t.background || "#ffffff", 0.4);
  const border = t.border || (dark ? "#2f3136" : "#e3e1d8");
  const softBorder = dark ? alpha(t.foreground || "#ffffff", 0.08) : mix(border, "#000000", 0.04);

  const readyInk = dark ? t.foreground : mix(t.foreground || "#1f2937", t.muted || "#4b5563", 0.35);
  // Use standard ANSI semantic hues so In progress stays blue, Needs attention red,
  // In review amber, and Done green even on themes where t.working/t.done swap roles.
  const workingBase = t.ansi4 || "#3b82f6";
  const blockedBase = t.ansi1 || t.blocked || "#dc2626";
  const reviewBase = t.ansi3 || "#d97706";
  const doneBase = t.ansi2 || "#16a34a";

  const columns = {
    ready: {
      headerBg: dark ? alpha(t.foreground || "#ffffff", 0.09) : mix(border, "#eceae2", 0.55),
      headerInk: readyInk,
      dot: t.dim || "#9ca3af",
      accent: t.muted || "#6b7280",
      buttonBg: dark ? alpha(t.foreground || "#ffffff", 0.08) : "#f3f2ec",
      buttonInk: t.foreground,
    },
    in_progress: {
      headerBg: dark ? alpha(workingBase, 0.22) : mix(workingBase, "#ffffff", 0.8),
      headerInk: dark ? mix(workingBase, "#ffffff", 0.38) : mix(workingBase, "#0b2a57", 0.38),
      dot: workingBase,
      accent: workingBase,
      buttonBg: dark ? alpha(workingBase, 0.16) : mix(workingBase, "#ffffff", 0.88),
      buttonInk: dark ? mix(workingBase, "#ffffff", 0.35) : mix(workingBase, "#0b2a57", 0.35),
    },
    needs_attention: {
      headerBg: dark ? alpha(blockedBase, 0.22) : mix(blockedBase, "#ffffff", 0.82),
      headerInk: dark ? mix(blockedBase, "#ffffff", 0.38) : mix(blockedBase, "#6b1111", 0.35),
      dot: blockedBase,
      accent: blockedBase,
      buttonBg: dark ? alpha(doneBase, 0.16) : mix(doneBase, "#ffffff", 0.86),
      buttonInk: dark ? mix(doneBase, "#ffffff", 0.32) : mix(doneBase, "#14532d", 0.42),
    },
    in_review: {
      headerBg: dark ? alpha(reviewBase, 0.22) : mix(reviewBase, "#ffffff", 0.78),
      headerInk: dark ? mix(reviewBase, "#ffffff", 0.35) : mix(reviewBase, "#6b3800", 0.42),
      dot: reviewBase,
      accent: reviewBase,
      buttonBg: dark ? alpha(reviewBase, 0.16) : mix(reviewBase, "#ffffff", 0.88),
      buttonInk: dark ? mix(reviewBase, "#ffffff", 0.35) : mix(reviewBase, "#6b3800", 0.42),
    },
    done: {
      headerBg: dark ? alpha(doneBase, 0.22) : mix(doneBase, "#ffffff", 0.82),
      headerInk: dark ? mix(doneBase, "#ffffff", 0.35) : mix(doneBase, "#14532d", 0.42),
      dot: doneBase,
      accent: doneBase,
      buttonBg: dark ? alpha(doneBase, 0.14) : mix(doneBase, "#ffffff", 0.9),
      buttonInk: dark ? mix(doneBase, "#ffffff", 0.35) : mix(doneBase, "#14532d", 0.42),
    },
  };

  const palette = {
    dark,
    canvasBg,
    cardBg,
    cardHover: dark ? mix(cardBg, t.hover || "#374151", 0.65) : mix(cardBg, "#f4f3ee", 0.55),
    barBg,
    border,
    softBorder,
    fg: t.foreground,
    muted: t.muted,
    dim: t.dim,
    accent: t.accent || workingBase,
    solidBg: t.solid || (dark ? "#f4f4f5" : "#18181b"),
    solidFg: t.solid_foreground || (dark ? "#18181b" : "#ffffff"),
    pillBg: dark ? alpha(t.foreground || "#ffffff", 0.08) : "#efeee8",
    popoverBg: t.popover || cardBg,
    working: workingBase,
    blocked: blockedBase,
    review: reviewBase,
    done: doneBase,
    progressStart: doneBase,
    progressEnd: reviewBase,
    columns,
  };
  cachedPaletteKey = key;
  cachedPaletteVal = palette;
  return palette;
}
