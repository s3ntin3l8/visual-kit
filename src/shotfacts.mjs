// What a changed shot says besides its pixels: the page's visible text (its accessibility snapshot) and the
// elements on it. Both are recorded at capture time, next to the shot, because the DOM is gone when `compare` runs:
// `<shot>.aria.txt` per shot and `elements.json` (per shot, the candidate elements with their boxes in the PNG's
// pixels). `compare` turns them into a short text diff and the name of the element a changed region falls in.

/** `home.desktop.dark.png` → `home.desktop.dark.aria.txt`. */
export const ariaFile = (shot) => shot.replace(/\.png$/, ".aria.txt");
export const ELEMENTS_FILE = "elements.json";

/** At most this many candidate elements per shot, so elements.json stays small. */
export const MAX_ELEMENTS = 300;
/** Text-diff limits: changed lines shown per shot, characters per line. */
export const MAX_DIFF_LINES = 12;
export const MAX_LINE = 120;
/** A region's element must hold at least this share of its changed pixels. */
export const MIN_COVER = 0.5;

/**
 * Evaluated in the page. Candidate elements of the shot: anything with a role (explicit or implicit), an id, a test id or
 * a class, that is visible and falls inside the frame. Each is `[x, y, width, height, label, parent]` in the PNG's
 * pixels, where `parent` is the index of the nearest candidate ancestor (-1 at the top). `frame` is the shot's
 * rectangle in document coordinates (null: the full page, or the viewport when `full` is false).
 */
function collect({ frame, full, scale, max }) {
  const doc = document.documentElement;
  const f = frame ?? (full ? { x: 0, y: 0, width: doc.scrollWidth, height: doc.scrollHeight } : { x: scrollX, y: scrollY, width: window.innerWidth, height: window.innerHeight });
  const INPUT = { button: "button", submit: "button", reset: "button", checkbox: "checkbox", radio: "radio", range: "slider", search: "searchbox" };
  const TAGS = { NAV: "navigation", MAIN: "main", HEADER: "banner", FOOTER: "contentinfo", ASIDE: "complementary", FORM: "form", DIALOG: "dialog", UL: "list", OL: "list", LI: "listitem", TABLE: "table", TR: "row", TH: "columnheader", TD: "cell", BUTTON: "button", IMG: "img", ARTICLE: "article", SELECT: "combobox", TEXTAREA: "textbox", FIGURE: "figure", FIELDSET: "group", SUMMARY: "button", PROGRESS: "progressbar" };
  const roleOf = (el) => {
    const explicit = el.getAttribute("role")?.trim().split(/\s+/)[0];
    if (explicit) return explicit;
    if (/^H[1-6]$/.test(el.tagName)) return "heading";
    if (el.tagName === "A") return el.hasAttribute("href") ? "link" : "";
    if (el.tagName === "INPUT") return INPUT[el.type] ?? "textbox";
    // A section is a region only when it is named.
    if (el.tagName === "SECTION") return el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby") ? "region" : "";
    return TAGS[el.tagName] ?? "";
  };
  const squash = (s, n) => {
    const t = String(s ?? "").replace(/\s+/g, " ").trim();
    return t.length > n ? `${t.slice(0, n - 1)}…` : t;
  };
  // Named from content: what a reader sees as the element's name.
  const FROM_CONTENT = new Set(["button", "link", "heading", "listitem", "row", "cell", "columnheader", "tab", "menuitem", "option", "checkbox", "radio", "switch", "treeitem"]);
  const nameOf = (el, role) => {
    const label = el.getAttribute("aria-label");
    if (label?.trim()) return squash(label, 40);
    const by = el.getAttribute("aria-labelledby");
    if (by) {
      const t = by.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
      if (t.trim()) return squash(t, 40);
    }
    if (el.tagName === "IMG" && el.getAttribute("alt")?.trim()) return squash(el.getAttribute("alt"), 40);
    if (FROM_CONTENT.has(role) && el.innerText?.trim()) return squash(el.innerText, 40);
    if (el.getAttribute("title")?.trim()) return squash(el.getAttribute("title"), 40);
    return "";
  };
  const selectorOf = (el) => {
    const tag = el.tagName.toLowerCase();
    if (el.id && /^[A-Za-z][\w-]*$/.test(el.id)) return `${tag}#${el.id}`;
    const testid = el.getAttribute("data-testid") ?? el.getAttribute("data-test") ?? el.getAttribute("data-shot");
    if (testid) return `${tag}[${el.hasAttribute("data-testid") ? "data-testid" : el.hasAttribute("data-test") ? "data-test" : "data-shot"}=${squash(testid, 30)}]`;
    const cls = typeof el.className === "string" ? el.className.trim().split(/\s+/).find((c) => /^[A-Za-z_][\w-]*$/.test(c)) : "";
    return cls ? `${tag}.${cls}` : "";
  };
  const out = [];
  const indexOf = new Map();
  const walk = (el, parent) => {
    for (const child of el.children) {
      if (child.hasAttribute("data-visual-kit") || ["SCRIPT", "STYLE", "TEMPLATE", "NOSCRIPT", "HEAD"].includes(child.tagName)) continue;
      let here = parent;
      const s = getComputedStyle(child);
      if (s.display === "none") continue;
      const r = child.getBoundingClientRect();
      const x0 = Math.max(r.left + scrollX, f.x);
      const y0 = Math.max(r.top + scrollY, f.y);
      const x1 = Math.min(r.right + scrollX, f.x + f.width);
      const y1 = Math.min(r.bottom + scrollY, f.y + f.height);
      if (s.visibility !== "hidden" && x1 - x0 >= 2 && y1 - y0 >= 2) {
        const role = roleOf(child);
        const name = role ? nameOf(child, role) : "";
        const sel = selectorOf(child);
        if (role || sel) {
          const label = role ? `${role}${name ? ` "${name.replaceAll('"', "'")}"` : ""}${sel ? ` (${sel})` : ""}` : sel;
          // Priority when the cap bites: named roles, then roles and ids, then a bare class.
          const rank = role && name ? 3 : role || /[#[]/.test(sel) ? 2 : 1;
          const px = (v, o) => Math.round((v - o) * scale);
          indexOf.set(child, out.length);
          out.push({ box: [px(x0, f.x), px(y0, f.y), px(x1, f.x) - px(x0, f.x), px(y1, f.y) - px(y0, f.y)], label, parent, rank });
          here = child;
        }
      }
      walk(child, here);
    }
  };
  walk(document.body, null);
  let kept = out;
  if (out.length > max) {
    // Keep the best ranked (document order within a rank), then put them back in document order.
    kept = out.map((e, i) => ({ e, i })).sort((a, b) => b.e.rank - a.e.rank || a.i - b.i).slice(0, max).sort((a, b) => a.i - b.i).map((x) => x.e);
  }
  const keptIndex = new Map(kept.map((e, i) => [e, i]));
  const byNode = new Map([...indexOf].map(([node, i]) => [node, out[i]]));
  // The parent link skips ancestors the cap dropped.
  const parentOf = (e) => {
    for (let p = e.parent; p; p = p.parentElement) {
      const c = byNode.get(p);
      if (c && keptIndex.has(c)) return keptIndex.get(c);
    }
    return -1;
  };
  return kept.map((e) => [...e.box, e.label, parentOf(e)]);
}

/**
 * Drops the lines of masked elements from a page snapshot: a masked region is masked because it does not repeat
 * (a relative time, an avatar), so its text would only add noise to a diff. One occurrence per masked line.
 */
export function stripMasked(snapshot, masked) {
  const drop = new Map();
  for (const m of masked) {
    for (const line of m.split("\n")) {
      const t = textLine(line);
      // Structure alone ("list", "group") is shared with the rest of the page: only lines with text go.
      if (t && /[:"]/.test(t)) drop.set(t, (drop.get(t) ?? 0) + 1);
    }
  }
  if (!drop.size) return snapshot;
  return snapshot
    .split("\n")
    .filter((line) => {
      const n = drop.get(textLine(line));
      if (!n) return true;
      drop.set(textLine(line), n - 1);
      return false;
    })
    .join("\n");
}

/**
 * The shot's facts, taken right before the screenshot (the page is settled and frozen): its accessibility snapshot
 * (of the target element for a `target` scene, else of the body, without the masked elements' text) and its
 * candidate elements. Never fails the shot: anything that goes wrong just leaves the facts out.
 */
export async function shotFacts(page, { frame, full, root, mask = [], scale = 1 }) {
  let aria;
  try {
    aria = await root.ariaSnapshot({ timeout: 5000 });
    const masked = [];
    for (const sel of mask) {
      const all = page.locator(sel);
      const n = Math.min(await all.count(), 50);
      for (let i = 0; i < n; i++) masked.push(await all.nth(i).ariaSnapshot({ timeout: 2000 }).catch(() => ""));
    }
    aria = `${stripMasked(aria, masked).replace(/\n+$/, "")}\n`;
  } catch {
    aria = null;
  }
  let elements;
  try {
    elements = await page.evaluate(collect, { frame, full, scale, max: MAX_ELEMENTS });
  } catch {
    elements = null;
  }
  return { aria, elements };
}

/** A snapshot line as it is compared and shown: no indentation, no YAML list marker. */
function textLine(line) {
  return line.trim().replace(/^- /, "");
}

const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * The lines that differ between two snapshots, in order, as `- old` / `+ new`. Indentation is ignored (a block that
 * only moved deeper is not a text change). Returns null when the text is the same, else `{ lines, more }` with at most
 * `maxLines` lines of at most `maxLen` characters and `more` the number of changed lines cut.
 */
export function textDiff(before, after, { maxLines = MAX_DIFF_LINES, maxLen = MAX_LINE } = {}) {
  const a = before.split("\n").map(textLine).filter(Boolean);
  const b = after.split("\n").map(textLine).filter(Boolean);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const x = a.slice(start, endA);
  const y = b.slice(start, endB);
  if (!x.length && !y.length) return null;
  const ops = [];
  if (x.length * y.length > 4_000_000) {
    // Too large to align: the whole middle was replaced.
    for (const l of x) ops.push(`- ${l}`);
    for (const l of y) ops.push(`+ ${l}`);
  } else {
    // Longest common subsequence, walked forward; within a change, removals come before additions.
    const n = x.length;
    const m = y.length;
    const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i][j] = x[i] === y[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    let i = 0;
    let j = 0;
    let del = [];
    let add = [];
    const flush = () => {
      ops.push(...del, ...add);
      del = [];
      add = [];
    };
    while (i < n || j < m) {
      if (i < n && j < m && x[i] === y[j]) {
        flush();
        i++;
        j++;
      } else if (j >= m || (i < n && lcs[i + 1][j] >= lcs[i][j + 1])) del.push(`- ${x[i++]}`);
      else add.push(`+ ${y[j++]}`);
    }
    flush();
  }
  return { lines: ops.slice(0, maxLines).map((l) => cut(l, maxLen)), more: Math.max(0, ops.length - maxLines) };
}

/**
 * The element a change falls in: the innermost (smallest) candidate holding at least `MIN_COVER` of the changed
 * pixels. `diff` is pixelmatch's diff image (changed pixels pure red), `elements` the shot's candidates from
 * elements.json. Returns `{ label, x, y, width, height }` or null. A label without an accessible name gets the nearest
 * named ancestor as context ("div.session-item in navigation "Sessions"").
 */
export function changedElement(diff, elements) {
  if (!diff || !Array.isArray(elements) || !elements.length) return null;
  // elements.json is read back from a render: an entry that is not one is skipped, never a crash.
  const valid = (e) => Array.isArray(e) && e.length >= 5 && e.slice(0, 4).every(Number.isFinite) && typeof e[4] === "string";
  const { width, height, data } = diff;
  // Each row's runs of changed pixels (start, end, and the run lengths summed so far): memory grows with the runs,
  // not with the shot, and a box's count is a binary search per row.
  const rows = new Array(height);
  let total = 0;
  for (let y = 0; y < height; y++) {
    const starts = [];
    const ends = [];
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      if (data[i] === 255 && data[i + 1] === 0 && data[i + 2] === 0) {
        if (ends.length && ends[ends.length - 1] === x) ends[ends.length - 1] = x + 1;
        else {
          starts.push(x);
          ends.push(x + 1);
        }
      }
    }
    if (!starts.length) continue;
    const before = new Array(starts.length);
    let sum = 0;
    for (let k = 0; k < starts.length; k++) {
      before[k] = sum;
      sum += ends[k] - starts[k];
    }
    rows[y] = { starts, ends, before, sum };
    total += sum;
  }
  if (!total) return null;
  // Changed pixels of row `r` left of column `x`.
  const leftOf = (r, x) => {
    let lo = 0;
    let hi = r.starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (r.starts[mid] < x) lo = mid + 1;
      else hi = mid;
    }
    if (!lo) return 0;
    const k = lo - 1;
    return r.before[k] + Math.min(r.ends[k], x) - r.starts[k];
  };
  const count = (x0, y0, w, h) => {
    const ax = Math.max(0, Math.min(width, x0));
    const bx = Math.max(0, Math.min(width, x0 + w));
    const ay = Math.max(0, Math.min(height, y0));
    const by = Math.max(0, Math.min(height, y0 + h));
    let n = 0;
    if (bx <= ax) return 0;
    for (let y = ay; y < by; y++) if (rows[y]) n += leftOf(rows[y], bx) - leftOf(rows[y], ax);
    return n;
  };
  let best = -1;
  for (let k = 0; k < elements.length; k++) {
    if (!valid(elements[k])) continue;
    const [x, y, w, h] = elements[k];
    if (count(x, y, w, h) / total < MIN_COVER) continue;
    if (best < 0 || w * h < elements[best][2] * elements[best][3]) best = k;
  }
  if (best < 0) return null;
  const [x, y, w, h, label] = elements[best];
  let text = label;
  if (!/ "/.test(label)) {
    // An ancestor always comes before its descendants, so the walk only goes down in index and ends.
    for (let k = best, p = elements[best][5]; Number.isInteger(p) && p >= 0 && p < k; k = p, p = valid(elements[p]) ? elements[p][5] : -1) {
      if (!valid(elements[p])) break;
      const m = /^([\w-]+ "[^"]*")/.exec(elements[p][4]);
      if (m) {
        text = `${label} in ${m[1]}`;
        break;
      }
    }
  }
  return { label: text, x, y, width: w, height: h };
}
