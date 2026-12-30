# The visual-kit contract

This is the one place the spec lives. Every repo that uses visual-kit, and
[personal-landing](https://github.com/s3ntin3l8/personal-landing) which pulls from them, relies on it.

**Host requirements:** bash (3.2 is enough), git and docker; `flock` is optional but recommended (it keeps two
checks from colliding). Linux and macOS: the launcher needs no GNU coreutils. Where they are missing it falls back
to `shasum -a 256`, a built-in `realpath -m` (which resolves symlinks in the part of the path that exists) and
`perl` for the demo's process group when there is no `setsid` (macOS ships both `shasum` and `perl`; the launcher
stops with a message if it needs `perl` and it is missing).

**Reaching the demo.** On Linux the container shares the host network (`--network host`), so the demo's loopback
URL works as is. Where that does not exist (Docker Desktop on macOS) the launcher runs the container on the
default network with `--add-host host.docker.internal:host-gateway`, and the runner swaps the demo URL's loopback
host for `host.docker.internal` (`VISUAL_KIT_HOST_ALIAS`, set by the launcher). The demo must then be reachable
from Docker's VM, which Docker Desktop provides for services bound to the host's loopback. Choose with
`VISUAL_KIT_HOST_NETWORK=host|bridge`; the default is `host` on Linux, `bridge` elsewhere. `bridge` on Linux
reaches the demo through `docker0`, so the demo would have to listen beyond loopback, which the contract forbids:
the launcher warns.

## What a repo provides

1. **A demo**: one command (`make demo`) that boots an isolated, seeded instance on a loopback port and
   prints a line matching `readyOutput` (default `DEMO_READY`) once it is ready. It never touches live data,
   binds only to loopback, and tears itself down on `SIGTERM`.
2. **`visual/Dockerfile`** with one line: `FROM ghcr.io/s3ntin3l8/visual-kit:<version>`. Dependabot bumps it.
3. **`visual/scenes.json`** (see below), and optionally **`visual/hooks.mjs`** and **`visual/host-hooks.sh`**.
4. **Four make targets** (a fifth, `visual-baseline`, only for repos that commit baselines), thin wrappers around `visual/.kit/run.sh`, which is extracted from the image
   and never committed.
5. **`.gitignore`** entries: `visual/.kit/`, `visual/.out/`, `docs/audit/assets/`, `*.staging`.

```make
VISUAL_IMAGE := visual-kit-local/$(notdir $(CURDIR))
VISUAL_RUN   := VISUAL_KIT_IMAGE=$(VISUAL_IMAGE) visual/.kit/run.sh

visual/.kit/run.sh: visual/Dockerfile
	docker build -q -t $(VISUAL_IMAGE) - < visual/Dockerfile
	mkdir -p visual/.kit && docker run --rm $(VISUAL_IMAGE) host-files | tar -x -C visual/.kit

screenshots: visual/.kit/run.sh ## README screenshots into docs/screenshots (committed)
	$(VISUAL_RUN) readme $(if $(FORCE),--force)

screenshots-landing: visual/.kit/run.sh ## Landing stills and loops into OUT
	$(VISUAL_RUN) landing --out "$(or $(OUT),landing-shots)" $(if $(FORCE),--force)

screenshots-audit: visual/.kit/run.sh ## Audit evidence into docs/audit/assets/$(AUDIT) (local only)
	$(VISUAL_RUN) audit --slug "$(AUDIT)" $(if $(FORCE),--force)

visual-check: visual/.kit/run.sh ## Before/after of ROUTES against BASE (default origin/main)
	$(VISUAL_RUN) check $(if $(ROUTES),--routes "$(ROUTES)") $(if $(BASE),--base "$(BASE)") $(if $(FORCE),--force)

visual-baseline: visual/.kit/run.sh ## Only for repos with "baseline": true scenes: regenerate visual/baselines
	$(VISUAL_RUN) baseline $(if $(FORCE),--force)
```

## Targets

| Target | Renders | Output | Committed |
| --- | --- | --- | --- |
| `make screenshots` | scenes tagged `presentation`, README profile | `docs/screenshots/` (replaced wholesale) | yes |
| `make screenshots-landing OUT=dir` | scenes tagged `presentation`, landing profile | `dir/` | by personal-landing |
| `make screenshots-audit AUDIT=YYYY-MM-<scope>-<topic>` | scenes tagged `audit`, every form factor | `docs/audit/assets/<slug>/` | no |
| `make visual-check [ROUTES=a,b] [BASE=ref]` | scenes tagged `check`, base vs working tree | `visual/.out/check/` | no |
| `make visual-baseline` | scenes with `"baseline": true`, check profile | `visual/baselines/` (replaced wholesale, never narrowed by `ROUTES`) | yes |

`ROUTES` is a comma-separated list of scene names or paths. A path matches itself and everything below it
(`/cases` and `/cases/` both match `/cases`, `/cases?x` and `/cases/ADV-024-A`).

Only one check runs per checkout at a time (they share the base cache, the worktree and the demo port). A check of the merge base itself (HEAD is the merge base, nothing changed or untracked, no `--repeat`), such as a CI run on a push to the default branch that only fills the base cache, renders once: when every scene rendered on the base, that render is also the head, and the report compares it with itself.

`CACHE_HEAD=1` (in the environment, like `HEALTH_GATE`; any non-empty value but `0` turns it on, `false` included) also files the head render as a base (a full render only: with `ROUTES` the launcher says so, files nothing and never writes `cached-head`, even where the commit's full render is already filed): under the cache key of HEAD's own commit, as if a later check had rendered it as its merge base. A later check reuses it when its key matches: the same commit, image, config, hooks, host hooks, `baseHarness` / `cacheKeyFiles` contents and `DEMO_NOW`. A push to the default branch checked against its parent (`BASE=HEAD~1`) then renders only its own commit and leaves its render for the next push and for pull requests branching from it that leave the harness alone (one that changes `scenes.json`, say, renders its base itself). Only a clean tree (nothing changed or untracked) where every scene rendered and every `--repeat` capture agreed is cached; otherwise the launcher says why and caches nothing. The entry is staged and moved into place, so an interrupted run leaves none (its leftover `.tmp` folder is dropped by the next check), and `visual/.out/check/cached-head` (the commit's SHA) tells a caller the commit's render is filed: written also when the head is the base render, which already is.

**A merge base that does not start** does not fail the check, or a pull request that repairs the default branch could never pass it. When the demo of the merge base exits before it is ready or runs into `DEMO_TIMEOUT`, the launcher prints the log's tail, stops the demo's process group, removes the base worktree, caches nothing (the next check tries again) and renders the working tree. There is then **no comparison**: every shot is `new`, committed baselines do not stand in, the health verdict is ok with no entries (with `HEALTH_GATE=1` too), and `summary.md` and `index.html` start with "No comparison: the merge base does not start", the reason and the log's tail. The check exits 0 when the working tree rendered completely (`--repeat` still applies). This covers only the start of the base's demo in `check`: every other failure stays fatal, as do the start of the working tree's demo and of the demo in every other mode. A base that starts but fails some scenes is not this case.

A check narrowed by `ROUTES` looks for its base in two places: the entry cached for exactly these routes, then the full render (no `ROUTES`) of the same merge base with the same image and harness, such as one filed with `CACHE_HEAD=1`. From a full render only the selected scenes' shots are taken, so the report and `summary.json` list those scenes and no others; a selected scene the full render lacks shows as new. With neither entry the base is captured for the selected routes only, and `--fresh` always captures it. The full render ran scenes that a narrowed head does not, so a scene whose pixels depend on which other scenes ran (steps that write to the demo) can differ between the two.

## Profiles

All presentation shots are **viewport-sized** unless the scene says `fullPage`; check and audit shots are
**full-page** unless the scene says otherwise.

| Profile | Schemes | Viewports (CSS px, device scale) | File names |
| --- | --- | --- | --- |
| `landing` | dark | `desktop` 1600×1000 @2x · `mobile` 390×844 @3x | `<scene>-<desktop\|mobile>.png`, loops `<scene>.{webm,mp4,jpg}` |
| `readme` | light, dark | `desktop` 1440×900 @2x · `mobile` 390×844 @2x | `<scene>-<light\|dark>-<desktop\|mobile>.png`, loops as above |
| `check` | dark, light | `desktop` 1440×900 @1x · `phone` 390×844 @1x | `<scene>.<viewport>.<scheme>.png` |
| `audit` | dark, light | `desktop` 1440×900 @1x · `tablet` 820×1180 @1x · `phone` 390×844 @2x | `<scene>.<viewport>.<scheme>.png` |

`viewports` in `scenes.json` overrides or adds viewports for `readme`, `check` and `audit`; the `landing` spec is
fixed for every app and ignores it.

Chromium rounds the phone viewport at @3x, so a landing mobile shot can be one device pixel short
(2531 instead of 2532). Consumers must allow ±1px.

**Loops** (`landing` and `readme` only, scenes with `loop`): a silent recording of the scene's steps at the
profile's first viewport (a scene with `"stills": false` renders only its loop, no PNGs), trimmed to start after the page settled and to end `tailSec` after the last
on-screen change. webm (VP9), mp4 (H.264, `yuv420p`, faststart) and a jpg poster of the last frame. All
three or none.

## `visual/scenes.json`

Validated against [`schema/scenes.schema.json`](schema/scenes.schema.json) (`visual-kit validate`).

```jsonc
{
  "demo": { "start": "make demo", "url": "http://127.0.0.1:3985", "readyOutput": "DEMO_READY",
            "startTimeoutSec": 300, "env": { "DEMO_NOW": "2026-10-01T09:00:00Z" } },
  "baseDeps": [".venv", "frontend/node_modules"],   // symlinked into the base worktree of a check
  "baseDepsSetup": "bash .github/visual-setup.sh",                    // installs the base's own instead, when those files changed
  "cacheKeyFiles": ["requirements.txt", "frontend/package-lock.json"], // what baseDeps were built from
  "baseHarness": ["scripts/demo"],                                     // rendered from the head on both sides
  "clock": "2026-10-01T09:00:00Z",                  // fixed browser time; pair with DEMO_NOW
  "mask": [".timestamp"],                           // painted over in every shot
  "maxDiffPixels": 20, "threshold": 0.1,            // pixel tolerance of a check (these are the defaults)
  "scenes": [
    { "name": "triage-filters", "path": "/triage", "tags": ["check", "presentation"],
      "steps": [{ "click": "[aria-label='Filter by proceeding']" }],
      "settle": "[role=menu]",
      "target": "[data-shot=triage-table]", "padding": 24,
      "emphasis": { "spotlight": "[role=menu]", "dim": 0.5 } },
    { "name": "graph", "path": "/cases/ADV-024-A", "tags": ["presentation"], "loop": { "tailSec": 1.5 },
      "steps": [{ "click": "text=Timeline" }, { "wait": 800 }] }
  ]
}
```

- **`baseline`** (default `false`): commit this scene's check shots, see **Committed baselines**.
- **`maxDiffPixels`** (integer ≥ 0, default 20) and **`threshold`** (0–1, default 0.1): the pixel tolerance of
  `compare`: a shot is `changed` when more than `maxDiffPixels` pixels differ, where a pixel differs when its colour
  distance exceeds `threshold`. Set at the top level for every scene, overridden per scene (a known jitter such as a
  badge count). `--max-diff-pixels` / `--threshold` on `compare` win over both. The launcher passes `--config`, so
  repos without the keys behave as before. A shot whose tolerance is not the default says so in `summary.md`,
  `index.html` and `summary.json` (`tolerance`). A resized shot is always `changed`. `validate` rejects negative or
  non-integer `maxDiffPixels` and a `threshold` outside 0–1.
- **`hostTimeoutSec`**: how long `host()` waits for `host-hooks.sh` (1–600, default 30).
- **`workers`** (1–8, default 1): how many shots render at once against the one demo, each in its own browser
  context. With 1 every shot renders one after another in scene order, as before. With more, the stills of ordinary
  scenes share the demo; **`serial: true`** scenes (whose steps change the demo's data, e.g. a save or a delete,
  which a shot rendering at the same time would see) and every loop render afterwards, one at a time, in scene order.
  The order of the output never depends on the scheduling: files, `metrics.json` and failures keep scene order.
  The render order does change: `serial` scenes and loops move to the end, so a scene that reads state an earlier
  `serial` scene wrote renders differently than with 1 worker, and `REPEAT=2` cannot catch that (both runs share the
  order). Mark such a reader `serial` too, so it stays after its writer. Most of a shot's
  time is waiting (navigation, settle hooks, the layout holding still), so 3–4 workers cut a check's capture time
  about that much on a 4-core runner. Prove it first: `make visual-check REPEAT=2` with the new value must report no
  determinism failure (a scene that reads shared demo state another scene's steps change needs `serial`).
- **`cacheKeyFiles`**: a check caches its base capture by merge base, image (its layers and config, so a fresh build of the same `FROM` still matches), routes (a narrowed check also reuses the full render's entry, keyed with none), `scenes.json`, `hooks.mjs`,
  `host-hooks.sh` and `DEMO_NOW`. A dependency change can change the rendering without
  touching any of those. List the lockfiles `baseDeps` were built from: their content joins the key (see **Which
  dependencies the base gets** below), so editing one does not reuse a base rendered with other dependencies, and an
  unrelated edit changes nothing. Repo-relative paths with no spaces, glob characters or leading `-`. A listed path that
  does not exist (or is not a regular file) contributes `absent`: that is what makes an optional lockfile safe,
  and why a typo'd path silently stops invalidating the base, so check the spelling. A listed file that cannot be
  read stops the run. (`--fresh` still forces a recapture.)
- **Which dependencies the base gets.** A *changed file* is a `cacheKeyFiles` path whose content in the merge base
  differs from the working tree's, one that exists on one side only included. A path that `baseHarness` also covers
  is copied into the base from the working tree, so it is never a changed file. A base has two possible keys: its
  **own key**, with the merge base's content of the listed files (`absent` where it has none), and the
  **working-tree key**, with the working tree's. Without changed files they are the same. The own key is the one
  `CACHE_HEAD=1` filed the merge base's render under. A check looks the base up under its own key first (the entry of
  these routes, then the full render; `--fresh` skips it), and a hit is used as it is: nothing is installed. On a miss:
  - **no changed files:** `baseDeps` are symlinked from the working tree into the base worktree;
  - **changed files and `baseDepsSetup` set:** none of the `baseDeps` is linked. The command runs in the base
    worktree (`bash -c`, after the `baseHarness` copy and before the demo starts) and the render is filed under the
    own key; the working-tree key is neither read nor written. A command that fails stops the check, shows the end
    of its output and caches nothing: unlike a base whose demo does not start, this is fatal. It must install into
    the directory it runs in (an activated virtualenv or an absolute path would reach the working tree's folders);
  - **changed files and no `baseDepsSetup`:** the links as above, looked up and filed under the working-tree key,
    never the own one. A warning on stderr names the changed files and says that both sides use the working tree's
    dependencies, so their visual effect is not shown (also when that base comes from the cache).

  `visual/.out/check/base-deps` (next to `cached-head`) holds `own` when the base was rendered with its own
  dependencies (also when there are no changed files) and `working-tree` otherwise, so a caller that saves the cache
  knows under which key. A check without a base (the merge base does not start, or renders no shot) writes none.
- **`baseDepsSetup`** (string): the command that installs the dependencies in the directory it runs in, e.g.
  `bash .github/visual-setup.sh`. Default: none. The script comes from the merge base's tree unless `baseHarness`
  covers it.
- **`baseHarness`**: repo paths (files or folders) the base capture takes from the working tree instead of the
  merge base. A check renders the base from the merge base's worktree, demo harness included, so a PR that fixes the
  harness (a proxy bug, a rate limit, a seed) would be compared against the very bug it fixes. List the harness
  (`scripts/demo`, not the app): the base worktree gets the working tree's copy of each path (tracked and untracked,
  not git-ignored; a path the working tree lacks is removed from the base) and only the rest comes from the merge
  base. `scenes.json`, `hooks.mjs` and `host-hooks.sh` are already the working tree's. The content of the listed
  paths joins the cache key, so editing the harness recaptures the base and an app edit does not. Repo-relative
  paths with no spaces, glob characters or leading `-`; not `.` and not `.git`. A listed path that matches no file in the working tree
  prints a warning on stderr when the base is captured (a cached base prints none; a typo would otherwise substitute nothing). Default: none, the base is the
  merge base's tree.
- **Tags** pick the workflows a scene belongs to: `presentation` (README and landing), `check`, `audit`.
  Default `["check", "audit"]`.
- **`stills`** (default `true`): `false` makes a loop-only scene. It needs `loop` and the `presentation` tag
  (only `landing` and `readme` record loops; `check` and `audit` skip it, so any other tag set would render it
  nowhere, which validation refuses). It renders no PNG for any viewport or scheme. An empty `viewports` list is
  refused; use `stills: false`.
- **`motion`** (default `"reduce"`): `"normal"` renders the scene's stills without the reduced-motion emulation
  (`matchMedia("(prefers-reduced-motion: reduce)").matches` is `false`) and without the rule that switches CSS
  animations and transitions off, so a bug that only exists on the normal-motion path can show. The caret stays
  hidden and `Date` stays fixed. Loops are not affected: they always record with reduced motion. Per scene only.
- **Steps** are declarative, one action each: `click`, `hover`, `fill` (+`value`), `press`, `waitFor`,
  `wait` (≤ 5000 ms). Selectors are Playwright selectors. There is no code in the config.
- **`target`** shoots one element plus `padding` (default 24) at full device scale, instead of the page. This is
  how a landing tile gets a sharp feature shot instead of a crop of a full screenshot. `clip` is a fixed
  rectangle. They are mutually exclusive, and neither combines with `loop`.
  Before the shot the target is scrolled to the centre of the viewport, inner scroll containers (an
  `overflow: auto` main in a `100vh` shell) included, so the shot does not depend on where they were scrolled
  before; when the target plus `padding` is taller than the viewport, the top of that padded box is aligned with
  the top instead. The padded box is clamped to the document, which in an app that scrolls in an inner container
  is only the viewport: `padding` (and the target) may be cut when the padded target is taller than the viewport,
  and also where the container cannot scroll far enough to make room (the target sits at the start or end of its
  content, or nearly fills a container smaller than the viewport).
- **`emphasis`** dims everything but a `spotlight` element (an overlay over its box, so popovers and other
  positioned elements stay where they are), or injects `css`.
- **`hooks.mjs`** may export `beforeScene({context, page, scene, variant, cfg})` (log in, dismiss a banner) and
  `settle({page, scene})` (app-specific readiness, e.g. wait for charts). Throw to fail the scene. Both also
  receive `host(name, ...args)`, see **Host hooks**.

### Committed baselines (optional)

A check normally computes its base by rendering the merge base, which keeps PNGs out of git but means a
reviewer on GitHub does not see the visual diff in the PR. For a few key screens a repo can commit the baseline
instead, and GitHub's image diff does the reviewing:

- Flag the scene `"baseline": true` (it needs the `check` tag). `make visual-baseline` renders only the flagged
  scenes with the `check` profile into `visual/baselines/` (the shots plus `metrics.json`, `provenance.json`, and
  the `.visual-kit` marker that lets the tool replace the folder); commit the result with the change that moved the page.
- `make visual-check` renders the merge base for everything, and **the merge base decides every verdict**
  (`result`, the pixel count, the health findings, `--fail-on-diff`, `--fail-on-health`): the report is about what
  this change did. A shot that has a committed baseline is compared a second time, the working tree against the
  committed file: its entry carries `baseline: true`, `baselineResult` (`same` or `changed`) and `baselinePixels`.
  That gives four cases:

  | `result` (vs merge base) | `baselineResult` | Meaning | In the report |
  | --- | --- | --- | --- |
  | `same` | `same` | untouched | nothing |
  | `changed` | `changed` | this change moved a baselined page and has not regenerated it | row says "moves a committed baseline"; listed in `baselines.moved` |
  | `changed` | `same` | this change moved it and already regenerated the baseline | row says "committed baseline already updated" |
  | `same` | `changed` | the base branch's baseline was already out of date | no row; a "Not this change" notice; listed in `baselines.behind` |

  Only when the merge base did not render a baselined shot (a scene that failed there, or an HTTP error) does the
  committed file (and its metrics) stand in for the base: such an entry has `against: "baseline"`. A flagged scene
  without a baseline yet behaves like any other. A baseline whose scene was not rendered in this run (a narrower
  `ROUTES`, a removed scene) is ignored, never reported as removed; run `make visual-baseline` to drop it. A failed
  `visual-baseline` leaves the committed set untouched.
  Before 0.5.0 the committed file replaced the merge base for these shots, so a baseline that `main` had left
  stale showed as a change in every pull request.
- Baselines are only valid from the pinned image (its browser and fonts), and a bump of the image or of a
  viewport size changes them: regenerate and commit them in that PR. `provenance.json` records what rendered
  them (`runner`, the pinned `playwright`, and a hash of the `check` viewport table); when a check finds the
  recorded set differs from the current runner (another Playwright, another viewport table, another visual-kit
  major.minor, or no `provenance.json`), `summary.md`, `index.html` and `summary.json` (`baselines.stale`,
  `baselines.reasons`) carry a "baselines look stale" notice. It never changes a verdict, a count or the exit
  code, and a runner patch release does not trigger it. The viewport table is compared only when `compare` is
  given `--config` (the launcher always passes it); a direct `compare --baselines` without it skips that
  dimension and lists it under `baselines.unchecked` (and says so in the report). A `--config` that does not exist is an error, and
  `capture --baseline-only` is only accepted for the `check` profile. An empty
  `visual/baselines/` (no shots) is never reported stale. Fonts come from the image's packages and are not
  versioned, so regenerate after any image bump even when no notice appears.
- Unflagged scenes, and repos without `visual/baselines/`, behave exactly as before. `--fail-on-diff` stays
  opt-in.

### Health gate

`metricDelta` findings are listed in the report, but only `compare --fail-on-diff` (pixels, removed shots; exit 2)
changes an exit code by default. `compare --fail-on-health` adds a second, independent gate that exits **3**:

- It trips when any compared shot (against the merge base, or the committed baseline standing in for it, and a
  `new` shot against nothing, unless the merge base does not start: then nothing is compared and it never trips) has a console error the base did not have, or an axe rule of impact `serious` or `critical` with more
  nodes than before. Pixel differences, fixed axe rules, minor/moderate axe rules and the other findings never trip it.
- When both flags are given and both fail, the exit code is 2.
- `summary.json` always carries `health`: `{ ok, console, axe, entries: [{ file, findings }] }`; `summary.md` and
  `index.html` say so when it is not ok.
- `make visual-check HEALTH_GATE=1` (or `HEALTH_GATE=1 make visual-check`) makes the launcher pass the flag and exit
  with `compare`'s code, after writing the report. Unset or `0` leaves the check as before. Whether either gate is required is the
  consumer's decision.

### Determinism self-check

Re-renders of one tree are not byte-identical and a flaky scene shows up only as a spurious `changed` on someone's PR.
`make visual-check REPEAT=2` (or `run.sh check --repeat 2`; 1 to 99, default 1; an unusable `REPEAT` from the environment is ignored with a warning, an unusable `--repeat` is an error) proves the capture repeats:

- The launcher captures the working tree `REPEAT` times (the demo restarts for each run, so state that leaks between
  runs shows up) and compares run 2..N to run 1 with `compare --fail-on-unstable`, using the same per-scene tolerance
  as the real compare, no baselines. In `determinism-<n>/` and in the messages, `base` is run 1 and `head` run n. Only the head is captured again: the base comes from the cache as usual.
- Any shot that is `changed`, `new` or `removed` between the runs is a **determinism failure**: `compare` prints each
  shot with its pixel count, or "different size" for a resized one (stderr) and exits **4**; the launcher also exits 4, whatever the verdict of the
  real compare was (it is still printed), because a capture that does not repeat says nothing reliable about it.
  The reports (diff images) are in `determinism-<n>/` next to `report/`.
- Costs `REPEAT - 1` extra captures of the head. `compare --fail-on-diff` (2), `--fail-on-health` (3) and
  `--fail-on-unstable` (4) are independent: each reports its own finding, and when several fail the exit code is the most specific (4, then 2, then 3). A scene that fails only on a repeat capture is not blamed on the first run: the compare sees its missing shots.
- Auto-masking the unstable region is not done: the listed shots tell which selector to `mask`.

### Host hooks

`hooks.mjs` runs inside the image and reaches the demo only over HTTP. A demo that needs something done on the
host while a scene is captured (mullion's terminal loop needs a release file written into the demo's scratch
folder once the terminal has settled) ships an optional **`visual/host-hooks.sh`**. Repos without the file are
not affected: no mount, no watcher.

- From `hooks.mjs`: `await host("release", "arg1", "arg2")` returns the script's stdout (≤ 64 KiB) and throws if
  the script exits non-zero or does not answer within `hostTimeoutSec` (default 30). The name is lowercase
  letters, digits, `.`, `-`, `_`; arguments are single-line strings. Without a channel (no script, or the image run
  without the launcher) `host()` throws. Stdout comes back verbatim (trailing newlines included, so trim it). Only the first 64 KiB is kept: the rest is
  discarded as the script writes it, so a chatty script neither fills the temp dir nor is interrupted.
- The launcher runs `bash visual/host-hooks.sh <name> <demo-dir> <args…>` on the host, with `<demo-dir>` as its
  working directory: the directory the running demo was started in (the base worktree during the base capture
  of a check, the checkout otherwise). It always runs the checkout's copy of the script, and calls come one at a
  time. The script's stderr goes to the launcher's stderr.
- The script is repo code run with the user's rights, like `make demo`; its content is part of the check's
  cache key.
- A request the runner gave up on (`hostTimeoutSec`) is noticed while its script runs: the launcher stops the
  script's process group (TERM, and KILL after about two seconds for one that ignores it), writes no answer, and
  goes on with the next request. A script still running when the capture ends is stopped the same way.
- Transport: the launcher mounts a fresh directory at `/hostcall` for `capture` (`VISUAL_KIT_HOSTCALL`), the
  runner writes `req-<n>` (name, then one argument per line) and waits for `res-<n>` (exit code, then stdout). The launcher
  also keeps its own `pipe-<n>` and `out-<n>` there while a script runs (its stdout, capped at 64 KiB). A process a
  script leaves running with its stdout open does not lose the output already printed: the launcher waits about a
  second for the stream to close, then answers with what it has.

## What the runner does to every shot

Fonts are loaded, nothing is `aria-busy`, the network is idle, animations and transitions are disabled, the
caret is hidden, reduced motion is on (unless the scene sets `motion: "normal"`), and `Date` is fixed to `clock`. Anything still volatile goes in `mask`.
A scene that fails is reported and the others still render; the run exits non-zero.

**Output is replaced wholesale, and only when it is safe.** A run renders into a staging folder and swaps it in
at the end. If any scene failed, a presentation or audit run leaves the previous output untouched (a flaky scene
must never delete a committed screenshot); only a `check` publishes a partial set, because the other side
compares whatever rendered. A folder is replaced only if it is empty or carries the `.visual-kit` marker the
tool wrote; anything else needs `--force` once (`make screenshots FORCE=1` the first time over hand-made screenshots). The
check's `--out` folder and its `base/`, `head/` and `report/` follow the same rule. The
launcher refuses an output that is the repository, one of its parents, or inside `.git`. A loop is
`webm` + `mp4` + `jpg` or nothing, and a missing ffmpeg fails the run instead of dropping the loop silently.

**Loopback only.** `demo.url` must be loopback (schema), the CLI refuses a non-loopback `--url`, and a scene
path that would leave the demo (`//host/x`) is refused, so a capture never reaches another host.

A `check` renders **both sides with the working tree's `scenes.json` and `hooks.mjs`**, so the comparison
varies only the app. A scene whose steps need UI the base does not have yet (the new filter you just added)
fails on the base, which the report shows as **new**; a scene that fails on the working tree fails the check
after the report is written.

A `check` (and an `audit`) also records per shot: axe violations (rule, impact, node count), console errors, horizontal
overflow, controls cut off at the viewport edge (the first clipping ancestor decides: a horizontal scroller lets the user reach the control, an `overflow: hidden|clip` ancestor whose edge it passes swallows it even inside a scroller further up, which `overflow` alone cannot see; `aria-hidden`/`inert` controls are skipped), and controls without an accessible name (a select's option text and a textarea's initial value are not a name). The report shows what changed against the base.

A `check` also writes, next to each shot, what `compare` needs to say what changed (the DOM is gone by then), taken
right before the screenshot:

- `<scene>.<vp>.<scheme>.aria.txt`: the shot's accessibility snapshot (Playwright's `ariaSnapshot()`): of the
  `target` element for a target scene, else of the body. The text of `mask`ed elements is left out (it is masked
  because it does not repeat).
- `elements.json`: per shot, up to 300 candidate elements (anything with a role, explicit or implicit, an id, a test
  id or a class, visible inside the shot) as `[x, y, width, height, label, parent]` in the PNG's pixels. `label` is the
  role and accessible name plus a short selector (`listitem "Case 9418-26" (li.case)`), or the selector alone;
  `parent` is the index of the nearest candidate ancestor (-1 for none).

`visual-baseline` (committed baselines) and the presentation and audit profiles write neither. A failure to read
them never fails a shot; the shot just has none. Both repeat as exactly as the pixels.

`summary.json` always carries `base`, which a workflow can read without parsing the report: `{ "available": true }`,
or, when the merge base did not start, `{ "available": false, "reason": "<one line>", "log": "<tail>" }` (`log`: at
most 40 lines and 8000 characters, without terminal escape sequences and other control characters; it is untrusted
text). Entries then list what the shot itself shows as `health`. The launcher tells `compare` with
`--no-base <reason>` and `--base-log <file>`.

The report: `summary.json` keeps one entry per shot (`file`, `scene`, `vp`, `scheme`, `result`, `pixels`, and for a
changed shot `region`, the bounding box of the differing pixels `{ x, y, width, height, share }` with `share` the
box's percentage of the shot). A changed shot also carries, when both sides recorded a snapshot and its text
differs, `text: { lines, more }`: the changed lines in order (`- old` / `+ new`, indentation ignored), at most 12
of at most 120 characters, `more` counting the changed lines cut. When an element of the head render holds at least
half of the changed pixels, the innermost such one is `element: { label, x, y, width, height }` (PNG pixels); a label
without an accessible name gets the nearest named ancestor as context (`div.session-item in navigation "Sessions"`).
A render without the files (an older visual-kit's cached base, a committed baseline standing in for the base) just
has no `text` and no `element`; an unchanged shot never carries either. `summary.md` has one row per scene: how many of its shots changed, then per viewport
the pixel range, any size change, the union of the regions and the elements they are in ("desktop: 3885–4132 px, area 1180×40 at 18,300 (2%
of the shot), in list "Cases" (ul.cases)"), followed by findings (a finding every shot of the scene has is named once).
Below the table, **Text changes** shows each scene's text diff in a `diff` code block, once per distinct diff (the
variants named when not all of the scene's changed shots share it), at most 8 blocks; the rest are in
`summary.json`. Page text (a text diff, an element's name, a console message) only ever appears in summary.md inside a
code block or a code span, so none of its markdown, HTML or mentions render. `index.html` stays per
shot (with the element and the text diff of a changed shot), with the committed baseline and the head's diff against it (`baseline/`, `baseline-diff/`) next to base, head and diff when it differs, and a "Not this change" note on a shot whose baseline the base branch had already left behind. A baseline standing in for a base that did not render the shot is the base itself: it is never listed as moved or behind.

## What personal-landing validates

For each app it pulls with `make screenshots-landing OUT=<dir>`:

- only `*.png`, `*.webm`, `*.mp4`, `*.jpg` files (the `.visual-kit` marker is ignored);
- stills named `<scene>-desktop.png` / `<scene>-mobile.png`, 3200×2000 / 1170×2532 (±1px) for viewport-sized
  scenes (a `target` scene has the element's size, so only the ratio-to-scale rule applies); a loop-only scene
  (`stills: false`) has no stills, only its loop;
- each loop as a complete `webm` + `mp4` + `jpg` triplet.

## Determinism checklist for a new repo

1. Seed relative dates from one anchor (`DEMO_NOW`), and run the demo server under that clock.
2. Set `clock` to the same instant.
3. `mask` or seed away anything random: avatars, ids, "n seconds ago".
4. A scene with `motion: "normal"` is not frozen by the runner: `mask` the regions that move (spinners, carousels,
   running transitions) or the shot will not repeat.
5. Run `make visual-check REPEAT=2` on an unchanged tree: it must report no determinism failure (the report of a
   normal check on an unchanged tree says `0 changed`).
