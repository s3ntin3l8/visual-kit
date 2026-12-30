import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";
import { MARKER, guardReplace } from "./output.mjs";
import { variants } from "./profiles.mjs";
import * as provenance from "./provenance.mjs";
import { ELEMENTS_FILE, ariaFile, changedElement, textDiff } from "./shotfacts.mjs";

export const DEFAULT_THRESHOLD = 0.1;
export const DEFAULT_MAX_DIFF_PIXELS = 20;

const pngs = (dir) => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".png")).sort() : []);
const readMetrics = (dir) => (existsSync(path.join(dir, "metrics.json")) ? JSON.parse(readFileSync(path.join(dir, "metrics.json"), "utf8")) : {});
/** A capture's elements.json; a render without one (an older visual-kit, committed baselines) or a broken one has none. */
function readElements(dir) {
  try {
    return existsSync(path.join(dir, ELEMENTS_FILE)) ? JSON.parse(readFileSync(path.join(dir, ELEMENTS_FILE), "utf8")) : {};
  } catch {
    return {};
  }
}
/** A shot's accessibility snapshot, or null when the render did not record one. */
const readAria = (dir, file) => (existsSync(path.join(dir, ariaFile(file))) ? readFileSync(path.join(dir, ariaFile(file)), "utf8") : null);

/** Pads a PNG with transparent pixels to width × height so two different-sized shots can be compared. */
function pad(png, width, height) {
  if (png.width === width && png.height === height) return png;
  const out = new PNG({ width, height });
  PNG.bitblt(png, out, 0, 0, png.width, png.height, 0, 0);
  return out;
}

/** Compares two shots; returns the diff pixel count and, when different, the diff image. */
export function diffPngs(baseBuf, headBuf, { threshold = DEFAULT_THRESHOLD } = {}) {
  const base = PNG.sync.read(baseBuf);
  const head = PNG.sync.read(headBuf);
  const width = Math.max(base.width, head.width);
  const height = Math.max(base.height, head.height);
  const a = pad(base, width, height);
  const b = pad(head, width, height);
  const diff = new PNG({ width, height });
  const pixels = pixelmatch(a.data, b.data, diff.data, width, height, { threshold, includeAA: false });
  return {
    pixels,
    resized: base.width !== head.width || base.height !== head.height,
    size: { base: [base.width, base.height], head: [head.width, head.height] },
    region: pixels ? diffRegion(diff) : null,
    diff: pixels ? PNG.sync.write(diff) : null,
    image: pixels ? diff : null,
  };
}

/**
 * The bounding box of the pixels pixelmatch marked as different (its diff colour, pure red; unchanged pixels are
 * drawn grey and anti-aliasing yellow), as { x, y, width, height, share } where share is the box's part of the shot.
 */
export function diffRegion(diff) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -1;
  let maxY = -1;
  const { width, height, data } = diff;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      if (data[i] === 255 && data[i + 1] === 0 && data[i + 2] === 0) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null;
  const w = maxX - minX + 1;
  const h = maxY - minY + 1;
  return { x: minX, y: minY, width: w, height: h, share: Math.round((w * h * 1000) / (width * height)) / 10 };
}

/**
 * Page text (a console message, an element's accessible name) for summary.md: a code span, where no markdown, HTML or
 * mention renders. A backtick in it would end the span, so it becomes a quote; the table escapes `|` (cellText).
 */
const codeSpan = (t) => `\`${String(t).replace(/\s+/g, " ").replaceAll("`", "'")}\``;

/** What got worse (or better) between two metrics entries of the same shot. */
function metricDelta(base = {}, head = {}) {
  const out = [];
  if ((head.status ?? 200) >= 400 && !((base.status ?? 200) >= 400)) out.push(`HTTP ${head.status} (the base answered ${base.status ?? "n/a"})`);
  const axeOf = (m) => new Map((m.axe ?? []).map((v) => [v.id, v]));
  const baseAxe = axeOf(base);
  for (const [id, v] of axeOf(head)) {
    const before = baseAxe.get(id)?.nodes ?? 0;
    if (v.nodes > before) out.push(`axe \`${id}\` (${v.impact}): ${before} → ${v.nodes} nodes`);
  }
  const headAxe = axeOf(head);
  for (const [id, v] of baseAxe) {
    if (!headAxe.has(id)) out.push(`axe \`${id}\` fixed (${v.nodes} nodes)`);
  }
  const baseConsole = new Set(base.console ?? []);
  for (const line of head.console ?? []) if (!baseConsole.has(line)) out.push(`new console error: ${codeSpan(line.slice(0, 160))}`);
  if (head.overflow && !base.overflow) out.push("horizontal overflow introduced");
  if (!head.overflow && base.overflow) out.push("horizontal overflow fixed");
  if ((head.offscreen ?? 0) > (base.offscreen ?? 0)) {
    out.push(`controls past the viewport edge: ${base.offscreen ?? 0} → ${head.offscreen} (${(head.offscreenSample ?? []).map(codeSpan).join(", ")})`);
  }
  if ((head.offscreen ?? 0) < (base.offscreen ?? 0)) out.push(`controls past the viewport edge fixed: ${base.offscreen} → ${head.offscreen ?? 0} (was ${(base.offscreenSample ?? []).map(codeSpan).join(", ")})`);
  if ((head.unnamed ?? 0) > (base.unnamed ?? 0)) out.push(`unnamed controls: ${base.unnamed ?? 0} → ${head.unnamed}`);
  return out;
}

/**
 * What `--fail-on-health` counts: a console error the base did not have, or an axe rule of impact serious or
 * critical with more nodes than before (so a fixed rule never counts). Pixels and the other findings do not.
 */
function gateFindings(base = {}, head = {}) {
  const out = [];
  const before = new Map((base.axe ?? []).map((v) => [v.id, v.nodes]));
  for (const v of head.axe ?? []) {
    if ((v.impact === "serious" || v.impact === "critical") && v.nodes > (before.get(v.id) ?? 0)) out.push({ kind: "axe", text: `axe \`${v.id}\` (${v.impact}): ${before.get(v.id) ?? 0} → ${v.nodes} nodes` });
  }
  const seen = new Set(base.console ?? []);
  for (const line of head.console ?? []) if (!seen.has(line)) out.push({ kind: "console", text: `new console error: ${codeSpan(line.slice(0, 160))}` });
  return out;
}

/** What a shot shows on its own, for a run without a base: the same facts, without any "new" or "before". */
function ownFindings(head = {}) {
  const out = [];
  if ((head.status ?? 200) >= 400) out.push(`HTTP ${head.status}`);
  for (const v of head.axe ?? []) out.push(`axe \`${v.id}\` (${v.impact}): ${v.nodes} nodes`);
  for (const line of head.console ?? []) out.push(`console error: ${codeSpan(line.slice(0, 160))}`);
  if (head.overflow) out.push("horizontal overflow");
  if (head.offscreen) out.push(`controls past the viewport edge: ${head.offscreen} (${(head.offscreenSample ?? []).map(codeSpan).join(", ")})`);
  if (head.unnamed) out.push(`unnamed controls: ${head.unnamed}`);
  return out;
}

const LOG_LINES = 40;
const LOG_CHARS = 8000;

/**
 * The tail of a demo's log, which is untrusted text: without terminal escape sequences and other control characters
 * (a lone carriage return starts a new line), capped in lines and in length.
 */
function logTail(raw) {
  const clean = stripVTControlCharacters(String(raw))
    .replace(/\r\n?/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/\n+$/, "");
  return clean.split("\n").slice(-LOG_LINES).join("\n").slice(-LOG_CHARS);
}

const NO_BASE_TITLE = "No comparison: the merge base does not start";

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

/**
 * Compares the shots of `headDir` against `baseDir` and writes a self-contained report to `outDir`:
 * index.html (base / head / diff side by side), summary.json and summary.md.
 *
 * The merge base decides every verdict (`result`, the pixels, the health findings): it is what this change did.
 * `baselinesDir` (committed baselines, same file names and metrics.json) is a second comparison for the shots it
 * has: those entries are marked `baseline: true` and carry `baselineResult` (the head against the committed file).
 * A baselined shot whose result is `same` but whose `baselineResult` is `changed` means the committed baseline was
 * already out of date on the base branch, which the report lists separately instead of blaming this change. Only
 * when the base did not render a baselined shot does the baseline stand in for it (`against: "baseline"`).
 * A baseline whose shot was not rendered this time is not "removed": baselines do not define the base.
 *
 * With baselines, `summary.baselines` says whether they are stale (see provenance.mjs); that is a notice in the
 * report, never a verdict. `cfg` (the repo's scenes.json) lets the viewport table take part in that comparison, and
 * groups the report's table by scene.
 *
 * `noBase` ({ reason, log }) says the merge base's demo did not start: `baseDir` is not read, every shot is `new`,
 * nothing is compared (committed baselines do not stand in) and the health verdict is ok, since nothing can count as
 * new without a base. `summary.base` says which case it was.
 *
 * Tolerance, most specific first: the `threshold` / `maxDiffPixels` arguments (the CLI flags), the shot's scene in `cfg`,
 * the top level of `cfg`, the defaults. An entry whose tolerance is not the default says which one applied.
 */
export function compare({ baseDir, headDir, outDir, baselinesDir, cfg, threshold, maxDiffPixels, noBase }) {
  if (baselinesDir && !existsSync(baselinesDir)) throw new Error(`baselines folder ${baselinesDir} does not exist`);
  guardReplace(outDir);
  rmSync(outDir, { recursive: true, force: true });
  for (const sub of ["base", "head", "diff", "baseline", "baseline-diff"]) mkdirSync(path.join(outDir, sub), { recursive: true });
  writeFileSync(path.join(outDir, MARKER), "visual-kit output: this folder is replaced wholesale on every run\n");

  const baseFiles = noBase ? [] : pngs(baseDir);
  const headFiles = pngs(headDir);
  const baselineFiles = new Set(baselinesDir ? pngs(baselinesDir) : []);
  const baselineMetrics = baselinesDir ? readMetrics(baselinesDir) : {};
  const baseMetrics = noBase ? {} : readMetrics(baseDir);
  const headMetrics = readMetrics(headDir);
  const headElements = readElements(headDir);
  const entries = [];
  const sceneOf = new Map();
  const variantOf = new Map();
  for (const scene of cfg?.scenes ?? []) {
    for (const v of variants(cfg, "check", scene)) {
      sceneOf.set(v.file, scene);
      variantOf.set(v.file, { scene: scene.name, vp: v.vp, scheme: v.scheme });
    }
  }
  const toleranceOf = (file) => {
    const scene = sceneOf.get(file);
    return {
      maxDiffPixels: maxDiffPixels ?? scene?.maxDiffPixels ?? cfg?.maxDiffPixels ?? DEFAULT_MAX_DIFF_PIXELS,
      threshold: threshold ?? scene?.threshold ?? cfg?.threshold ?? DEFAULT_THRESHOLD,
    };
  };

  for (const file of headFiles) {
    copyFileSync(path.join(headDir, file), path.join(outDir, "head", file));
    const hasBaseline = baselineFiles.has(file);
    // A base that answered with an HTTP error rendered an error page, not the route: nothing to compare against.
    const inBase = baseFiles.includes(file) && !(baseMetrics[file]?.status >= 400 && !(headMetrics[file]?.status >= 400));
    const against = inBase ? "base" : hasBaseline ? "baseline" : null;
    const variant = variantOf.get(file) ?? parseFile(file);
    if (noBase) {
      entries.push({ file, ...variant, result: "new", pixels: 0, health: ownFindings(headMetrics[file]), gate: [] });
      continue;
    }
    if (!against) {
      // A new route is where a check matters most: its findings are the whole story, not a delta.
      entries.push({ file, ...variant, result: "new", pixels: 0, health: metricDelta({}, headMetrics[file]), gate: gateFindings({}, headMetrics[file]) });
      continue;
    }
    const refDir = against === "base" ? baseDir : baselinesDir;
    const refMetrics = against === "base" ? baseMetrics[file] : baselineMetrics[file];
    copyFileSync(path.join(refDir, file), path.join(outDir, "base", file));
    const tol = toleranceOf(file);
    const headBuf = readFileSync(path.join(headDir, file));
    const d = diffPngs(readFileSync(path.join(refDir, file)), headBuf, { threshold: tol.threshold });
    const changed = d.pixels > tol.maxDiffPixels || d.resized;
    const custom = tol.maxDiffPixels !== DEFAULT_MAX_DIFF_PIXELS || tol.threshold !== DEFAULT_THRESHOLD;
    if (d.diff && changed) writeFileSync(path.join(outDir, "diff", file), d.diff);
    // What changed, besides where: the visible text (both sides need a snapshot) and the element the change falls in.
    const said = {};
    if (changed) {
      const before = readAria(refDir, file);
      const after = readAria(headDir, file);
      const text = before !== null && after !== null ? textDiff(before, after) : null;
      if (text) said.text = text;
      const element = d.region ? changedElement(d.image, headElements[file]) : null;
      if (element) said.element = element;
    }
    const entry = {
      file,
      ...variant,
      result: changed ? "changed" : "same",
      pixels: d.pixels,
      resized: d.resized,
      size: d.size,
      ...(changed && d.region ? { region: d.region } : {}),
      ...said,
      health: metricDelta(refMetrics, headMetrics[file]),
      gate: gateFindings(refMetrics, headMetrics[file]),
      ...(custom ? { tolerance: tol } : {}),
    };
    if (hasBaseline) {
      entry.baseline = true;
      entry.against = against;
      if (against === "base") {
        const b = diffPngs(readFileSync(path.join(baselinesDir, file)), headBuf, { threshold: tol.threshold });
        entry.baselineResult = b.pixels > tol.maxDiffPixels || b.resized ? "changed" : "same";
        entry.baselinePixels = b.pixels;
        if (entry.baselineResult === "changed") {
          copyFileSync(path.join(baselinesDir, file), path.join(outDir, "baseline", file));
          if (b.diff) writeFileSync(path.join(outDir, "baseline-diff", file), b.diff);
        }
      } else {
        entry.baselineResult = entry.result;
        entry.baselinePixels = entry.pixels;
      }
    }
    entries.push(entry);
  }
  for (const file of baseFiles) {
    if (headFiles.includes(file)) continue;
    copyFileSync(path.join(baseDir, file), path.join(outDir, "base", file));
    entries.push({ file, ...(variantOf.get(file) ?? parseFile(file)), result: "removed", pixels: 0, health: [], gate: [] });
  }

  const count = (r) => entries.filter((e) => e.result === r).length;
  // An empty folder (a `.gitkeep`) has no shots to be stale; and without `cfg` the viewport table cannot be
  // compared, which the summary says instead of reading as a clean bill of health.
  const checked = baselinesDir && baselineFiles.size > 0;
  const recorded = checked ? provenance.read(baselinesDir) : null;
  const reasons = checked ? provenance.staleness(recorded, provenance.current(cfg)) : [];
  const unchecked = checked && recorded?.viewports && !cfg ? ["viewports"] : [];
  // The verdict `--fail-on-health` acts on; always reported, so a workflow can post a status without parsing the table.
  const failing = entries.filter((e) => e.gate.length);
  const gated = (kind) => failing.reduce((n, e) => n + e.gate.filter((g) => g.kind === kind).length, 0);
  const verdict = { ok: failing.length === 0, console: gated("console"), axe: gated("axe"), entries: failing.map((e) => ({ file: e.file, findings: e.gate.map((g) => g.text) })) };
  // Shots this change moved that still differ from their committed baseline: the author has to regenerate them.
  // A stand-in (the base did not render the shot) has no second comparison: it can be neither moved nor behind.
  const moved = entries.filter((e) => e.baseline && e.against === "base" && e.result === "changed" && e.baselineResult === "changed").map((e) => e.file);
  // Committed baselines the base branch had already left behind: not this change's doing.
  const behind = entries.filter((e) => e.baseline && e.against === "base" && e.result === "same" && e.baselineResult === "changed").map((e) => e.file);
  const baselines = baselinesDir ? { baselines: { stale: reasons.length > 0, reasons, unchecked, moved, behind } } : {};
  const base = noBase ? { available: false, reason: String(noBase.reason).replace(/\s+/g, " ").trim().slice(0, 200), log: logTail(noBase.log ?? "") } : { available: true };
  const summary = { base, total: entries.length, changed: count("changed"), new: count("new"), removed: count("removed"), same: count("same"), health: verdict, ...baselines, entries };
  writeFileSync(path.join(outDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  writeFileSync(path.join(outDir, "summary.md"), markdown(summary));
  writeFileSync(path.join(outDir, "index.html"), html(summary));
  return summary;
}

const cellText = (t) => String(t).replace(/\s+/g, " ").replaceAll("|", "\\|");

/** "tolerance: 60 px, threshold 0.2", naming only what differs from the default. */
function toleranceText(t) {
  return `tolerance: ${[t.maxDiffPixels !== DEFAULT_MAX_DIFF_PIXELS ? `${t.maxDiffPixels} px` : "", t.threshold !== DEFAULT_THRESHOLD ? `threshold ${t.threshold}` : ""].filter(Boolean).join(", ")}`;
}

/** `scene.vp.scheme.png` (the check profile's names) when `cfg` did not say which scene a file belongs to. */
function parseFile(file) {
  const m = /^(.+)\.([^.]+)\.([^.]+)\.png$/.exec(file);
  return m ? { scene: m[1], vp: m[2], scheme: m[3] } : { scene: file.replace(/\.png$/, "") };
}

/** One box around several regions, as a share of the shot `size` ([width, height]). */
function unionRegion(regions, size) {
  const x = Math.min(...regions.map((r) => r.x));
  const y = Math.min(...regions.map((r) => r.y));
  const width = Math.max(...regions.map((r) => r.x + r.width)) - x;
  const height = Math.max(...regions.map((r) => r.y + r.height)) - y;
  return { x, y, width, height, share: Math.round((width * height * 1000) / (size[0] * size[1])) / 10 };
}

const regionText = (r) => `area ${r.width}×${r.height} at ${r.x},${r.y} (${r.share}% of the shot)`;
const range = (ns) => (Math.min(...ns) === Math.max(...ns) ? `${ns[0]}` : `${Math.min(...ns)}–${Math.max(...ns)}`);

/** The table cells of one scene's shots: what happened per result, then where, per viewport. */
function sceneRow(scene, shots, all) {
  const counts = {};
  for (const e of shots) if (e.result !== "same") counts[e.result] = (counts[e.result] ?? 0) + 1;
  const result = Object.entries(counts).map(([r, n]) => `${r} ${n} of ${all}`).join(", ") || "same";
  const detail = [];
  const byVp = new Map();
  for (const e of shots.filter((e) => e.result === "changed")) byVp.set(e.vp ?? "", [...(byVp.get(e.vp ?? "") ?? []), e]);
  for (const [vp, es] of byVp) {
    const resized = es.filter((e) => e.resized);
    const parts = [];
    if (resized.length) parts.push([...new Set(resized.map((e) => `size ${e.size.base.join("×")} → ${e.size.head.join("×")}`))].join(", "));
    parts.push(`${range(es.map((e) => e.pixels))} px`);
    const regions = es.map((e) => e.region).filter(Boolean);
    // The union spans every changed shot of this viewport, so its share is of the largest of them (each padded to
    // the larger of its base and head, as its region was measured).
    const span = (axis) => Math.max(...es.map((e) => Math.max(e.size.base[axis], e.size.head[axis])));
    if (regions.length) parts.push(regionText(unionRegion(regions, [span(0), span(1)])));
    const named = [...new Set(es.map((e) => e.element?.label).filter(Boolean))];
    if (named.length) parts.push(`in ${named.slice(0, 2).map(codeSpan).join(" / ")}${named.length > 2 ? ` and ${named.length - 2} more` : ""}`);
    detail.push(`${vp ? `${vp}: ` : ""}${parts.join(", ")}`);
  }
  const compared = shots.filter((e) => e.baseline && e.against === "base" && e.result === "changed");
  if (compared.some((e) => e.baselineResult === "changed")) detail.push("moves a committed baseline");
  if (compared.some((e) => e.baselineResult === "same")) detail.push("committed baseline already updated");
  if (shots.some((e) => e.against === "baseline")) detail.push("the base did not render it: against the committed baseline");
  const tol = shots.find((e) => e.tolerance)?.tolerance;
  if (tol) detail.push(toleranceText(tol));
  // A finding every shot has is said once; one only some shots have names them.
  const findings = new Map();
  for (const e of shots) for (const h of e.health) findings.set(h, [...(findings.get(h) ?? []), [e.vp, e.scheme].filter(Boolean).join(" ")]);
  for (const [h, where] of findings) detail.push(where.length === all ? h : `${h} (${where.join(", ")})`);
  return `| \`${scene}\` | ${result} | ${detail.map(cellText).join("<br>")} |`;
}

/** At most this many text diffs in summary.md; the rest are in summary.json. */
const MAX_TEXT_BLOCKS = 8;

/** A code fence longer than any backtick run in `body`, so page text can never close it. */
function fence(body) {
  const longest = Math.max(0, ...(body.match(/`+/g) ?? []).map((r) => r.length));
  return "`".repeat(Math.max(3, longest + 1));
}

/** A text diff's lines, with the cut marked: summary.md and index.html show the same. */
const diffLines = (t) => [...t.lines, ...(t.more ? [`… ${t.more} more changed line(s)`] : [])];
const diffBody = (t) => diffLines(t).join("\n");

/**
 * The changed shots' text diffs, one block per scene and distinct diff (a scene's variants usually change the same
 * text), naming the variants when not all of the scene's changed shots share it. Page text goes in a code block only:
 * no markdown, HTML or mention in it is rendered.
 */
function textSection(entries) {
  const blocks = [];
  for (const e of entries) {
    if (!e.text) continue;
    const body = diffBody(e.text);
    const block = blocks.find((b) => b.scene === e.scene && b.body === body);
    if (block) block.shots.push(e);
    else blocks.push({ scene: e.scene, body, shots: [e] });
  }
  if (!blocks.length) return [];
  const out = ["**Text changes**", ""];
  for (const b of blocks.slice(0, MAX_TEXT_BLOCKS)) {
    // Against the scene's shots that have a text diff: one without a snapshot does not make the others disagree.
    const withText = entries.filter((e) => e.scene === b.scene && e.text).length;
    const where = b.shots.length === withText ? "" : ` (${b.shots.map((e) => [e.vp, e.scheme].filter(Boolean).join(" ") || e.file).join(", ")})`;
    const f = fence(b.body);
    out.push(`\`${b.scene}\`${where}:`, "", `${f}diff`, b.body, f, "");
  }
  if (blocks.length > MAX_TEXT_BLOCKS) out.push(`${blocks.length - MAX_TEXT_BLOCKS} more text change(s) in \`summary.json\` (\`text\`).`, "");
  return out;
}

function markdown(s) {
  const lines = ["## Visual check", ""];
  const scenesOf = (es) => new Set(es.map((e) => e.scene)).size;
  const changed = s.entries.filter((e) => e.result === "changed");
  if (s.base.available) {
    lines.push(`${s.total} shots (${scenesOf(s.entries)} scenes) compared: **${s.changed} changed**${s.changed ? ` in ${scenesOf(changed)} scene(s)` : ""}, ${s.new} new, ${s.removed} removed, ${s.same} identical.`, "");
  } else {
    lines.push(`> **${NO_BASE_TITLE}** (${s.base.reason}).`, "");
    if (s.base.log) {
      const f = fence(s.base.log);
      lines.push(`${f}text`, s.base.log, f, "");
    }
    lines.push(`${s.total} shots (${scenesOf(s.entries)} scenes) rendered from the working tree, none compared.`, "");
  }
  if (s.baselines?.unchecked?.length) lines.push(`> The committed baselines' ${s.baselines.unchecked.join(", ")} were not checked: \`compare\` ran without \`--config\`.`, "");
  if (s.baselines?.stale) lines.push(`> **The committed baselines look stale:** ${s.baselines.reasons.join("; ")}. ${s.base.available ? "Verdicts below are against the merge base and are not affected; only the comparison with the committed files (the baseline column in the full report) may be, so regenerate" : "Regenerate"} them with \`make visual-baseline\`.`, "");
  if (s.base.available && s.total > 0 && s.new === s.total) lines.push("> **Every shot is new: the base rendered nothing.** The comparison says nothing; look at the base capture above.", "");
  if (!s.health.ok) lines.push(`> **Health gate: ${s.health.entries.length} shot(s) with new findings** (${s.health.console} new console error(s), ${s.health.axe} new or increased serious/critical axe rule(s)): ${s.health.entries.map((e) => `\`${e.file}\``).join(", ")}. \`--fail-on-health\` fails on these.`, "");
  const interesting = s.entries.filter((e) => e.result !== "same" || e.health.length);
  if (interesting.length) {
    lines.push("| Scene | Result | Where and what |", "| --- | --- | --- |");
    const order = [...new Set(interesting.map((e) => e.scene))];
    for (const scene of order) {
      const all = s.entries.filter((e) => e.scene === scene);
      lines.push(sceneRow(scene, all.filter((e) => e.result !== "same" || e.health.length), all.length));
    }
    lines.push("");
  } else {
    lines.push(s.base.available ? "Nothing changed." : "No shots were rendered.", "");
  }
  lines.push(...textSection(s.entries));
  const behind = s.baselines?.behind ?? [];
  if (behind.length) {
    const scenes = [...new Set(s.entries.filter((e) => behind.includes(e.file)).map((e) => `\`${e.scene}\``))];
    lines.push(`> **Not this change:** ${behind.length} shot(s) of ${scenes.join(", ")} differ from their committed baseline, but the base renders them the same way. The base branch's baselines were already out of date; regenerating them there (\`make visual-baseline\`) clears this.`, "");
  }
  return `${lines.join("\n").replace(/\n+$/, "")}\n`;
}

function html(s) {
  const cell = (dir, file, show) => (show ? `<a href="${dir}/${esc(file)}"><img loading="lazy" src="${dir}/${esc(file)}"></a>` : "<span>—</span>");
  const rows = s.entries
    .filter((e) => e.result !== "same" || e.health.length || e.baselineResult === "changed")
    .map(
      (e) => `<section><h2>${esc(e.file)} <small>${e.result}${e.result === "changed" ? ` · ${e.pixels} px` : ""}${e.region ? ` · ${esc(regionText(e.region))}` : ""}${e.baseline ? ` · baseline ${e.baselineResult === "changed" ? "differs" : "matches"}` : ""}${e.tolerance ? ` · ${esc(toleranceText(e.tolerance))}` : ""}</small></h2>
${e.element ? `<p class="where">In ${esc(e.element.label)}</p>` : ""}
${e.health.length ? `<ul>${e.health.map((h) => `<li>${esc(h)}</li>`).join("")}</ul>` : ""}
${e.text ? `<pre class="text">${diffLines(e.text).map((l) => `<span class="${l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : ""}">${esc(l)}</span>`).join("\n")}</pre>` : ""}
<div class="row"><figure><figcaption>base</figcaption>${cell("base", e.file, e.result !== "new")}</figure>
<figure><figcaption>head</figcaption>${cell("head", e.file, e.result !== "removed")}</figure>
<figure><figcaption>diff</figcaption>${cell("diff", e.file, e.result === "changed")}</figure>${e.baseline && e.against === "base" && e.baselineResult === "changed" ? `
<figure><figcaption>committed baseline</figcaption>${cell("baseline", e.file, true)}</figure>
<figure><figcaption>head vs committed baseline</figcaption>${cell("baseline-diff", e.file, true)}</figure>` : ""}</div>${e.baseline && e.against === "base" && e.result === "same" && e.baselineResult === "changed" ? `
<p class="stale">Not this change: the base renders this shot the same way, so the committed baseline was already out of date on the base branch.</p>` : ""}</section>`,
    )
    .join("\n");
  return `<!doctype html><meta charset="utf-8"><title>Visual check</title>
<style>body{font:14px system-ui;background:#0f1115;color:#e6e6e6;margin:24px}small{color:#8a8f98;font-weight:400}
.row{display:flex;gap:12px;align-items:flex-start}figure{flex:1;margin:0;min-width:0}img{width:100%;border:1px solid #2a2f37}
figcaption{color:#8a8f98;margin-bottom:4px}section{margin-bottom:40px}li{color:#e0b341}.stale{color:#e0b341}
.where{color:#8a8f98}pre.text{background:#161a20;border:1px solid #2a2f37;padding:8px;overflow-x:auto}.add{color:#7ec699}.del{color:#e57373}</style>
<h1>Visual check</h1>${s.base.available ? `<p>${s.total} shots: ${s.changed} changed, ${s.new} new, ${s.removed} removed, ${s.same} identical.</p>` : `<p class="stale"><b>${NO_BASE_TITLE}</b> (${esc(s.base.reason)}).</p>
${s.base.log ? `<pre class="text">${esc(s.base.log)}</pre>` : ""}
<p>${s.total} shots rendered from the working tree, none compared.</p>`}
${s.baselines?.unchecked?.length ? `<p class="stale">The committed baselines' ${esc(s.baselines.unchecked.join(", "))} were not checked: <code>compare</code> ran without <code>--config</code>.</p>` : ""}
${s.health.ok ? "" : `<p class="stale"><b>Health gate:</b> ${esc(s.health.entries.length)} shot(s) with new console errors or serious/critical axe nodes: ${esc(s.health.entries.map((e) => e.file).join(", "))}.</p>`}
${s.baselines?.stale ? `<p class="stale"><b>The committed baselines look stale:</b> ${esc(s.baselines.reasons.join("; "))}. ${s.base.available ? "Verdicts below are against the merge base and are not affected; only the committed-baseline column may be, so regenerate" : "Regenerate"} them with <code>make visual-baseline</code>.</p>` : ""}
${rows || `<p>${s.base.available ? "Nothing changed." : "No shots were rendered."}</p>`}`;
}
