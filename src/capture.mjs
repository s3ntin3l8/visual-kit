import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { createHost } from "./hostcall.mjs";
import { PROFILES, selectScenes, variants } from "./profiles.mjs";
import { padRect } from "./clip.mjs";
import { pageMetrics } from "./metrics.mjs";
import { recordLoop } from "./loop.mjs";
import { MARKER, guardReplace } from "./output.mjs";
import * as provenance from "./provenance.mjs";
import { ELEMENTS_FILE, ariaFile, shotFacts } from "./shotfacts.mjs";

const STEP_TIMEOUT_MS = 15_000;
const SETTLE_TIMEOUT_MS = 30_000;
const BASE_STYLE = `
  *, *::before, *::after { animation-delay: 0s !important; animation-duration: 0s !important; transition: none !important; caret-color: transparent !important; scroll-behavior: auto !important; }
`;
// motion: "normal" keeps the page's own animations and transitions; only the caret stays hidden.
const NORMAL_MOTION_STYLE = `
  *, *::before, *::after { caret-color: transparent !important; }
`;

async function doStep(page, step) {
  if ("click" in step) await page.click(step.click);
  else if ("hover" in step) await page.hover(step.hover);
  else if ("fill" in step) await page.fill(step.fill, step.value);
  else if ("press" in step) await page.keyboard.press(step.press);
  else if ("waitFor" in step) await page.waitForSelector(step.waitFor, { state: "visible" });
  else await page.waitForTimeout(step.wait);
}

/** Runs one scene step; a failure names the step, so "Timeout 15000ms exceeded" says which selector it was. */
export async function runStep(page, step) {
  try {
    await doStep(page, step);
  } catch (err) {
    const action = Object.keys(step).find((k) => k !== "value");
    err.message = `step ${action} ${JSON.stringify(step[action])}: ${err.message}`;
    throw err;
  }
}

/** Playwright's call log (why the action waited) sits below the first line of its message; keep its first `max` lines and mark a cut. */
export function failureDetail(err, max = 20) {
  const lines = String(err.message).split("\n").slice(1).filter((l) => l.trim());
  return lines.length > max ? [...lines.slice(0, max), `... ${lines.length - max} more`] : lines;
}

/** Generic readiness: fonts painted, nothing marked busy, the network quiet. The app's hook adds its own. */
export async function settlePage(page, scene, hooks) {
  await page.evaluate(() => document.fonts.ready);
  await page
    .waitForFunction(() => !document.querySelector('[aria-busy="true"]'), null, { timeout: SETTLE_TIMEOUT_MS })
    .catch(() => {
      throw new Error(`${scene.name}: the page still has aria-busy="true" after ${SETTLE_TIMEOUT_MS / 1000}s`);
    });
  await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
  if (hooks?.settle) await hooks.settle({ page, scene });
}

/** Arbitrary CSS from the scene's emphasis, injected before the shot. */
function emphasisCss(emphasis) {
  return emphasis?.css ?? "";
}

/**
 * Dims everything except `selector`: a transparent overlay over the element's box whose huge spread
 * shadow covers the rest of the document. It is an extra element, so the target keeps its own
 * positioning (a popover stays where it is) and the overlay sits above the whole page whatever the
 * stacking context of the target.
 */
async function spotlight(page, selector, dim) {
  await page.evaluate(
    ({ selector, dim }) => {
      const el = document.querySelector(selector);
      if (!el) throw new Error(`spotlight: ${selector} not found`);
      const r = el.getBoundingClientRect();
      const overlay = document.createElement("div");
      overlay.setAttribute("data-visual-kit", "spotlight");
      Object.assign(overlay.style, {
        position: "absolute",
        left: `${r.left + scrollX}px`,
        top: `${r.top + scrollY}px`,
        width: `${r.width}px`,
        height: `${r.height}px`,
        borderRadius: "6px",
        pointerEvents: "none",
        zIndex: "2147483647",
        boxShadow: `0 0 0 100vmax rgba(0, 0, 0, ${dim})`,
      });
      document.body.append(overlay);
    },
    { selector, dim },
  );
}

async function newContext(browser, cfg, variant, extra = {}) {
  const { viewport, scheme, motion } = variant;
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: viewport.scale ?? 1,
    isMobile: viewport.mobile ?? false,
    hasTouch: viewport.mobile ?? false,
    colorScheme: scheme,
    // "normal" leaves it unset so matchMedia("(prefers-reduced-motion: reduce)") is false.
    ...(motion === "normal" ? {} : { reducedMotion: "reduce" }),
    locale: cfg.locale,
    storageState: cfg.storageState ? path.resolve(cfg.storageState) : undefined,
    ...extra,
  });
  if (cfg.clock) await context.clock.setFixedTime(new Date(cfg.clock));
  return context;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** The scene's URL on the demo. Refuses a non-loopback demo and a scene path that leaves it (`//host/x`). */
export function sceneUrl(baseUrl, scenePath) {
  const base = new URL(baseUrl);
  if (!LOOPBACK.has(base.hostname)) throw new Error(`${baseUrl} is not a loopback address; visual-kit only captures an isolated local demo`);
  const url = new URL(scenePath, base);
  if (url.origin !== base.origin) throw new Error(`scene path "${scenePath}" leaves the demo (${url.origin})`);
  // Without host networking (Docker Desktop) the demo is reached through the host alias the launcher sets.
  const alias = process.env.VISUAL_KIT_HOST_ALIAS;
  if (alias) {
    if (!/^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(alias)) throw new Error(`VISUAL_KIT_HOST_ALIAS "${alias}" is not a bare hostname`);
    url.hostname = alias;
  }
  return url.toString();
}

async function loadHooks(file) {
  if (!file || !existsSync(file)) return null;
  return import(pathToFileURL(path.resolve(file)).href);
}

/** Opens the scene, runs its steps and leaves the page ready to be shot. */
async function openScene({ context, cfg, scene, variant, hooks, baseUrl }) {
  const page = await context.newPage();
  page.setDefaultTimeout(STEP_TIMEOUT_MS);
  const consoleErrors = [];
  page.on("console", (m) => m.type() === "error" && consoleErrors.push(m.text().slice(0, 300)));
  page.on("pageerror", (e) => consoleErrors.push(`pageerror: ${String(e.message).slice(0, 300)}`));
  if (scene.localStorage) {
    await page.addInitScript((items) => {
      for (const [k, v] of Object.entries(items)) window.localStorage.setItem(k, v);
    }, scene.localStorage);
  }
  await hooks?.beforeScene?.({ context, page, scene, variant, cfg });
  const response = await page.goto(sceneUrl(baseUrl, scene.path), { waitUntil: "load" });
  await page.addStyleTag({ content: variant.motion === "normal" ? NORMAL_MOTION_STYLE : BASE_STYLE });
  await settlePage(page, scene, hooks);
  return { page, response, consoleErrors };
}

/**
 * Scrolls `locator` to a position that does not depend on where the page or an inner scroll container was before:
 * centred, or, when the element plus `margin` is taller than the viewport, with its top `margin` below the top.
 */
async function scrollToTarget(locator, margin) {
  await locator.waitFor({ state: "visible" });
  await locator.evaluate((el, margin) => {
    const style = el.getAttribute("style");
    const tall = el.getBoundingClientRect().height + 2 * margin > window.innerHeight;
    // The page's own scroll-margin would move the element off centre.
    el.style.setProperty("scroll-margin", tall ? `${margin}px 0 0` : "0", "important");
    // "instant" overrides a CSS `scroll-behavior: smooth`.
    el.scrollIntoView({ block: tall ? "start" : "center", inline: "center", behavior: "instant" });
    if (style === null) el.removeAttribute("style");
    else el.setAttribute("style", style);
  }, margin);
}

/**
 * Takes the shot. With `facts`, also returns the shot's text and elements (shotfacts.mjs), read right before the
 * screenshot, once the page is in the state the shot shows.
 */
async function shoot(page, scene, variant, fullPage, cfg, outFile, facts = false) {
  const css = emphasisCss(scene.emphasis);
  if (css) await page.addStyleTag({ content: css });
  const target = scene.target ? page.locator(scene.target).first() : null;
  const padding = scene.padding ?? 24;
  // Before the spotlight, whose overlay is placed where the element is now and does not follow an inner container.
  if (target) await scrollToTarget(target, padding);
  if (scene.emphasis?.spotlight) await spotlight(page, scene.emphasis.spotlight, scene.emphasis.dim ?? 0.55);
  const maskSelectors = [...(cfg.mask ?? []), ...(scene.mask ?? [])];
  const mask = maskSelectors.map((sel) => page.locator(sel));
  const options = { path: outFile, animations: "disabled", caret: "hide", mask, maskColor: "#ff00ff" };
  // `frame`: the shot's rectangle in document coordinates (null: the whole page, or the viewport when not `full`).
  let shot;
  let frame = null;
  let full = true;
  let root = page.locator("body");
  if (target) {
    const box = await target.boundingBox();
    if (!box) throw new Error(`${scene.name}: target ${scene.target} is not visible`);
    const doc = await page.evaluate(() => ({ scrollX: scrollX, scrollY: scrollY, width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight }));
    // Document coordinates only apply together with fullPage.
    frame = padRect(box, doc, padding);
    shot = { ...options, fullPage: true, clip: frame };
    root = target;
  } else if (scene.clip) {
    frame = scene.clip;
    shot = { ...options, fullPage: true, clip: scene.clip };
  } else {
    full = scene.fullPage ?? fullPage;
    shot = { ...options, fullPage: full };
  }
  const found = facts ? await shotFacts(page, { frame, full, root, mask: maskSelectors, scale: variant.viewport.scale ?? 1 }) : null;
  await page.screenshot(shot);
  return found;
}

/**
 * Renders a profile's scenes against a running demo into `outDir`.
 * Returns { files, metrics, failures }. A scene that fails is reported, the rest still render.
 */
export async function capture({ cfg, profile: profileName, baseUrl, outDir, routes = [], hooksFile, onlyBaseline = false, log = console.log }) {
  const profile = PROFILES[profileName];
  if (!profile) throw new Error(`unknown profile "${profileName}" (${Object.keys(PROFILES).join(" | ")})`);
  if (onlyBaseline && profileName !== "check") throw new Error(`--baseline-only is for the check profile (a baseline is compared by the check), not ${profileName}`);
  const scenes = selectScenes(cfg, profileName, routes).filter((s) => !onlyBaseline || s.baseline);
  if (onlyBaseline && !scenes.length) throw new Error(`no scene is flagged "baseline": true for the ${profileName} profile`);
  if (!scenes.length) throw new Error(`no scene matches profile "${profileName}"${routes.length ? ` and --routes ${routes.join(",")}` : ""}`);

  const loaded = await loadHooks(hooksFile);
  // Both hooks get `host(name, ...args)`: the repo's host-side script, see hostcall.mjs.
  const host = createHost({ timeoutSec: cfg.hostTimeoutSec });
  const hooks = loaded && {
    beforeScene: loaded.beforeScene && ((a) => loaded.beforeScene({ ...a, host })),
    settle: loaded.settle && ((a) => loaded.settle({ ...a, host })),
  };
  // Stage then swap, so a failed run never leaves a half-written output folder.
  const stage = `${outDir}.staging`;
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });

  const browser = await chromium.launch();
  // Every result is keyed by its task's place in the scene list, then put back in that order: with `workers` the
  // shots finish in any order, and files, metrics.json and failures must not depend on it.
  const done = new Map();
  const tasks = [];
  for (const scene of scenes) {
    const todo = variants(cfg, profileName, scene);
    if (!todo.length && !(profile.loops && scene.loop)) {
      log(scene.stills === false ? `  skip ${scene.name}: a loop-only scene, and the ${profileName} profile records no loops` : `  skip ${scene.name}: none of its viewports/schemes belong to the ${profileName} profile`);
    }
    for (const variant of todo) tasks.push({ index: tasks.length, scene, variant });
    if (profile.loops && scene.loop) tasks.push({ index: tasks.length, scene, loop: true });
  }

  // A check's shots carry their text and elements for `compare` (shotfacts.mjs). Not committed baselines (their set
  // stays the shots, metrics and provenance) and not presentation or audit output (a file-name contract).
  const withFacts = profileName === "check" && !onlyBaseline;
  const shotTask = async ({ index, scene, variant }) => {
    const label = `${scene.name} (${variant.vp}, ${variant.scheme})`;
    let context;
    try {
      // Inside the try: a context that cannot be created (the browser gone, memory) is this shot's failure, never one
      // that rejects the whole pool and drops the shots already rendered.
      context = await newContext(browser, cfg, variant);
      const { page, response, consoleErrors } = await openScene({ context, cfg, scene, variant, hooks, baseUrl });
      for (const step of scene.steps ?? []) await runStep(page, step);
      if (typeof scene.settle === "number") await page.waitForTimeout(scene.settle);
      else if (scene.settle) await page.waitForSelector(scene.settle, { state: "visible" });
      if (scene.steps?.length || scene.settle !== undefined) await settlePage(page, scene, hooks);
      // Measured before the shot: a spotlight overlay or injected CSS is decoration, not the page.
      const measured = profileName === "check" || profileName === "audit" ? { status: response?.status() ?? 0, ...(await pageMetrics(page)), console: consoleErrors } : null;
      const facts = await shoot(page, scene, variant, profile.fullPage, cfg, path.join(stage, variant.file), withFacts);
      if (facts?.aria) writeFileSync(path.join(stage, ariaFile(variant.file)), facts.aria);
      done.set(index, { files: [variant.file], metrics: measured && { [variant.file]: measured }, elements: facts?.elements && { [variant.file]: facts.elements } });
      log(`  ok  ${label}`);
    } catch (err) {
      // A shot without its metrics would read as "no violations before" in the report: drop it.
      rmSync(path.join(stage, variant.file), { force: true });
      rmSync(path.join(stage, ariaFile(variant.file)), { force: true });
      done.set(index, { failure: `${label}: ${String(err.message).split("\n")[0]}` });
      log(`  FAIL ${label}: ${String(err.message).split("\n")[0]}`);
      for (const line of failureDetail(err)) log(`       ${line.trim()}`);
    } finally {
      await context?.close().catch(() => {});
    }
  };
  const loopTask = async ({ index, scene }) => {
    try {
      const made = await recordLoop({ browser, cfg, scene, profile, profileName, baseUrl, hooks, openScene, newContext, runStep, outDir: stage, log });
      done.set(index, { files: made });
    } catch (err) {
      done.set(index, { failure: `${scene.name} loop: ${String(err.message).split("\n")[0]}` });
      log(`  FAIL ${scene.name} loop: ${String(err.message).split("\n")[0]}`);
      for (const line of failureDetail(err)) log(`       ${line.trim()}`);
    }
  };
  const runTask = (t) => (t.loop ? loopTask(t) : shotTask(t));

  try {
    // The schema's bounds, held here too for a caller that skipped loadConfig.
    const workers = Math.min(8, Math.max(1, cfg.workers ?? 1));
    if (workers === 1) {
      for (const t of tasks) await runTask(t);
    } else {
      // Stills of ordinary scenes share the demo `workers` at a time. A `serial` scene (its steps write to the demo)
      // and every loop (a recording, timed) run afterwards, one at a time, in scene order.
      const alone = (t) => t.loop || t.scene.serial;
      const together = tasks.filter((t) => !alone(t));
      let next = 0;
      const worker = async () => {
        while (next < together.length) await runTask(together[next++]);
      };
      await Promise.all(Array.from({ length: Math.min(workers, together.length) }, worker));
      for (const t of tasks.filter(alone)) await runTask(t);
    }
  } finally {
    await browser.close();
  }
  const metrics = {};
  const elements = {};
  const files = [];
  const failures = [];
  for (const t of tasks) {
    const r = done.get(t.index);
    if (!r) continue;
    if (r.failure) failures.push(r.failure);
    files.push(...(r.files ?? []));
    Object.assign(metrics, r.metrics ?? {});
    Object.assign(elements, r.elements ?? {});
  }

  if (Object.keys(metrics).length) writeFileSync(path.join(stage, "metrics.json"), `${JSON.stringify(metrics, null, 2)}\n`);
  // One line per shot: small, and readable in a diff of two captures.
  if (Object.keys(elements).length) writeFileSync(path.join(stage, ELEMENTS_FILE), `{\n${Object.entries(elements).map(([f, e]) => `${JSON.stringify(f)}: ${JSON.stringify(e)}`).join(",\n")}\n}\n`);
  if (onlyBaseline) provenance.write(stage, cfg, profileName);

  // A check compares whatever rendered (a scene the base lacks fails there and shows as "new"), so its
  // partial output is useful. Everything else is a deliverable: a partial set must never replace a
  // complete one, so on any failure the previous output stays untouched.
  const publishPartial = profileName === "check" && !onlyBaseline; // baselines are a deliverable, not a throwaway report
  // Nothing rendered is a failure of its own (every scene filtered out, a typo): never publish it over a
  // complete set.
  if (!files.length && !failures.length) failures.push(`nothing was rendered for the ${profileName} profile (check the scenes' viewports, schemes and tags)`);
  if (failures.length && (!publishPartial || !files.length)) {
    rmSync(stage, { recursive: true, force: true });
    if (!publishPartial) log(`  output left untouched: ${path.relative(process.cwd(), outDir) || outDir}`);
    return { files: publishPartial ? files : [], metrics, failures };
  }
  guardReplace(outDir);
  writeFileSync(path.join(stage, MARKER), "visual-kit output: this folder is replaced wholesale on every run\n");
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(path.dirname(outDir), { recursive: true });
  renameSync(stage, outDir);
  return { files, metrics, failures };
}
